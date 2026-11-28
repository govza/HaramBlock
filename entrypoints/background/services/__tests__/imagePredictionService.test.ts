import 'fake-indexeddb/auto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ImagePredictionService } from '@/entrypoints/background/services/imagePredictionService';
import { detection, rawImagePrediction, storedImagePrediction } from '@/utils/__tests__/imagePredictionFixtures';
import { mediaCacheDb } from '@/utils/db/db';
import { ImagePredictionRepository } from '@/utils/db/imagePredictionRepository';

import type { HostSettingsService } from '@/entrypoints/background/services/hostSettingsService';
import type { IRawImagePrediction } from '@/utils/types';

vi.mock('@inference-runtime', () => ({
  getAvailableModels: () => [{ id: 'sem-i320', version: '20260607' }],
}));

const SRC = 'https://cdn.example.com/a.jpg';
const NOW = 1_800_000_000_000;
const READER = { hostname: 'example.com', isIncognito: false };
const INCOGNITO_READER = { hostname: 'example.com', isIncognito: true };

const strictnessByHost = new Map<string, number>();
const getHostSettings = vi.fn((hostname: string, _isIncognito: boolean) =>
  Promise.resolve({ strictness: strictnessByHost.get(hostname) ?? 0.5 }),
);

const inferred = (overrides: Partial<IRawImagePrediction> = {}): IRawImagePrediction =>
  rawImagePrediction({
    src: SRC,
    modelId: 'sem-i320',
    predictions: [detection(0.1), detection(0.6)],
    ...overrides,
  });

const cachedRow = () => mediaCacheDb.imagePredictions.get(SRC);

