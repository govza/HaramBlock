import 'fake-indexeddb/auto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';

const build = vi.hoisted(() => ({ isReportEnabled: true }));
vi.mock('@/utils/cloudPredictions/config', () => ({
  IS_CLOUD_PREDICTIONS_SERVER_CONFIGURED: true,
  get IS_CLOUD_PREDICTIONS_REPORT_ENABLED() {
    return build.isReportEnabled;
  },
}));
vi.mock('@/utils/constants/environment', () => ({ IS_CHROME: true }));
vi.mock('@inference-runtime', () => ({
  getAvailableModels: () => [{ id: 'sem-i320', version: '20260607', compatibilityKey: 'semantic:aurat_female' }],
}));

import { FakeDiwanApi } from '@/api/testing/fakeDiwanApi';
import { REPORT_ALARM_NAME, CloudReportingService } from '@/entrypoints/background/services/cloudReportingService';
import { rawImagePrediction } from '@/utils/__tests__/imagePredictionFixtures';
import { agree, decline } from '@/utils/cloudPredictions';
import { mediaCacheDb } from '@/utils/db/db';
import { ImagePredictionRepository } from '@/utils/db/imagePredictionRepository';

import type { IRawImagePrediction, IReportTracking } from '@/utils/types';

const NOW = 1_800_000_000_000;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const SRC = 'https://cdn.example.com/a.jpg';

const repository = new ImagePredictionRepository();

const putRow = (src: string, tracking: Partial<IReportTracking>, overrides: Partial<IRawImagePrediction> = {}) =>
  repository.putInferredRow(rawImagePrediction({ src, modelId: 'sem-i320', timestamp: NOW, ...overrides }), {
    provenance: 'local',
    ...tracking,
  });

const putPending = (src: string, reportChangedAt = NOW, overrides: Partial<IRawImagePrediction> = {}) =>
  putRow(src, { reportStatus: 'pending', reportChangedAt, reportHostname: 'example.com' }, overrides);

const statusOf = async (src: string) => (await mediaCacheDb.imagePredictions.get(src))?.reportStatus;

const scheduledAlarm = () => browser.alarms.get(REPORT_ALARM_NAME);

const fireAlarm = async () => {
  const alarm = await scheduledAlarm();
  if (!alarm) throw new Error('no report alarm is scheduled');
  await service.onAlarm(alarm);
};

const dueAlarm = (name = REPORT_ALARM_NAME) => ({ name, scheduledTime: Date.now(), persistAcrossSessions: false });

const sentReports = (call: number) => api.imageReportCalls[call]?.reports ?? [];

const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

let api: FakeDiwanApi;
let service: CloudReportingService;

const startService = () => {
  const started = new CloudReportingService(api);
  started.listen();
  return started;
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  fakeBrowser.reset();
  build.isReportEnabled = true;
  await mediaCacheDb.imagePredictions.clear();
  await agree();
  api = new FakeDiwanApi();
  service = startService();
});

afterEach(() => vi.useRealTimers());

describe('CloudReportingService timer', () => {
  it('schedules a flush 60 s ± 30 s ahead once a record becomes pending', async () => {
    await putPending(SRC);
    await service.onReportPending();

    const alarm = await scheduledAlarm();
    expect(alarm?.scheduledTime).toBeGreaterThanOrEqual(NOW + 30 * SECOND);
    expect(alarm?.scheduledTime).toBeLessThanOrEqual(NOW + 90 * SECOND);
  });

  it('does not push back a flush already scheduled', async () => {
    await putPending(SRC);
    await service.onReportPending();
    const first = await scheduledAlarm();

    advance(20 * SECOND);
    await service.onReportPending();

    expect((await scheduledAlarm())?.scheduledTime).toBe(first?.scheduledTime);
  });

  it('keeps no alarm and calls nothing while nothing is pending', async () => {
    await service.onReportPending();
    expect(await scheduledAlarm()).toBeUndefined();

    await putPending(SRC);
    await service.onReportPending();
    await mediaCacheDb.imagePredictions.clear();
    await fireAlarm();

    expect(api.imageReportCalls).toEqual([]);
    expect(await scheduledAlarm()).toBeUndefined();
  });

  it('schedules a flush at startup when records are already pending', async () => {
    await putPending(SRC);
    startService();
    await vi.waitFor(async () => expect(await scheduledAlarm()).toBeDefined());
  });
});

