import { croppedMaskTransform } from '@/utils/croppedMaskTransform';
import { predictionsAt, toInferredSample } from '@/utils/lookahead/sampleScores';
import { strictnessToScoreThreshold } from '@/utils/scoreThreshold';

import type { IImagePrediction, IRawImagePrediction, IStoredImagePrediction } from '@/utils/types';

export type RawImageRecord = IRawImagePrediction & Partial<Omit<IStoredImagePrediction, keyof IRawImagePrediction>>;

/**
 * The prediction a content script receives for a raw image record at the reader's strictness: detections that clear
 * it, the mask transform of those detections, and none of the raw scores or cache-row bookkeeping.
 */
export function imagePredictionAt(record: RawImageRecord, strictness: number): IImagePrediction {
  const {
    scoreGrid: _scoreGrid,
    formatVersion: _formatVersion,
    provenance: _provenance,
    servedAt: _servedAt,
    reportStatus: _reportStatus,
    reportChangedAt: _reportChangedAt,
    reportHostname: _reportHostname,
    ...prediction
  } = record;
  const predictions = predictionsAt(toInferredSample(record), strictnessToScoreThreshold(strictness));
  return {
    ...prediction,
    predictions,
    maskTransform: croppedMaskTransform(predictions, record.width, record.height),
  };
}
