import PQueue from 'p-queue';

import { BatchCollector, type BatchItemResult } from '@/entrypoints/background/services/batchCollector';
import { getMeter, METRIC } from '@/utils/telemetry';

import type { IInferenceTask, IRawImagePrediction } from '@/utils/types';

type RunInferenceBatch = (tasks: IInferenceTask[]) => Promise<Array<BatchItemResult<IRawImagePrediction>>>;

/**
 * What a caller may attach to one task it hands to the runner: a signal that withdraws the task while it still waits,
 * and a notice for the moment it leaves the queue and inference begins.
 */
interface RunInferenceTaskOptions {
  abortSignal?: AbortSignal;
  onTaskStarted?: () => void;
}

/**
 * Runs inference tasks: a task goes in, its raw prediction comes out. Which task runs next (higher priority first),
 * how many are admitted at once and how they are batched into one model run all follow the active model's batch cap,
 * read again each time a task is admitted, so a model switch needs no notice.
 */
export class InferenceRunner {
  private readonly queue = new PQueue({ concurrency: 1 });
  private readonly queuedTaskIds = new Map<IInferenceTask, string>();
  private readonly batchCollector: BatchCollector<IInferenceTask, IRawImagePrediction>;
  private nextTaskId = 0;

  constructor(
    runInferenceBatch: RunInferenceBatch,
    private readonly getBatchCap: () => number,
  ) {
    this.batchCollector = new BatchCollector(runInferenceBatch, {
      getCap: getBatchCap,
      getPriority: task => task.priority,
    });
    getMeter('inference')
      .createObservableGauge(METRIC.inferenceQueueDepth)
      .addCallback(result => result.observe(this.queue.size + this.queue.pending));
  }

  /**
   * Rejects with the task's own failure, or with the abort reason when the signal withdrew it before it started.
   */
  async runInferenceTask(
    task: IInferenceTask,
    { abortSignal, onTaskStarted }: RunInferenceTaskOptions = {},
  ): Promise<IRawImagePrediction> {
    this.admitUpToBatchCap();
    const id = String(this.nextTaskId++);
    this.queuedTaskIds.set(task, id);
    try {
      return await this.queue.add(
        () => {
          this.queuedTaskIds.delete(task);
          this.admitUpToBatchCap();
          onTaskStarted?.();
          return this.batchCollector.submit(task);
        },
        { priority: task.priority, signal: abortSignal, id },
      );
    } finally {
      this.queuedTaskIds.delete(task);
    }
  }

  raiseTaskPriority(task: IInferenceTask, priority: number): void {
    task.priority = priority;
    const id = this.queuedTaskIds.get(task);
    if (id !== undefined) this.queue.setPriority(id, priority);
  }

  hasUnfinishedTasks(): boolean {
    return this.queue.size > 0 || this.queue.pending > 0;
  }

  /**
   * Calls back every time the last queued or running task finishes; the returned function unsubscribes.
   */
  onAllTasksFinished(callback: () => void): () => void {
    this.queue.on('idle', callback);
    return () => this.queue.off('idle', callback);
  }

  /**
   * Admitting more than one batch would let low-priority tasks form a second batch ahead of an active-tab task
   * the queue has not admitted yet.
   */
  private admitUpToBatchCap(): void {
    const batchCap = Math.max(1, this.getBatchCap());
    if (this.queue.concurrency !== batchCap) this.queue.concurrency = batchCap;
  }
}
