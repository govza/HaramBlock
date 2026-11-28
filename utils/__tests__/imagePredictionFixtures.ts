import { IMAGE_PREDICTION_FORMAT_VERSION } from '@/utils/db/imagePredictionRepository';

import type { IElementPrediction, IRawImagePrediction, IStoredImagePrediction } from '@/utils/types';

export const detection = (probability: number): IElementPrediction => ({
  classId: 1,
  className: 'breast',
  probability,
  boundingBox: { x: 40, y: 40, width: 20, height: 20 },
  masks: { width: 4, height: 4, startValue: 1, runs: [16] },
});

export const rawImagePrediction = (overrides: Partial<IRawImagePrediction> = {}): IRawImagePrediction => ({
  src: 'https://example.com/a.jpg',
  hostname: 'example.com',
  width: 100,
  height: 100,
  predictions: [],
  timestamp: 0,
  cacheMetadata: { createdAt: 0, accessedAt: 0 },
  maskTransform: { scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0 },
  processingTime: { fetchTime: 0, decodeTime: 0, queueTime: 0, inferenceTime: 0, e2eTime: 0, backend: 'wasm' },
  forcedVisibility: 'auto',
  ...overrides,
});

export const storedImagePrediction = (overrides: Partial<IStoredImagePrediction> = {}): IStoredImagePrediction => ({
  ...rawImagePrediction(),
  formatVersion: IMAGE_PREDICTION_FORMAT_VERSION,
  provenance: 'local',
  ...overrides,
});