function setup() {
  const service = new ImagePredictionService({ getHostSettings } as unknown as HostSettingsService);
  const onReportPending = vi.fn();
  service.setOnReportPending(onReportPending);
  return { service, onReportPending };
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.clearAllMocks();
  strictnessByHost.clear();
  await mediaCacheDb.imagePredictions.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('ImagePredictionService recording an inferred prediction', () => {
  it('caches the raw record and answers it at the reader host strictness', async () => {
    const { service } = setup();

    const seen = await service.recordInferredPrediction(inferred(), READER);

    expect(seen.predictions).toEqual([detection(0.6)]);
    expect((await cachedRow())?.predictions).toEqual([detection(0.1), detection(0.6)]);
  });

  it('caches an eligible prediction as a local row that waits to be reported', async () => {
    const { service, onReportPending } = setup();

    await service.recordInferredPrediction(inferred(), READER);

    expect(await cachedRow()).toMatchObject({
      provenance: 'local',
      reportStatus: 'pending',
      reportChangedAt: NOW,
      reportHostname: 'example.com',
    });
    expect(onReportPending).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an image on the local network', { src: 'http://192.168.1.20/cam.jpg' }],
    ['an image shown on a page of the local network', { hostname: 'nas.local' }],
    ['an image the site marked private', { cacheMetadata: { createdAt: 0, accessedAt: 0, cacheControl: 'private' } }],
    ['a GIF', { cacheMetadata: { createdAt: 0, accessedAt: 0, contentType: 'image/gif' } }],
    ['a prediction of an unknown model', { modelId: 'unknown' }],
  ])('caches %s as a local row with no Report Status', async (_rule, overrides) => {
    const { service, onReportPending } = setup();
    const prediction = inferred(overrides);

    await service.recordInferredPrediction(prediction, { ...READER, hostname: prediction.hostname });

    const row = await mediaCacheDb.imagePredictions.get(prediction.src);
    expect(row?.provenance).toBe('local');
    expect(row).not.toHaveProperty('reportStatus');
    expect(onReportPending).not.toHaveBeenCalled();
  });

  it('answers an incognito reader at its strictness without caching anything', async () => {
    const { service, onReportPending } = setup();

    const seen = await service.recordInferredPrediction(inferred(), INCOGNITO_READER);

    expect(seen.predictions).toEqual([detection(0.6)]);
    expect(getHostSettings).toHaveBeenCalledWith('example.com', true);
    expect(await cachedRow()).toBeUndefined();
    expect(onReportPending).not.toHaveBeenCalled();
  });

  it('still answers when the cache write fails, announcing nothing', async () => {
    vi.spyOn(ImagePredictionRepository.prototype, 'putInferredRow').mockRejectedValueOnce(new Error('quota'));
    const { service, onReportPending } = setup();

    const seen = await service.recordInferredPrediction(inferred(), READER);

    expect(seen.predictions).toEqual([detection(0.6)]);
    expect(onReportPending).not.toHaveBeenCalled();
  });
});

describe('ImagePredictionService answering a prediction it does not cache', () => {
  it('answers at the reader host strictness, without raw fields, and leaves the cache empty', async () => {
    const { service, onReportPending } = setup();
    strictnessByHost.set('example.com', 0.95);

    const lenient = await service.thresholdedPredictionFor(inferred(), READER);
    strictnessByHost.set('example.com', 0.5);
    const strict = await service.thresholdedPredictionFor(inferred(), READER);

    expect(lenient.predictions).toEqual([detection(0.1), detection(0.6)]);
    expect(strict.predictions).toEqual([detection(0.6)]);
    expect(strict).not.toHaveProperty('scoreGrid');
    expect(await cachedRow()).toBeUndefined();
    expect(onReportPending).not.toHaveBeenCalled();
  });
});

describe('ImagePredictionService reading one cached image', () => {
  it('answers a row cached under another host at the reader host strictness, without raw fields', async () => {
    const { service } = setup();
    await service.recordInferredPrediction(inferred({ hostname: 'other.com' }), { ...READER, hostname: 'other.com' });
    strictnessByHost.set('other.com', 0.2);

    const seen = await service.cachedPredictionFor(SRC, { hostname: 'reader.com', isIncognito: false });

    expect(seen?.predictions).toEqual([detection(0.6)]);
    expect(seen?.hostname).toBe('reader.com');
    expect(seen).not.toHaveProperty('scoreGrid');
    expect(seen).not.toHaveProperty('formatVersion');
    expect(seen).not.toHaveProperty('provenance');
  });

  it('moves the row under the reader host and refreshes its access time', async () => {
    const { service } = setup();
    await service.recordInferredPrediction(inferred({ hostname: 'other.com' }), { ...READER, hostname: 'other.com' });

    await service.cachedPredictionFor(SRC, { hostname: 'reader.com', isIncognito: false });

    await vi.waitFor(async () =>
      expect(await cachedRow()).toMatchObject({ hostname: 'reader.com', cacheMetadata: { accessedAt: NOW } }),
    );
  });

  it('gives a different answer for the same row after a strictness change', async () => {
    const { service } = setup();
    await service.recordInferredPrediction(inferred(), READER);

    strictnessByHost.set('example.com', 0.95);
    const lenient = await service.cachedPredictionFor(SRC, READER);
    strictnessByHost.set('example.com', 0.2);
    const strict = await service.cachedPredictionFor(SRC, READER);

    expect([lenient?.predictions.length, strict?.predictions.length]).toEqual([2, 0]);
  });

  it('answers nothing for an expired row or one in another storage format', async () => {
    const { service } = setup();
    await mediaCacheDb.imagePredictions.put(
      storedImagePrediction({ src: SRC, cacheMetadata: { createdAt: NOW - 10_000, accessedAt: 0, maxAge: 1 } }),
    );
    await expect(service.cachedPredictionFor(SRC, READER)).resolves.toBeNull();

    await mediaCacheDb.imagePredictions.put(storedImagePrediction({ src: SRC, formatVersion: 0 }));
    await expect(service.cachedPredictionFor(SRC, READER)).resolves.toBeNull();
  });

  it('answers nothing to an incognito reader', async () => {
    const { service } = setup();
    await service.recordInferredPrediction(inferred(), READER);

    await expect(service.cachedPredictionFor(SRC, INCOGNITO_READER)).resolves.toBeNull();
  });
});

describe('ImagePredictionService reading the cached images of a host', () => {
  it('answers the rows of the reader host at its strictness and refreshes their access time', async () => {
    const { service } = setup();
    await service.recordInferredPrediction(inferred(), READER);
    await service.recordInferredPrediction(inferred({ src: 'https://other.com/b.jpg', hostname: 'other.com' }), {
      ...READER,
      hostname: 'other.com',
    });

    const seen = await service.cachedPredictionsFor(READER);

    expect(seen.map(prediction => prediction.src)).toEqual([SRC]);
    expect(seen[0]?.predictions).toEqual([detection(0.6)]);
    expect(seen[0]).not.toHaveProperty('formatVersion');
    await vi.waitFor(async () => expect((await cachedRow())?.cacheMetadata.accessedAt).toBe(NOW));
  });

  it('answers nothing to an incognito reader', async () => {
    const { service } = setup();
    await service.recordInferredPrediction(inferred(), READER);

    await expect(service.cachedPredictionsFor(INCOGNITO_READER)).resolves.toEqual([]);
  });
});

describe('ImagePredictionService Forced Visibility', () => {
  it('persists the toggle and announces a report when it flips a row that has a Report Status', async () => {
    const { service, onReportPending } = setup();
    await service.recordInferredPrediction(inferred(), READER);
    onReportPending.mockClear();

    await service.setForcedVisibility(SRC, 'visible', READER);
    await service.setForcedVisibility(SRC, 'visible', READER);

    expect((await cachedRow())?.forcedVisibility).toBe('visible');
    expect(onReportPending).toHaveBeenCalledTimes(1);
  });

  it('announces nothing for a row that was never eligible', async () => {
    const { service, onReportPending } = setup();
    await service.recordInferredPrediction(inferred({ modelId: 'unknown' }), READER);

    await service.setForcedVisibility(SRC, 'visible', READER);

    expect((await cachedRow())?.forcedVisibility).toBe('visible');
    expect(onReportPending).not.toHaveBeenCalled();
  });

  it('leaves the row alone for an incognito reader', async () => {
    const { service } = setup();
    await service.recordInferredPrediction(inferred(), READER);

    await service.setForcedVisibility(SRC, 'visible', INCOGNITO_READER);

    expect((await cachedRow())?.forcedVisibility).toBe('auto');
  });
});
