import 'fake-indexeddb/auto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { detection, rawImagePrediction } from '@/utils/__tests__/imagePredictionFixtures';
import { mediaCacheDb } from '@/utils/db/db';
import {
  IMAGE_PREDICTION_FORMAT_VERSION,
  ImagePredictionRepository,
  isLiveImagePrediction,
  toStoredImagePrediction,
} from '@/utils/db/imagePredictionRepository';
import { encodeScoreGrid } from '@/utils/scoreGrid';

import type { IRawImagePrediction, IReportTracking, ReportStatus } from '@/utils/types';

const SRC = 'https://cdn.example.com/a.jpg';
const REPORTED_AT = 100;
const NOW = 500;

const stored = () => mediaCacheDb.imagePredictions.get(SRC);

describe('ImagePredictionRepository Report Status', () => {
  const repository = new ImagePredictionRepository();
  const putRow = (reportStatus?: ReportStatus, tracking: Partial<IReportTracking> = {}) =>
    repository.putInferredRow(
      rawImagePrediction({ src: SRC, timestamp: 5, cacheMetadata: { createdAt: 5, accessedAt: 5, maxAge: 2_592_000 } }),
      { provenance: 'local', ...(reportStatus ? { reportStatus, reportChangedAt: REPORTED_AT } : {}), ...tracking },
    );

  beforeEach(() => mediaCacheDb.imagePredictions.clear());

  it('marks a reported row pending again when its Forced Visibility flips', async () => {
    await putRow('reported');
    await expect(repository.setForcedVisibility(SRC, 'visible', NOW)).resolves.toBe(true);
    expect(await stored()).toMatchObject({
      forcedVisibility: 'visible',
      reportStatus: 'pending',
      reportChangedAt: NOW,
    });
  });

  it('retries a rejected row once its Forced Visibility flips', async () => {
    await putRow('rejected');
    await repository.setForcedVisibility(SRC, 'blocked', NOW);
    expect(await stored()).toMatchObject({ reportStatus: 'pending', reportChangedAt: NOW });
  });

  it('leaves a row without a Report Status unreported when its Forced Visibility flips', async () => {
    await putRow();
    await expect(repository.setForcedVisibility(SRC, 'visible', NOW)).resolves.toBe(false);
    const flipped = await stored();
    expect(flipped?.forcedVisibility).toBe('visible');
    expect(flipped).not.toHaveProperty('reportStatus');
    expect(flipped).not.toHaveProperty('reportChangedAt');
  });

  it('does not re-report a toggle that changes nothing', async () => {
    await putRow('reported');
    await expect(repository.setForcedVisibility(SRC, 'auto', NOW)).resolves.toBe(false);
    expect(await stored()).toMatchObject({ reportStatus: 'reported', reportChangedAt: REPORTED_AT });
  });

  it('does not re-report on an access-time touch or a rehome', async () => {
    await putRow('reported');
    await repository.touch(SRC, NOW);
    await repository.rehome(SRC, 'other.example', NOW);
    expect(await stored()).toMatchObject({
      hostname: 'other.example',
      reportStatus: 'reported',
      reportChangedAt: REPORTED_AT,
    });
  });

  it('keeps the hostname a pending row is reported under when the image is seen on another host', async () => {
    await putRow('pending', { reportHostname: 'example.com' });
    await repository.rehome(SRC, 'wiki.corp.internal', NOW);
    await repository.setForcedVisibility(SRC, 'visible', NOW);
    expect(await stored()).toMatchObject({
      hostname: 'wiki.corp.internal',
      reportHostname: 'example.com',
      reportStatus: 'pending',
    });
  });

  it('leaves a row in another storage format untouched', async () => {
    await putRow('reported');
    await mediaCacheDb.imagePredictions.update(SRC, { formatVersion: 0 });
    await expect(repository.setForcedVisibility(SRC, 'visible', NOW)).resolves.toBe(false);
    expect(await stored()).toMatchObject({ forcedVisibility: 'auto', reportStatus: 'reported' });
  });

  it('reports nothing for a src that has no row', async () => {
    await expect(repository.setForcedVisibility(SRC, 'visible', NOW)).resolves.toBe(false);
    expect(await stored()).toBeUndefined();
  });
});

const FORMAT_NOW = 1_700_000_000_000;

const LOCAL: IReportTracking = { provenance: 'local' };

const floorDetection = detection(0.06);

const raw = (overrides: Partial<IRawImagePrediction> = {}): IRawImagePrediction =>
  rawImagePrediction({
    predictions: [floorDetection],
    topUnsafeScore: 0.06,
    timestamp: FORMAT_NOW,
    cacheMetadata: { createdAt: FORMAT_NOW, accessedAt: FORMAT_NOW },
    ...overrides,
  });

const grid = encodeScoreGrid(
  { width: 1, height: 1, cellWidth: 100, cellHeight: 100 },
  Uint8Array.of(20),
  Uint8Array.of(1),
  { 1: 'breast' },
);

describe('toStoredImagePrediction', () => {
  it('keeps the floor detections of an instance model under the current format', () => {
    const stored = toStoredImagePrediction(raw(), LOCAL);
    expect(stored.predictions).toEqual([floorDetection]);
    expect(stored.formatVersion).toBe(IMAGE_PREDICTION_FORMAT_VERSION);
  });

  it('keeps only the score grid of a semantic model', () => {
    const stored = toStoredImagePrediction(raw({ scoreGrid: grid }), LOCAL);
    expect(stored.scoreGrid).toEqual(grid);
    expect(stored.predictions).toEqual([]);
  });
});

describe('isLiveImagePrediction', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(FORMAT_NOW);
  });

  afterEach(() => vi.useRealTimers());

  it('accepts a fresh row in the current format', () => {
    expect(isLiveImagePrediction(toStoredImagePrediction(raw(), LOCAL))).toBe(true);
  });

  it('treats a row written before the format marker as a miss', () => {
    expect(isLiveImagePrediction(raw() as never)).toBe(false);
  });

  it('treats a row in another format as a miss', () => {
    expect(isLiveImagePrediction({ ...toStoredImagePrediction(raw(), LOCAL), formatVersion: 0 })).toBe(false);
  });

  it('still expires a current-format row', () => {
    const expired = toStoredImagePrediction(
      raw({ cacheMetadata: { createdAt: FORMAT_NOW, accessedAt: FORMAT_NOW, expires: FORMAT_NOW - 1 } }),
      LOCAL,
    );
    expect(isLiveImagePrediction(expired)).toBe(false);
  });
});
