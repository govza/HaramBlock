import { describe, expect, it, vi } from 'vitest';

import { InferenceRunner } from '@/entrypoints/background/services/inferenceRunner';
import { rawImagePrediction } from '@/utils/__tests__/imagePredictionFixtures';

import type { IInferenceTask } from '@/utils/types';

const task = (imageSrc: string, priority = 0): IInferenceTask => ({ imageSrc, priority }) as IInferenceTask;

function setup(initialBatchCap = 1) {
  let batchCap = initialBatchCap;
  const gates = new Map<string, () => void>();
  const failures = new Map<string, Error>();
  const batches: string[][] = [];
  const runInferenceBatch = (tasks: IInferenceTask[]) => {
    batches.push(tasks.map(({ imageSrc }) => imageSrc));
    return Promise.all(
      tasks.map(async ({ imageSrc }) => {
        await new Promise<void>(resolve => gates.set(imageSrc, resolve));
        const error = failures.get(imageSrc);
        return error ? { error } : { result: rawImagePrediction({ src: imageSrc }) };
      }),
    );
  };
  const runner = new InferenceRunner(runInferenceBatch, () => batchCap);
  const started: string[] = [];
  const run = (queued: IInferenceTask, abortSignal?: AbortSignal) =>
    runner.runInferenceTask(queued, { abortSignal, onTaskStarted: () => started.push(queued.imageSrc) });
  const finish = async (imageSrc: string) => {
    await vi.waitFor(() => expect(gates.has(imageSrc)).toBe(true));
    gates.get(imageSrc)?.();
    gates.delete(imageSrc);
  };
  return {
    runner,
    run,
    finish,
    started,
    batches,
    failures,
    setBatchCap: (cap: number) => {
      batchCap = cap;
    },
  };
}

describe('InferenceRunner running a task', () => {
  it('resolves with the raw prediction of the task', async () => {
    const { run, finish } = setup();
    const prediction = run(task('a'));
    await finish('a');
    await expect(prediction).resolves.toMatchObject({ src: 'a' });
  });

  it('rejects with the failure of that task only', async () => {
    const { run, finish, failures } = setup();
    failures.set('bad', new Error('decode failed'));
    const bad = run(task('bad'));
    const good = run(task('good'));
    const badRejected = expect(bad).rejects.toThrow('decode failed');
    await finish('bad');
    await finish('good');
    await badRejected;
    await expect(good).resolves.toMatchObject({ src: 'good' });
  });

  it('announces a task as started only when it leaves the queue', async () => {
    const { run, finish, started } = setup();
    const first = run(task('first'));
    const second = run(task('second'));
    await vi.waitFor(() => expect(started).toEqual(['first']));
    await finish('first');
    await vi.waitFor(() => expect(started).toEqual(['first', 'second']));
    await finish('second');
    await Promise.all([first, second]);
  });
});

describe('InferenceRunner ordering', () => {
  it('runs a higher priority task before earlier lower priority ones', async () => {
    const { run, finish, started } = setup();
    const running = run(task('running'));
    await vi.waitFor(() => expect(started).toEqual(['running']));
    const background = run(task('background', 0));
    const activeTab = run(task('active-tab', 30));
    await finish('running');
    await finish('active-tab');
    await finish('background');
    await Promise.all([running, background, activeTab]);
    expect(started).toEqual(['running', 'active-tab', 'background']);
  });

  it('moves a queued task ahead of its siblings when its priority is raised', async () => {
    const { runner, run, finish, started } = setup();
    const running = run(task('running'));
    await vi.waitFor(() => expect(started).toEqual(['running']));
    const first = run(task('first'));
    const secondTask = task('second');
    const second = run(secondTask);
    runner.raiseTaskPriority(secondTask, 30);
    await finish('running');
    await finish('second');
    await finish('first');
    await Promise.all([running, first, second]);
    expect(started).toEqual(['running', 'second', 'first']);
    expect(secondTask.priority).toBe(30);
  });

  it('accepts a raised priority for a task that already started or never ran', async () => {
    const { runner, run, finish } = setup();
    const runningTask = task('running');
    const running = run(runningTask);
    expect(() => runner.raiseTaskPriority(runningTask, 30)).not.toThrow();
    expect(() => runner.raiseTaskPriority(task('unknown'), 30)).not.toThrow();
    await finish('running');
    await running;
  });

  it('withdraws an aborted task before it starts', async () => {
    const { run, finish, started } = setup();
    const running = run(task('running'));
    await vi.waitFor(() => expect(started).toEqual(['running']));
    const controller = new AbortController();
    const stale = run(task('stale-frame'), controller.signal);
    const latest = run(task('latest-frame'));
    controller.abort();
    const staleRejected = expect(stale).rejects.toBeDefined();
    await finish('running');
    await finish('latest-frame');
    await Promise.all([running, latest, staleRejected]);
    expect(started).toEqual(['running', 'latest-frame']);
  });
});

describe('InferenceRunner batching', () => {
  it('runs one task at a time while the batch cap is 1', async () => {
    const { run, finish, batches } = setup(1);
    const all = [run(task('a')), run(task('b'))];
    await finish('a');
    await finish('b');
    await Promise.all(all);
    expect(batches).toEqual([['a'], ['b']]);
  });

  it('runs tasks that arrive together as one batch up to the cap', async () => {
    const { run, finish, batches } = setup(2);
    const all = [run(task('a')), run(task('b')), run(task('c'))];
    await finish('a');
    await finish('b');
    await finish('c');
    await Promise.all(all);
    expect(batches).toEqual([['a', 'b'], ['c']]);
  });

  it('follows a batch cap that changed, without being told', async () => {
    const { run, finish, batches, setBatchCap } = setup(1);
    const first = run(task('first'));
    await finish('first');
    await first;
    setBatchCap(2);
    const all = [run(task('a')), run(task('b'))];
    await finish('a');
    await finish('b');
    await Promise.all(all);
    expect(batches).toEqual([['first'], ['a', 'b']]);
  });
});

describe('InferenceRunner unfinished tasks', () => {
  it('reports unfinished tasks until the last one finishes, then calls back', async () => {
    const { runner, run, finish } = setup();
    const onAllTasksFinished = vi.fn();
    const unsubscribe = runner.onAllTasksFinished(onAllTasksFinished);
    expect(runner.hasUnfinishedTasks()).toBe(false);

    const all = [run(task('a')), run(task('b'))];
    expect(runner.hasUnfinishedTasks()).toBe(true);
    await finish('a');
    expect(onAllTasksFinished).not.toHaveBeenCalled();
    await finish('b');
    await Promise.all(all);

    await vi.waitFor(() => expect(onAllTasksFinished).toHaveBeenCalledTimes(1));
    expect(runner.hasUnfinishedTasks()).toBe(false);

    unsubscribe();
    const again = run(task('c'));
    await finish('c');
    await again;
    expect(onAllTasksFinished).toHaveBeenCalledTimes(1);
  });
});
