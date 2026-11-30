import Dexie from 'dexie';

import { isCacheDisabled } from '@/utils/db/cacheAvailability';
import { mediaCacheDb } from '@/utils/db/db';
import { HostScopedCacheRepository } from '@/utils/db/hostScopedCacheRepository';
import { isValidPrediction } from '@/utils/db/predictionValidity';
import { getEffectiveHostname } from '@/utils/hostnameUtil';
import {
  type ForcedVisibility,
  type IPendingImageReport,
  type IRawImagePrediction,
  type IReportTracking,
  type IStoredImagePrediction,
  type ReportStatus,
} from '@/utils/types';

export const IMAGE_PREDICTION_FORMAT_VERSION = 1;

const isCurrentFormat = (record: IStoredImagePrediction): boolean =>
  record.formatVersion === IMAGE_PREDICTION_FORMAT_VERSION;

export const isLiveImagePrediction = (record: IStoredImagePrediction): boolean =>
  isCurrentFormat(record) && isValidPrediction(record);

export const toStoredImagePrediction = (
  prediction: IRawImagePrediction,
  tracking: IReportTracking,
): IStoredImagePrediction => ({
  ...prediction,
  ...(prediction.scoreGrid && { predictions: [] }),
  formatVersion: IMAGE_PREDICTION_FORMAT_VERSION,
  ...tracking,
});

const toPendingImageReport = ({
  provenance: _provenance,
  servedAt: _servedAt,
  reportStatus: _reportStatus,
  reportChangedAt,
  reportHostname,
  formatVersion,
  ...prediction
}: IStoredImagePrediction): IPendingImageReport[] =>
  reportHostname === undefined || reportChangedAt === undefined
    ? []
    : [{ prediction: { ...prediction, hostname: reportHostname }, formatVersion, reportChangedAt }];

/**
 * Repository for managing image prediction cache records
 * Provides database operations specific to image prediction cache
 */
export class ImagePredictionRepository extends HostScopedCacheRepository<IStoredImagePrediction> {
  constructor() {
    super(mediaCacheDb.imagePredictions);
  }

  /**
   * Find predictions by src URL
   */
  async findBySrc(src: string): Promise<IStoredImagePrediction[]> {
    if (isCacheDisabled) {
      return [];
    }
    return this.where('src').equals(src).and(isCurrentFormat).toArray();
  }

  async findValidBySrc(src: string): Promise<IStoredImagePrediction | undefined> {
    const [stored] = await this.findBySrc(src);
    return stored && this.isLive(stored) ? stored : undefined;
  }

  protected override isLive(record: IStoredImagePrediction): boolean {
    return isLiveImagePrediction(record);
  }

  /**
   * Find predictions by hostname
   */
  async findByHostname(hostname: string): Promise<IStoredImagePrediction[]> {
    if (isCacheDisabled) {
      return [];
    }
    const effectiveHostname = getEffectiveHostname(hostname);
    return this.where('hostname').equals(effectiveHostname).toArray();
  }

  /**
   * Find valid (non-expired) predictions by hostname
   */
  async findValidByHostname(hostname: string): Promise<IStoredImagePrediction[]> {
    if (isCacheDisabled) {
      return [];
    }
    const allRecords = await this.findByHostname(hostname);
    return allRecords.filter(record => this.isLive(record));
  }

  /**
   * Find all valid (non-expired) predictions
   */
  async findAllValid(): Promise<IStoredImagePrediction[]> {
    if (isCacheDisabled) {
      return [];
    }
    const allRecords = await this.findAll();
    return allRecords.filter(record => this.isLive(record));
  }

  /**
   * Find predictions by both src and hostname
   */
  async findBySrcAndHostname(src: string, hostname: string): Promise<IStoredImagePrediction[]> {
    if (isCacheDisabled) {
      return [];
    }
    const effectiveHostname = getEffectiveHostname(hostname);
    return this.where('src')
      .equals(src)
      .and(record => record.hostname === effectiveHostname)
      .toArray();
  }

