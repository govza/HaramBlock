import { describe, expect, it } from 'vitest';

import { detection, storedImagePrediction } from '@/utils/__tests__/imagePredictionFixtures';
import { imagePredictionAt } from '@/utils/imagePredictionAt';
import { encodeScoreGrid } from '@/utils/scoreGrid';

import type { IStoredImagePrediction } from '@/utils/types';

const record = (overrides: Partial<IStoredImagePrediction> = {}): IStoredImagePrediction =>
  storedImagePrediction({ topUnsafeScore: 0.8, ...overrides });

const semanticRecord = () =>
  record({
    scoreGrid: encodeScoreGrid(
      { width: 2, height: 1, cellWidth: 50, cellHeight: 100 },
      Uint8Array.of(51, 204),
      Uint8Array.of(1, 1),
      { 1: 'breast' },
    ),
  });

describe('imagePredictionAt', () => {
  it('keeps the floor detections that clear the reader strictness', () => {
    const raw = record({ predictions: [detection(0.1), detection(0.5), detection(0.8)] });
    expect(imagePredictionAt(raw, 0.5).predictions.map(p => p.probability)).toEqual([0.5, 0.8]);
    expect(imagePredictionAt(raw, 0.3).predictions.map(p => p.probability)).toEqual([0.8]);
  });

  it('rebuilds semantic predictions from the score grid at the reader strictness', () => {
    const strict = imagePredictionAt(semanticRecord(), 0.9).predictions;
    const lenient = imagePredictionAt(semanticRecord(), 0.5).predictions;
    expect(strict[0]?.masks.runs).toEqual([2]);
    expect(lenient[0]?.masks).toEqual({ width: 2, height: 1, startValue: 0, runs: [1, 1] });
    expect(imagePredictionAt(semanticRecord(), 0).predictions).toEqual([]);
  });

  it('recomputes the mask transform for the predictions it keeps', () => {
    const semantic = imagePredictionAt(semanticRecord(), 0.5);
    expect(semantic.maskTransform).toEqual({ scaleX: 50, scaleY: 100, offsetX: 0, offsetY: 0 });

    const cleared = imagePredictionAt(record({ predictions: [detection(0.1)] }), 0.5);
    expect(cleared.maskTransform).toEqual({ scaleX: 100, scaleY: 100, offsetX: 0, offsetY: 0 });
  });

  it('keeps the forced visibility and drops what content must not see', () => {
    const shown = imagePredictionAt({ ...semanticRecord(), forcedVisibility: 'visible' }, 0.5);
    expect(shown.forcedVisibility).toBe('visible');
    expect(shown).not.toHaveProperty('scoreGrid');
    expect(shown).not.toHaveProperty('formatVersion');
  });
});
