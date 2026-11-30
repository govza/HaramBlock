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

import type { IPendingImageReport, IRawImagePrediction, IReportTracking, ReportStatus } from '@/utils/types';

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

describe('ImagePredictionRepository sender queries', () => {
  const repository = new ImagePredictionRepository();
  const putTracked = (src: string, tracking: Partial<IReportTracking>, overrides: Partial<IRawImagePrediction> = {}) =>
    repository.putInferredRow(rawImagePrediction({ src, ...overrides }), { provenance: 'local', ...tracking });
  const putPending = (src: string, reportChangedAt: number, overrides: Partial<IRawImagePrediction> = {}) =>
    putTracked(src, { reportStatus: 'pending', reportChangedAt, reportHostname: 'example.com' }, overrides);
  const srcsOf = (reports: IPendingImageReport[]) => reports.map(({ prediction }) => prediction.src);

  beforeEach(() => mediaCacheDb.imagePredictions.clear());

  it('finds pending rows newest first, up to the limit', async () => {
    await putPending('https://cdn.example.com/old.jpg', 1);
    await putPending('https://cdn.example.com/new.jpg', 3);
    await putPending('https://cdn.example.com/mid.jpg', 2);

    expect(srcsOf(await repository.findPending(2))).toEqual([
      'https://cdn.example.com/new.jpg',
      'https://cdn.example.com/mid.jpg',
    ]);
  });

  it('finds a pending row as its report: no tracking fields, under the hostname it is reported under', async () => {
    await putPending(SRC, 7);
    await repository.rehome(SRC, 'wiki.corp.internal', NOW);

    const [report] = await repository.findPending(1);

    expect(report).toMatchObject({ formatVersion: 1, reportChangedAt: 7, prediction: { hostname: 'example.com' } });
    expect(report?.prediction).not.toHaveProperty('reportHostname');
    expect(report?.prediction).not.toHaveProperty('reportStatus');
    expect(report?.prediction).not.toHaveProperty('provenance');
  });

  it('never finds a pending row that kept no hostname to be reported under', async () => {
    await putTracked(SRC, { reportStatus: 'pending', reportChangedAt: 1 });

    await expect(repository.findPending(10)).resolves.toEqual([]);
  });

  it('finds only pending rows that changed before the quiet bound', async () => {
    await putPending('https://cdn.example.com/settled.jpg', 1);
    await putPending('https://cdn.example.com/busy.jpg', 5);

    expect(srcsOf(await repository.findPending(10, 5))).toEqual(['https://cdn.example.com/settled.jpg']);
  });

  it('skips reported, rejected, untracked, expired and other-format rows', async () => {
    await putTracked('https://cdn.example.com/reported.jpg', { reportStatus: 'reported', reportChangedAt: 1 });
    await putTracked('https://cdn.example.com/rejected.jpg', { reportStatus: 'rejected', reportChangedAt: 1 });
    await putTracked('https://cdn.example.com/untracked.jpg', {});
    await putPending('https://cdn.example.com/expired.jpg', 1, {
      cacheMetadata: { createdAt: 0, accessedAt: 0, expires: 1 },
    });
    await putPending('https://cdn.example.com/old-format.jpg', 1);
    await mediaCacheDb.imagePredictions.update('https://cdn.example.com/old-format.jpg', { formatVersion: 0 });

    await expect(repository.findPending(10)).resolves.toEqual([]);
  });

  it('marks a row reported when it is unchanged since the read', async () => {
    await putPending(SRC, REPORTED_AT);
    await repository.markReported(SRC, REPORTED_AT);
    expect(await stored()).toMatchObject({ reportStatus: 'reported', reportChangedAt: REPORTED_AT });
  });

  it('keeps a row pending when it changed since the read', async () => {
    await putPending(SRC, REPORTED_AT);
    await repository.setForcedVisibility(SRC, 'visible', NOW);
    await repository.markReported(SRC, REPORTED_AT);
    expect(await stored()).toMatchObject({ reportStatus: 'pending', reportChangedAt: NOW });
  });

  it('marks a row rejected only when it is unchanged since the read', async () => {
    await putPending(SRC, REPORTED_AT);
    await putPending('https://cdn.example.com/changed.jpg', NOW);

    await repository.markRejected(SRC, REPORTED_AT);
    await repository.markRejected('https://cdn.example.com/changed.jpg', REPORTED_AT);

    expect(await stored()).toMatchObject({ reportStatus: 'rejected' });
    expect(await mediaCacheDb.imagePredictions.get('https://cdn.example.com/changed.jpg')).toMatchObject({
      reportStatus: 'pending',
    });
  });

  it('marks nothing for a src that has no row', async () => {
    await repository.markReported(SRC, REPORTED_AT);
    await repository.markRejected(SRC, REPORTED_AT);
    expect(await stored()).toBeUndefined();
  });

  it('puts rejected rows back to pending, keeping their change time', async () => {
    await putTracked(SRC, { reportStatus: 'rejected', reportChangedAt: REPORTED_AT });
    await putTracked('https://cdn.example.com/reported.jpg', { reportStatus: 'reported', reportChangedAt: 1 });

    await expect(repository.requeueRejected()).resolves.toBe(1);

    expect(await stored()).toMatchObject({ reportStatus: 'pending', reportChangedAt: REPORTED_AT });
    expect(await mediaCacheDb.imagePredictions.get('https://cdn.example.com/reported.jpg')).toMatchObject({
      reportStatus: 'reported',
    });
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