  /**
   * Find recent predictions with limit
   */
  async findRecent(limit: number = 50): Promise<IStoredImagePrediction[]> {
    if (isCacheDisabled) {
      return [];
    }
    return this.table.orderBy('timestamp').reverse().limit(limit).toArray();
  }

  /**
   * Delete predictions older than timestamp
   */
  async deleteOlderThan(timestamp: number): Promise<number> {
    if (isCacheDisabled) {
      return 0;
    }
    return this.where('timestamp').below(timestamp).delete();
  }

  /**
   * Writes the row of a prediction this install inferred, in the current storage format, replacing whatever the
   * src held.
   */
  async putInferredRow(prediction: IRawImagePrediction, tracking: IReportTracking): Promise<void> {
    if (isCacheDisabled) return;
    try {
      await this.table.put(toStoredImagePrediction(prediction, tracking));
    } catch (error) {
      throw new Error('Failed to save prediction record', { cause: error });
    }
  }

  /**
   * Stores the user's toggle and resolves whether the row became `pending`: only a flip on a row that
   * already carries a Report Status does, so a row rejected or migrated when written stays unreported.
   * A row in another storage format is left alone: it reads as a miss and must never become reportable.
   */
  async setForcedVisibility(src: string, forcedVisibility: ForcedVisibility, changedAt: number): Promise<boolean> {
    if (isCacheDisabled) return false;
    let becamePending = false;
    await this.table
      .where('src')
      .equals(src)
      .and(isCurrentFormat)
      .modify(row => {
        const isFlip = row.forcedVisibility !== forcedVisibility;
        row.forcedVisibility = forcedVisibility;
        if (!isFlip || row.reportStatus === undefined) return;
        row.reportStatus = 'pending';
        row.reportChangedAt = changedAt;
        becamePending = true;
      });
    return becamePending;
  }

  /**
   * The newest live rows waiting to be reported, optionally only those whose last change is older than `quietBefore`.
   * A row that kept no hostname to be reported under is never found.
   */
  async findPending(limit: number, quietBefore?: number): Promise<IPendingImageReport[]> {
    if (isCacheDisabled) return [];
    const rows = await this.table
      .where('[reportStatus+reportChangedAt]')
      .between(['pending', Dexie.minKey], ['pending', quietBefore ?? Dexie.maxKey])
      .reverse()
      .filter(row => isLiveImagePrediction(row) && row.reportHostname !== undefined)
      .limit(limit)
      .toArray();
    return rows.flatMap(toPendingImageReport);
  }

  /**
   * Settles a sent row only when it has not changed since it was read, so a change made during the send is sent again.
   */
  async markReported(src: string, reportChangedAt: number): Promise<void> {
    await this.settlePending(src, reportChangedAt, 'reported');
  }

  async markRejected(src: string, reportChangedAt: number): Promise<void> {
    await this.settlePending(src, reportChangedAt, 'rejected');
  }

  /**
   * After an extension update, the server may accept what it refused before.
   */
  async requeueRejected(): Promise<number> {
    if (isCacheDisabled) return 0;
    return this.table
      .where('[reportStatus+reportChangedAt]')
      .between(['rejected', Dexie.minKey], ['rejected', Dexie.maxKey])
      .modify({ reportStatus: 'pending' });
  }

  private async settlePending(src: string, reportChangedAt: number, reportStatus: ReportStatus): Promise<void> {
    if (isCacheDisabled) return;
    await this.table
      .where('src')
      .equals(src)
      .and(row => row.reportStatus === 'pending' && row.reportChangedAt === reportChangedAt)
      .modify({ reportStatus });
  }

  async touch(src: string, accessedAt: number): Promise<void> {
    if (isCacheDisabled) return;
    await this.table.update(src, { 'cacheMetadata.accessedAt': accessedAt });
  }

  async rehome(src: string, hostname: string, accessedAt: number): Promise<void> {
    if (isCacheDisabled) return;
    await this.table.update(src, { hostname, 'cacheMetadata.accessedAt': accessedAt });
  }
}