describe('CloudReportingService flush', () => {
  it('reports the raw record under the hostname that passed the filter, with the toggle and the Reporter ID', async () => {
    await putPending(SRC, NOW, { forcedVisibility: 'visible', topUnsafeScore: 0.07 });
    await repository.rehome(SRC, 'wiki.corp.internal', NOW);
    await service.onReportPending();

    await fireAlarm();

    const reporterId = (await browser.storage.local.get('cloudPredictionsReporterId')).cloudPredictionsReporterId;
    expect(api.imageReportCalls[0]?.reporterId).toBe(reporterId);
    expect(sentReports(0)).toHaveLength(1);
    const prediction = sentReports(0)[0]?.prediction;
    expect(sentReports(0)[0]).toMatchObject({ compatibilityKey: 'semantic:aurat_female', formatVersion: 1 });
    expect(prediction).toMatchObject({
      src: SRC,
      hostname: 'example.com',
      forcedVisibility: 'visible',
      topUnsafeScore: 0.07,
    });
    expect(prediction).not.toHaveProperty('reportStatus');
    expect(prediction).not.toHaveProperty('reportHostname');
    expect(prediction).not.toHaveProperty('pageUrl');
  });

  it('marks sent records reported and keeps no alarm once nothing is pending', async () => {
    await putPending(SRC);
    await service.onReportPending();

    await fireAlarm();

    expect(await statusOf(SRC)).toBe('reported');
    expect(await scheduledAlarm()).toBeUndefined();
  });

  it('sends the newest 200 records in one call and keeps the alarm for the rest', async () => {
    for (let index = 0; index < 201; index++) {
      await putPending(`https://cdn.example.com/${index}.jpg`, NOW - 201 + index);
    }
    await service.onReportPending();

    await fireAlarm();

    expect(api.imageReportCalls).toHaveLength(1);
    const sent = sentReports(0).map(({ prediction }) => prediction.src);
    expect(sent).toHaveLength(200);
    expect(sent[0]).toBe('https://cdn.example.com/200.jpg');
    expect(await statusOf('https://cdn.example.com/0.jpg')).toBe('pending');
    expect(await scheduledAlarm()).toBeDefined();
  });

  it('keeps a record pending when it changed during the send, and sends it again', async () => {
    await putPending(SRC);
    await service.onReportPending();
    api.stall();

    const flushing = fireAlarm();
    await vi.waitFor(() => expect(api.imageReportCalls).toHaveLength(1));
    await repository.setForcedVisibility(SRC, 'blocked', NOW + 1);
    api.release();
    await flushing;

    expect(await statusOf(SRC)).toBe('pending');
    await fireAlarm();
    expect(sentReports(1)[0]?.prediction.forcedVisibility).toBe('blocked');
    expect(await statusOf(SRC)).toBe('reported');
  });

  it('never sends an expired record, which eviction drops unsent', async () => {
    await putPending(SRC, NOW, { cacheMetadata: { createdAt: NOW, accessedAt: NOW, expires: NOW + 1 } });
    await service.onReportPending();
    advance(MINUTE);

    await fireAlarm();
    await repository.deleteExpired();

    expect(api.imageReportCalls).toEqual([]);
    expect(await mediaCacheDb.imagePredictions.get(SRC)).toBeUndefined();
  });

  it('marks a record whose model no longer ships rejected without sending it', async () => {
    await putPending(SRC, NOW, { modelId: 'retired-model' });
    await service.onReportPending();

    await fireAlarm();

    expect(api.imageReportCalls).toEqual([]);
    expect(await statusOf(SRC)).toBe('rejected');
  });
});

