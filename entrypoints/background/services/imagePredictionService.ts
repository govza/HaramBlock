import { getAvailableModels } from '@inference-runtime';

import { inferredImageReportTracking } from '@/utils/cloudPredictions/reportTracking';
import { ImagePredictionRepository } from '@/utils/db/imagePredictionRepository';
import { imagePredictionAt } from '@/utils/imagePredictionAt';
import { shippedModelIdsOf } from '@/utils/inference/shared/modelRegistry';
import { ATTR, getLogger } from '@/utils/telemetry';

import type { HostSettingsService } from '@/entrypoints/background/services/hostSettingsService';
import type {
  ForcedVisibility,
  IImagePrediction,
  IPredictionReader,
  IRawImagePrediction,
  IStoredImagePrediction,
} from '@/utils/types';

const log = getLogger('imagePredictionService');

/**
 * Image predictions as the page reading them sees them. Raw inference results go in and cached rows stay inside;
 * what comes out is always thresholded at the reader host's strictness. An Incognito Tab reads nothing from the
 * cache and leaves nothing in it.
 */
export class ImagePredictionService {
  private readonly repository = new ImagePredictionRepository();
  private onReportPending?: () => void;

  constructor(private hostSettingsService: HostSettingsService) {}

  setOnReportPending(listener: () => void): void {
    this.onReportPending = listener;
  }

  /**
   * The cached prediction of an image, moved under the reader's hostname so the next page load on that host seeds it.
   */
  async cachedPredictionFor(src: string, reader: IPredictionReader): Promise<IImagePrediction | null> {
    if (reader.isIncognito) return null;
    const stored = await this.repository.findValidBySrc(src);
    if (!stored) return null;
    return this.atReaderStrictness(this.rehome(stored, reader.hostname), reader);
  }

  async cachedPredictionsFor(reader: IPredictionReader): Promise<IImagePrediction[]> {
    if (reader.isIncognito) return [];
    const stored = await this.repository.findValidByHostname(reader.hostname);
    stored.forEach(({ src }) => this.touch(src));
    const strictness = await this.strictnessOf(reader);
    return stored.map(record => imagePredictionAt(record, strictness));
  }

  /**
   * Takes a result inference just produced, caches it and answers what the reader should see. The answer never
   * depends on the cache write: the verdict is computed and content is waiting on it.
   */
  async recordInferredPrediction(
    prediction: IRawImagePrediction,
    reader: IPredictionReader,
  ): Promise<IImagePrediction> {
    if (!reader.isIncognito) await this.cacheInferredPrediction(prediction);
    return this.atReaderStrictness(prediction, reader);
  }

  async thresholdedPredictionFor(
    prediction: IRawImagePrediction,
    reader: IPredictionReader,
  ): Promise<IImagePrediction> {
    return this.atReaderStrictness(prediction, reader);
  }

  async setForcedVisibility(
    src: string,
    forcedVisibility: ForcedVisibility,
    { isIncognito }: Pick<IPredictionReader, 'isIncognito'>,
  ): Promise<void> {
    if (isIncognito) return;
    const becamePending = await this.repository.setForcedVisibility(src, forcedVisibility, Date.now());
    if (becamePending) this.onReportPending?.();
  }

  private async cacheInferredPrediction(prediction: IRawImagePrediction): Promise<void> {
    const tracking = inferredImageReportTracking(prediction, shippedModelIdsOf(getAvailableModels()), Date.now());
    try {
      await this.repository.putInferredRow(prediction, tracking);
    } catch (error) {
      log.warn('cache.write.failed', { [ATTR.src]: prediction.src, error });
      return;
    }
    if (tracking.reportStatus === 'pending') this.onReportPending?.();
  }

  private rehome(stored: IStoredImagePrediction, hostname: string): IStoredImagePrediction {
    const accessedAt = Date.now();
    this.repository.rehome(stored.src, hostname, accessedAt).catch((error: unknown) => {
      log.warn('cache.rehome.failed', { [ATTR.src]: stored.src, error });
    });
    return { ...stored, hostname, cacheMetadata: { ...stored.cacheMetadata, accessedAt } };
  }

  private touch(src: string): void {
    this.repository.touch(src, Date.now()).catch((error: unknown) => {
      log.warn('cache.access_time.update.failed', { [ATTR.src]: src, error });
    });
  }

  private async atReaderStrictness(record: IRawImagePrediction, reader: IPredictionReader): Promise<IImagePrediction> {
    return imagePredictionAt(record, await this.strictnessOf(reader));
  }

  private async strictnessOf({ hostname, isIncognito }: IPredictionReader): Promise<number> {
    const { strictness } = await this.hostSettingsService.getHostSettings(hostname, isIncognito);
    return strictness;
  }
}
