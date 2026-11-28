import { isCacheDisabled } from '@/utils/db/cacheAvailability';
import { mediaCacheDb } from '@/utils/db/db';
import { HostScopedCacheRepository } from '@/utils/db/hostScopedCacheRepository';
import { isValidPrediction } from '@/utils/db/predictionValidity';
import { getEffectiveHostname } from '@/utils/hostnameUtil';
import {
  type ForcedVisibility,
  type IRawImagePrediction,
  type IReportTracking,
  type IStoredImagePrediction,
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

  async touch(src: string, accessedAt: number): Promise<void> {
    if (isCacheDisabled) return;
    await this.table.update(src, { 'cacheMetadata.accessedAt': accessedAt });
  }

  async rehome(src: string, hostname: string, accessedAt: number): Promise<void> {
    if (isCacheDisabled) return;
    await this.table.update(src, { hostname, 'cacheMetadata.accessedAt': accessedAt });
  }
}