describe('CloudReportingService failures', () => {
  const failFlushAt = async (expectedWait: number) => {
    const flushedAt = Date.now();
    await fireAlarm();
    expect((await scheduledAlarm())?.scheduledTime).toBe(flushedAt + expectedWait);
    advance(expectedWait);
  };

  beforeEach(async () => {
    await putPending(SRC);
    await service.onReportPending();
  });

  it('keeps records pending and doubles the wait per failure up to an hour', async () => {
    api.failNext(...Array.from({ length: 8 }, () => ({ status: 'failed' as const })));

    for (const wait of [1, 2, 4, 8, 16, 32, 60, 60]) await failFlushAt(wait * MINUTE);

    expect(await statusOf(SRC)).toBe('pending');
    expect(api.imageReportCalls).toHaveLength(8);
  });

  it('resets the wait after a success', async () => {
    api.failNext({ status: 'failed' }, { status: 'failed' });
    await failFlushAt(MINUTE);
    await failFlushAt(2 * MINUTE);
    await fireAlarm();
    expect(await statusOf(SRC)).toBe('reported');

    await putPending('https://cdn.example.com/b.jpg', Date.now());
    await service.onReportPending();
    api.failNext({ status: 'failed' });
    await failFlushAt(MINUTE);
  });

  it('waits the Retry-After the server asked for, capped at 24 hours', async () => {
    api.failNext({ status: 'retryAfter', retryAfterMs: 5 * MINUTE }, { status: 'retryAfter', retryAfterMs: 48 * HOUR });

    await failFlushAt(5 * MINUTE);
    await failFlushAt(24 * HOUR);

    expect(await statusOf(SRC)).toBe('pending');
  });

  it('makes no call before the wait is over, even from a restarted service worker', async () => {
    api.failNext({ status: 'failed' });
    await fireAlarm();

    advance(30 * SECOND);
    const restarted = startService();
    await restarted.onReportPending();
    await restarted.onAlarm(dueAlarm());

    expect(api.imageReportCalls).toHaveLength(1);
    expect((await scheduledAlarm())?.scheduledTime).toBe(NOW + MINUTE);
  });

  it('keeps the failure count and next allowed time in session storage', async () => {
    api.failNext({ status: 'failed' });
    await fireAlarm();

    const session = await browser.storage.session.get(null);
    expect(Object.values(session)).toContainEqual({ failures: 1, nextAllowedAt: NOW + MINUTE });
  });

  it('marks the records of a refused call rejected and does not send them again', async () => {
    await putPending('https://cdn.example.com/b.jpg');
    api.failNext({ status: 'rejected' });

    await fireAlarm();

    expect(await statusOf(SRC)).toBe('rejected');
    expect(await statusOf('https://cdn.example.com/b.jpg')).toBe('rejected');
    expect(await scheduledAlarm()).toBeUndefined();
  });

  it('sends a refused record again once it changes', async () => {
    api.failNext({ status: 'rejected' });
    await fireAlarm();

    await repository.setForcedVisibility(SRC, 'visible', NOW + 1);
    await service.onReportPending();
    await fireAlarm();

    expect(api.imageReportCalls).toHaveLength(2);
    expect(await statusOf(SRC)).toBe('reported');
  });

  it('sends refused records again after an extension update', async () => {
    api.failNext({ status: 'rejected' });
    await fireAlarm();

    await service.onExtensionUpdated();
    await fireAlarm();

    expect(api.imageReportCalls).toHaveLength(2);
    expect(await statusOf(SRC)).toBe('reported');
  });
});

describe('CloudReportingService gates', () => {
  beforeEach(async () => {
    await putPending(SRC);
    await service.onReportPending();
  });

  it('sends nothing while Cloud Predictions is off and leaves statuses as they are', async () => {
    await decline();
    await service.onAlarm(dueAlarm());

    expect(api.imageReportCalls).toEqual([]);
    expect(await statusOf(SRC)).toBe('pending');
    expect(await scheduledAlarm()).toBeUndefined();
  });

  it('keeps no alarm for records made while off', async () => {
    await decline();
    await vi.waitFor(async () => expect(await scheduledAlarm()).toBeUndefined());

    await putPending('https://cdn.example.com/b.jpg');
    await service.onReportPending();

    expect(await scheduledAlarm()).toBeUndefined();
  });

  it('sends what was cached meanwhile once switched on', async () => {
    await decline();
    await putPending('https://cdn.example.com/b.jpg');
    await service.onReportPending();

    await agree();
    await vi.waitFor(async () => expect(await scheduledAlarm()).toBeDefined());
    await fireAlarm();

    expect(sentReports(0)).toHaveLength(2);
  });

  it('sends nothing from a build with reporting off', async () => {
    build.isReportEnabled = false;
    await service.onAlarm(dueAlarm());

    expect(api.imageReportCalls).toEqual([]);
    expect(await statusOf(SRC)).toBe('pending');
  });

  it('ignores other alarms', async () => {
    await service.onAlarm(dueAlarm('something-else'));
    expect(api.imageReportCalls).toEqual([]);
  });
});
