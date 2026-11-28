import { croppedMaskTransform } from '@/utils/croppedMaskTransform';
import { predictionsAt, toInferredSample } from '@/utils/lookahead/sampleScores';
import { strictnessToScoreThreshold } from '@/utils/scoreThreshold';

import type { IImagePrediction, IRawImagePrediction } from '@/utils/types';

/**
 * The prediction a content script receives for a raw image record at the reader's strictness: detections that clear
 * it and the mask transform of those detections. The result is built field by field, so raw scores and whatever a
 * cache row adds to the record never reach content.
 */
export function imagePredictionAt(record: IRawImagePrediction, strictness: number): IImagePrediction {
  const predictions = predictionsAt(toInferredSample(record), strictnessToScoreThreshold(strictness));
  return {
    hostname: record.hostname,
    src: record.src,
    width: record.width,
    height: record.height,
    predictions,
    timestamp: record.timestamp,
    cacheMetadata: record.cacheMetadata,
    maskTransform: croppedMaskTransform(predictions, record.width, record.height),
    processingTime: record.processingTime,
    forcedVisibility: record.forcedVisibility,
    ...(record.topUnsafeScore !== undefined && { topUnsafeScore: record.topUnsafeScore }),
    ...(record.modelId !== undefined && { modelId: record.modelId }),
  };
}
