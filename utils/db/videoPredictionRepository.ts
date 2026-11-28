import { isCacheDisabled } from '@/utils/db/cacheAvailability';
import { mediaCacheDb } from '@/utils/db/db';
import { HostScopedCacheRepository } from '@/utils/db/hostScopedCacheRepository';
import { isValidPrediction } from '@/utils/db/predictionValidity';
import { getEffectiveHostname } from '@/utils/hostnameUtil';
import { isHigherQuality } from '@/utils/lookahead/sampleQuality';
import {
  type ICacheModelVersion,
  type IPersistentVideoIdentity,
  type ForcedVisibility,
  type ICacheMetadata,
  type IReportTracking,
  type IStoredVideoSample,
  type IVideoCacheOrigin,
  type IVideoPredictionRecord,
  type IVideoSampleBucket,
  type SampleBucketKey,
} from '@/utils/types';
import { isDurationMismatch } from '@/utils/videoIdentity';

export const VIDEO_SAMPLE_BUCKET_US = 5 * 60 * 1_000_000;

export const LATTICE_VERSION = 1;

export const SAMPLE_FORMAT_VERSION = 1;

const isCurrentFormat = (bucket: IVideoSampleBucket): boolean => bucket.formatVersion === SAMPLE_FORMAT_VERSION;

export const bucketStartOf = (pointUs: number): number =>
  Math.floor(pointUs / VIDEO_SAMPLE_BUCKET_US) * VIDEO_SAMPLE_BUCKET_US;

export function groupByBucket(samples: readonly IStoredVideoSample[]): Map<number, IStoredVideoSample[]> {
  const buckets = new Map<number, IStoredVideoSample[]>();
  for (const sample of samples) {
    const bucketStartUs = bucketStartOf(sample.pointUs);
    const bucket = buckets.get(bucketStartUs) ?? [];
    bucket.push(sample);
    buckets.set(bucketStartUs, bucket);
  }
  return buckets;
}

export function mergeVideoSamples(
  existing: readonly IStoredVideoSample[],
  incoming: readonly IStoredVideoSample[],
): IStoredVideoSample[] {
  const byPoint = new Map<number, IStoredVideoSample>();
  for (const sample of existing) byPoint.set(sample.pointUs, sample);
  for (const sample of incoming) {
    const stored = byPoint.get(sample.pointUs);
    if (!stored || isHigherQuality(sample, stored)) byPoint.set(sample.pointUs, sample);
  }
  return [...byPoint.values()].sort((a, b) => a.pointUs - b.pointUs);
}

export const isVideoCacheFresh = (record: { cacheMetadata: ICacheMetadata }, now = Date.now()): boolean =>
  isValidPrediction({ cacheMetadata: { ...record.cacheMetadata, createdAt: record.cacheMetadata.accessedAt } }, now);

/**
 * Fields written to a video's meta row when samples or a forced visibility create it.
 */
export interface VideoPredictionOrigin extends IVideoCacheOrigin {
  cacheMetadata: ICacheMetadata;
}

const localBucketKey = (identityKey: string, modelId: string, bucketStartUs: number): SampleBucketKey => [
  identityKey,
  modelId,
  LATTICE_VERSION,
  'local',
  bucketStartUs,
];

type ReportState = Pick<IReportTracking, 'reportStatus' | 'reportChangedAt' | 'reportHostname'>;

const reportStateOf = ({ reportStatus, reportChangedAt, reportHostname }: IVideoSampleBucket): ReportState =>
  reportStatus === undefined ? {} : { reportStatus, reportChangedAt, reportHostname };

const newRecord = (
  identity: IPersistentVideoIdentity,
  origin: VideoPredictionOrigin,
  forcedVisibility: ForcedVisibility,
): IVideoPredictionRecord => ({
  identityKey: identity.key,
  identityKind: identity.kind,
  durationSec: identity.durationSec,
  sourceUrl: origin.sourceUrl,
  pageUrl: origin.pageUrl,
  hostname: origin.hostname,
  forcedVisibility,
  timestamp: Date.now(),
  cacheMetadata: origin.cacheMetadata,
  sampleCounts: {},
  modelCompatibility: {},
});

