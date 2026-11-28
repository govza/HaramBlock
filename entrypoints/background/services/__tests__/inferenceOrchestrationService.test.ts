import { describe, expect, it, vi } from 'vitest';

import { InferenceOrchestrationService } from '@/entrypoints/background/services/inferenceOrchestrationService';
import { QueueService } from '@/entrypoints/background/services/queueService';
import { DEFAULT_HOST_SETTINGS } from '@/utils/constants/hostsettings';

import type { ImageCacheService } from '@/entrypoints/background/services/imageCacheService';
import type { IImagePrediction, IMediaMetadata, ImageInferenceResult, IInferenceTask } from '@/utils/types';

const { processInferenceTask, gates } = vi.hoisted(() => {
  const gates = new Map<string, () => void>();
  const processInferenceTask = vi.fn(
    (task: { imageSrc: string }) =>
      new Promise<IImagePrediction>(resolve => {
        gates.set(task.imageSrc, () =>
          resolve({
            src: task.imageSrc,
            hostname: 'example.com',
            width: 100,
            height: 100,
            predictions: [],
            timestamp: 0,
            cacheMetadata: { createdAt: 0, accessedAt: 0 },
            maskTransform: { scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0 },
            processingTime: {
              fetchTime: 0,
              decodeTime: 0,
              queueTime: 0,
              inferenceTime: 0,
              e2eTime: 0,
              backend: 'wasm',
            },
            forcedVisibility: 'auto',
          }),
        );
      }),
  );
  return { processInferenceTask, gates };
});

vi.mock('@inference-runtime', () => ({ getCurrentModelId: () => 'test-model' }));
vi.mock('@/utils/inference', () => ({
  getBatchCap: () => 1,
  getInferenceBackend: () => 'wasm',
  processInferenceBatch: vi.fn(),
  processInferenceTask,
}));
vi.mock('@/entrypoints/background/services/batchCollector', () => ({
  BatchCollector: class {
    submit = vi.fn();
  },
}));

const getCachedPredictionsBySrc = vi.fn((): Promise<IImagePrediction[]> => Promise.resolve([]));
const storeOwn = vi.fn(() => Promise.resolve());
const rehome = vi.fn((prediction: IImagePrediction, hostname: string) => ({ ...prediction, hostname }));
const cacheService = { getCachedPredictionsBySrc, storeOwn, rehome } as unknown as ImageCacheService;

function setup() {
  const queue = new QueueService();
  const service = new InferenceOrchestrationService(queue, cacheService);
  const results: ImageInferenceResult[] = [];
  service.setOnImagePredictionsCallback(batch => results.push(...batch));
  const schedule = (imageSrc: string, priority = 0, isIncognito = false) =>
    service.scheduleInferenceTask({
      input: { kind: 'src', imageSrc },
      hostname: 'example.com',
      hostSettings: DEFAULT_HOST_SETTINGS,
      mediaMetadata: { kind: 'image' } as IMediaMetadata,
      priority,
      isIncognito,
    });
  return { service, queue, results, schedule };
}

const statuses = (results: ImageInferenceResult[], src: string) =>
  results
    .filter(result => (result.status === 'ok' ? result.prediction.src : result.src) === src)
    .map(result => result.status);

const release = (src: string) => {
  gates.get(src)?.();
  gates.delete(src);
};

describe('InferenceOrchestrationService image dedupe', () => {
  it('broadcasts started when the task leaves the queue and ok when it completes', async () => {
    const { results, schedule } = setup();
    await schedule('a');
    await vi.waitFor(() => expect(statuses(results, 'a')).toEqual(['started']));
    release('a');
    await vi.waitFor(() => expect(statuses(results, 'a')).toEqual(['started', 'ok']));
    expect(processInferenceTask).toHaveBeenCalledTimes(1);
  });

  it('joins a queued duplicate instead of running it twice and raises its priority', async () => {
    const { results, schedule } = setup();
    await schedule('running');
    await vi.waitFor(() => expect(statuses(results, 'running')).toEqual(['started']));
    await schedule('queued', 0);
    await schedule('queued', 30);

    release('running');
    await vi.waitFor(() => expect(statuses(results, 'queued')).toEqual(['started']));
    const queuedTask = processInferenceTask.mock.calls.at(-1)?.[0] as IInferenceTask;
    expect(queuedTask.priority).toBe(30);
    release('queued');
    await vi.waitFor(() => expect(statuses(results, 'queued')).toEqual(['started', 'ok']));
    expect(processInferenceTask).toHaveBeenCalledTimes(2);
  });

  it('re-broadcasts started for a duplicate that joins an already running task', async () => {
    const { results, schedule } = setup();
    await schedule('a');
    await vi.waitFor(() => expect(statuses(results, 'a')).toEqual(['started']));
    await schedule('a');
    expect(statuses(results, 'a')).toEqual(['started', 'started']);
    release('a');
    await vi.waitFor(() => expect(statuses(results, 'a')).toEqual(['started', 'started', 'ok']));
    expect(processInferenceTask).toHaveBeenCalledTimes(1);
  });

  it('runs the same src again once the previous task has finished', async () => {
    const { results, schedule } = setup();
    await schedule('a');
    await vi.waitFor(() => expect(statuses(results, 'a')).toEqual(['started']));
    release('a');
    await vi.waitFor(() => expect(statuses(results, 'a')).toEqual(['started', 'ok']));
    await schedule('a');
    await vi.waitFor(() => expect(processInferenceTask).toHaveBeenCalledTimes(2));
    release('a');
  });
});

describe('InferenceOrchestrationService incognito tabs', () => {
  it('neither reads nor writes the image cache for an incognito tab', async () => {
    getCachedPredictionsBySrc.mockClear();
    storeOwn.mockClear();
    const { results, schedule } = setup();
    await schedule('private', 0, true);
    await vi.waitFor(() => expect(statuses(results, 'private')).toEqual(['started']));
    release('private');
    await vi.waitFor(() => expect(statuses(results, 'private')).toEqual(['started', 'ok']));
    expect(getCachedPredictionsBySrc).not.toHaveBeenCalled();
    expect(storeOwn).not.toHaveBeenCalled();
  });
});

describe('InferenceOrchestrationService image cache writes', () => {
  it('stores a finished inference as a local prediction under the model that made it', async () => {
    storeOwn.mockClear();
    const { results, schedule } = setup();
    await schedule('fresh');
    await vi.waitFor(() => expect(statuses(results, 'fresh')).toEqual(['started']));
    release('fresh');
    await vi.waitFor(() => expect(statuses(results, 'fresh')).toEqual(['started', 'ok']));
    expect(storeOwn).toHaveBeenCalledWith(expect.objectContaining({ src: 'fresh', modelId: 'test-model' }));
  });

  it('answers a cached image by rehoming its row, without storing it as a local prediction', async () => {
    storeOwn.mockClear();
    const cached = { src: 'cached', hostname: 'first.example', predictions: [] } as unknown as IImagePrediction;
    getCachedPredictionsBySrc.mockResolvedValueOnce([cached]);
    const { results, schedule } = setup();
    await schedule('cached');
    expect(results).toEqual([{ status: 'ok', prediction: { ...cached, hostname: 'example.com' } }]);
    expect(rehome).toHaveBeenCalledWith(cached, 'example.com');
    expect(storeOwn).not.toHaveBeenCalled();
    expect(processInferenceTask).not.toHaveBeenCalledWith(expect.objectContaining({ imageSrc: 'cached' }));
  });
});
