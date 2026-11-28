import { createHostSettingsRepository } from '@/utils/db/hostSettingsRepository';
import { imagePredictionAt } from '@/utils/imagePredictionAt';

import type { IImagePrediction, IStoredImagePrediction } from '@/utils/types';

/**
 * Cached image rows as the content script of the host that owns each row would receive them, for pages that read
 * the image cache straight from IndexedDB.
 */
export async function imagePredictionsAtOwnerStrictness(
  records: readonly IStoredImagePrediction[],
): Promise<IImagePrediction[]> {
  const repository = createHostSettingsRepository();
  const strictnessByHost = new Map<string, Promise<number>>();
  const strictnessOf = (hostname: string): Promise<number> => {
    const known = strictnessByHost.get(hostname);
    if (known) return known;
    const pending = repository.findByHostname(hostname).then(settings => settings.strictness);
    strictnessByHost.set(hostname, pending);
    return pending;
  };
  return Promise.all(records.map(async record => imagePredictionAt(record, await strictnessOf(record.hostname))));
}