export class VideoPredictionRepository extends HostScopedCacheRepository<IVideoPredictionRecord> {
  private readonly buckets = mediaCacheDb.videoSampleBuckets;

  constructor() {
    super(mediaCacheDb.videos);
  }

  async findValidByIdentityKey(identityKey: string): Promise<IVideoPredictionRecord | undefined> {
    if (isCacheDisabled) return undefined;
    const record = await this.table.get(identityKey);
    if (!record || !isVideoCacheFresh(record)) return undefined;
    return record;
  }

  async readSamples(identityKey: string, modelId: string): Promise<IStoredVideoSample[]> {
    if (isCacheDisabled) return [];
    const buckets = await this.buckets
      .where('identityKey')
      .equals(identityKey)
      .filter(
        bucket =>
          bucket.modelId === modelId &&
          bucket.latticeVersion === LATTICE_VERSION &&
          bucket.provenance === 'local' &&
          isCurrentFormat(bucket),
      )
      .toArray();
    return buckets.flatMap(bucket => bucket.samples);
  }

  /**
   * Merges locally inferred samples into the video's local buckets and counts them on its meta row.
   * A bucket whose samples changed becomes `pending` under the write's hostname when the write is
   * reportable and loses its Report Status when it is not; an unchanged bucket keeps both. Resolves
   * whether any bucket became `pending`.
   */
  async putInferredSamples(
    identity: IPersistentVideoIdentity,
    { modelId, compatibilityKey }: ICacheModelVersion,
    origin: VideoPredictionOrigin,
    samples: readonly IStoredVideoSample[],
    isReportable: boolean,
  ): Promise<boolean> {
    if (isCacheDisabled || samples.length === 0) return false;
    return mediaCacheDb.transaction('rw', this.table, this.buckets, async () => {
      const stored = await this.table.get(identity.key);
      if (stored && !isVideoCacheFresh(stored)) {
        await this.buckets.where('identityKey').equals(identity.key).delete();
        await this.table.delete(identity.key);
      } else if (stored && isDurationMismatch(stored.durationSec, identity)) {
        await this.purgeSamplesWithin(identity);
      }
      let added = 0;
      let becamePending = false;
      const changedAt = Date.now();
      for (const [bucketStartUs, incoming] of groupByBucket(samples)) {
        const existing = await this.buckets.get(localBucketKey(identity.key, modelId, bucketStartUs));
        const readable = existing && isCurrentFormat(existing) ? existing : undefined;
        const existingSamples = readable?.samples ?? [];
        const merged = mergeVideoSamples(existingSamples, incoming);
        added += merged.length - existingSamples.length;
        const hasChanged = merged.some((sample, index) => sample !== existingSamples[index]);
        let reportState: ReportState = {};
        if (!hasChanged && readable) {
          reportState = reportStateOf(readable);
        } else if (isReportable) {
          reportState = { reportStatus: 'pending', reportChangedAt: changedAt, reportHostname: origin.hostname };
          becamePending = true;
        }
        await this.buckets.put({
          identityKey: identity.key,
          modelId,
          bucketStartUs,
          latticeVersion: LATTICE_VERSION,
          formatVersion: SAMPLE_FORMAT_VERSION,
          hostname: origin.hostname,
          samples: merged,
          provenance: 'local',
          ...reportState,
        });
      }
      const record = (await this.table.get(identity.key)) ?? newRecord(identity, origin, 'auto');
      await this.table.put({
        ...record,
        sourceUrl: origin.sourceUrl,
        pageUrl: origin.pageUrl,
        hostname: origin.hostname,
        timestamp: Date.now(),
        sampleCounts: { ...record.sampleCounts, [modelId]: (record.sampleCounts[modelId] ?? 0) + added },
        modelCompatibility: { ...record.modelCompatibility, [modelId]: compatibilityKey },
      });
      return becamePending;
    });
  }

