import { describe, expect, it, vi } from 'vitest';

import { InferenceOrchestrationService } from '@/entrypoints/background/services/inferenceOrchestrationService';
import { QueueService } from '@/entrypoints/background/services/queueService';
import { detection, rawImagePrediction } from '@/utils/__tests__/imagePredictionFixtures';
import { DEFAULT_HOST_SETTINGS } from '@/utils/constants/hostsettings';

import type { ImagePredictionService } from '@/entrypoints/background/services/imagePredictionService';
import type {
  IImagePrediction,
  IMediaMetadata,
  ImageInferenceResult,
  IInferenceTask,
  IRawImagePrediction,
} from '@/utils/types';

const { processInferenceTask, gates } = vi.hoisted(() => {
  const gates = new Map<string, () => void>();
  const processInferenceTask = vi.fn(
    (task: { imageSrc: string }) =>
      new Promise<IRawImagePrediction>(resolve => {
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

const cachedPredictionFor = vi.fn((_src: string, _reader: unknown) => Promise.resolve<IImagePrediction | null>(null));
const recordInferredPrediction = vi.fn((prediction: IRawImagePrediction, _reader: unknown) =>
  Promise.resolve(prediction as IImagePrediction),
);
const imagePredictionService = { cachedPredictionFor, recordInferredPrediction } as unknown as ImagePredictionService;

function setup() {
  const queue = new QueueService();
  const service = new InferenceOrchestrationService(queue, imagePredictionService);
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

const okPrediction = (results: ImageInferenceResult[], src: string) =>
  results.flatMap(result => (result.status === 'ok' && result.prediction.src === src ? [result.prediction] : []))[0];

describe('InferenceOrchestrationService image predictions', () => {
  it('records a finished inference for its reader under the model that made it', async () => {
    recordInferredPrediction.mockClear();
    const { results, schedule } = setup();
    await schedule('fresh');
    await vi.waitFor(() => expect(statuses(results, 'fresh')).toEqual(['started']));
    release('fresh');
    await vi.waitFor(() => expect(statuses(results, 'fresh')).toEqual(['started', 'ok']));
    expect(recordInferredPrediction).toHaveBeenCalledWith(
      expect.objectContaining({ src: 'fresh', modelId: 'test-model' }),
      { hostname: 'example.com', isIncognito: false },
    );
  });

  it('emits what the reader should see of a fresh result, not the raw record', async () => {
    const seenByReader = { ...rawImagePrediction({ src: 'floor' }), predictions: [detection(0.8)] } as IImagePrediction;
    recordInferredPrediction.mockResolvedValueOnce(seenByReader);
    const { results, schedule } = setup();
    await schedule('floor');
    release('floor');
    await vi.waitFor(() => expect(okPrediction(results, 'floor')).toBe(seenByReader));
  });

  it('answers a cached image without running or recording an inference', async () => {
    recordInferredPrediction.mockClear();
    const cached = rawImagePrediction({ src: 'cached' }) as IImagePrediction;
    cachedPredictionFor.mockResolvedValueOnce(cached);
    const { results, schedule } = setup();
    await schedule('cached');
    expect(okPrediction(results, 'cached')).toBe(cached);
    expect(cachedPredictionFor).toHaveBeenLastCalledWith('cached', { hostname: 'example.com', isIncognito: false });
    expect(recordInferredPrediction).not.toHaveBeenCalled();
    expect(processInferenceTask).not.toHaveBeenCalledWith(expect.objectContaining({ imageSrc: 'cached' }));
  });

  it('reads and records as an incognito reader for an incognito tab', async () => {
    const { results, schedule } = setup();
    await schedule('private', 0, true);
    await vi.waitFor(() => expect(statuses(results, 'private')).toEqual(['started']));
    release('private');
    await vi.waitFor(() => expect(statuses(results, 'private')).toEqual(['started', 'ok']));
    const incognitoReader = { hostname: 'example.com', isIncognito: true };
    expect(cachedPredictionFor).toHaveBeenLastCalledWith('private', incognitoReader);
    expect(recordInferredPrediction).toHaveBeenLastCalledWith(
      expect.objectContaining({ src: 'private' }),
      incognitoReader,
    );
  });
});