  async purgeSamples(identity: IPersistentVideoIdentity): Promise<void> {
    if (isCacheDisabled) return;
    await mediaCacheDb.transaction('rw', this.table, this.buckets, () => this.purgeSamplesWithin(identity));
  }

  private async purgeSamplesWithin(identity: IPersistentVideoIdentity): Promise<void> {
    await this.buckets.where('identityKey').equals(identity.key).delete();
    await this.table
      .where('identityKey')
      .equals(identity.key)
      .modify(record => {
        record.durationSec = identity.durationSec;
        record.sampleCounts = {};
        record.modelCompatibility = {};
        record.forcedVisibility = 'auto';
      });
  }

  /**
   * Stores the user's toggle and resolves whether a bucket became `pending`: a flip re-reports the
   * video through its earliest readable bucket that carries a Report Status, and through none when it
   * has none.
   */
  async setForcedVisibility(
    identity: IPersistentVideoIdentity,
    origin: VideoPredictionOrigin,
    forcedVisibility: ForcedVisibility,
  ): Promise<boolean> {
    if (isCacheDisabled) return false;
    return mediaCacheDb.transaction('rw', this.table, this.buckets, async () => {
      const stored = await this.table.get(identity.key);
      if (!stored && forcedVisibility === 'auto') return false;
      if (stored && isDurationMismatch(stored.durationSec, identity)) await this.purgeSamplesWithin(identity);
      const existing = await this.table.get(identity.key);
      await this.table.put(
        existing ? { ...existing, forcedVisibility } : newRecord(identity, origin, forcedVisibility),
      );
      const isFlip = (existing?.forcedVisibility ?? 'auto') !== forcedVisibility;
      return isFlip && this.markEarliestTrackedBucketPending(identity.key);
    });
  }

  private async markEarliestTrackedBucketPending(identityKey: string): Promise<boolean> {
    const tracked = await this.buckets
      .where('identityKey')
      .equals(identityKey)
      .filter(bucket => bucket.reportStatus !== undefined && isCurrentFormat(bucket))
      .toArray();
    const [earliest] = tracked.sort((a, b) => a.bucketStartUs - b.bucketStartUs);
    if (!earliest) return false;
    await this.buckets.put({ ...earliest, reportStatus: 'pending', reportChangedAt: Date.now() });
    return true;
  }

  async touch(identityKey: string): Promise<void> {
    if (isCacheDisabled) return;
    await this.table
      .where('identityKey')
      .equals(identityKey)
      .modify(record => {
        record.cacheMetadata.accessedAt = Date.now();
      });
  }

  override async delete(identityKey: string): Promise<void> {
    await this.deleteVideos([identityKey]);
  }

  override async deleteByHostname(hostname: string): Promise<number> {
    if (isCacheDisabled) return 0;
    const effectiveHostname = getEffectiveHostname(hostname);
    return mediaCacheDb.transaction('rw', this.table, this.buckets, async () => {
      await this.buckets.where('hostname').equals(effectiveHostname).delete();
      return this.table.where('hostname').equals(effectiveHostname).delete();
    });
  }

  override async deleteExpired(): Promise<number> {
    if (isCacheDisabled) return 0;
    const expired = await this.table.filter(record => !isVideoCacheFresh(record)).primaryKeys();
    await this.deleteVideos(expired);
    return expired.length;
  }

  override async clear(): Promise<void> {
    if (isCacheDisabled) return;
    await mediaCacheDb.transaction('rw', this.table, this.buckets, async () => {
      await this.buckets.clear();
      await this.table.clear();
    });
  }

  private async deleteVideos(identityKeys: string[]): Promise<void> {
    if (isCacheDisabled || identityKeys.length === 0) return;
    await mediaCacheDb.transaction('rw', this.table, this.buckets, async () => {
      await this.buckets.where('identityKey').anyOf(identityKeys).delete();
      await this.table.bulkDelete(identityKeys);
    });
  }
}
