import { getAvailableModels } from '@inference-runtime';

import { getReporterId, isOn, onCloudPredictionsChange } from '@/utils/cloudPredictions';
import { IS_CLOUD_PREDICTIONS_REPORT_ENABLED } from '@/utils/cloudPredictions/config';
import { REPORT_BACKOFF_STORAGE_KEY } from '@/utils/cloudPredictions/storageKeys';
import {
  BACKOFF_CEILING_MS,
  BACKOFF_INITIAL_MS,
  IMAGE_REPORTS_PER_FLUSH,
  REPORT_FLUSH_INTERVAL_MS,
  REPORT_FLUSH_JITTER_MS,
  RETRY_AFTER_CAP_MS,
} from '@/utils/cloudPredictions/timings';
import { ImagePredictionRepository } from '@/utils/db/imagePredictionRepository';
import { getLogger } from '@/utils/telemetry';

import type {
  CloudFailure,
  CloudReportOutcome,
  ICloudImageReport,
  IDiwanApi,
  IPendingImageReport,
} from '@/utils/types';
import type { Browser } from 'wxt/browser';

const log = getLogger('cloudReportingService');

export const REPORT_ALARM_NAME = 'cloudPredictionsReport';

/**
 * The image rows the service works on directly: the pending ones newest first, and settling them once the server
 * answered.
 */
interface PendingImageRows {
  findPending(limit: number, quietBefore?: number): Promise<IPendingImageReport[]>;
  markReported(src: string, reportChangedAt: number): Promise<void>;
  markRejected(src: string, reportChangedAt: number): Promise<void>;
  requeueRejected(): Promise<number>;
}

/**
 * The service's failure streak and the earliest time it may call the server again, kept in session storage so a
 * service-worker restart does not reset it and a browser restart does.
 */
interface ReportBackoff {
  failures: number;
  nextAllowedAt: number;
}

const NO_BACKOFF: ReportBackoff = { failures: 0, nextAllowedAt: 0 };

const jitteredFlushDelay = (): number => REPORT_FLUSH_INTERVAL_MS + (Math.random() * 2 - 1) * REPORT_FLUSH_JITTER_MS;

const failureWaitMs = (failure: Exclude<CloudFailure, { status: 'rejected' }>, previousFailures: number): number => {
  if (failure.status === 'retryAfter') return Math.min(failure.retryAfterMs, RETRY_AFTER_CAP_MS);
  return Math.min(BACKOFF_INITIAL_MS * 2 ** previousFailures, BACKOFF_CEILING_MS);
};

const isReporting = (): Promise<boolean> => (IS_CLOUD_PREDICTIONS_REPORT_ENABLED ? isOn() : Promise.resolve(false));

const shippedCompatibilityKeys = (): ReadonlyMap<string, string> =>
  new Map(getAvailableModels().map(model => [model.id, model.compatibilityKey]));

/**
 * Shares this install's pending Local Predictions with the Shared Prediction Cache in the background. An alarm
 * exists only while records wait and Cloud Predictions is on; each flush sends the newest records in one call and
 * settles them by the server's answer, backing off on failures. Nothing about it is shown to the user.
 */
export class CloudReportingService {
  private flushing?: Promise<void>;

  constructor(
    private readonly api: IDiwanApi,
    private readonly images: PendingImageRows = new ImagePredictionRepository(),
  ) {}

  /**
   * Must run synchronously during background startup, so the alarm and update events are not missed.
   */
  listen(): void {
    browser.alarms.onAlarm.addListener(alarm => void this.onAlarm(alarm));
    browser.runtime.onInstalled.addListener(({ reason }) => {
      if (reason === 'update') void this.onExtensionUpdated();
    });
    onCloudPredictionsChange(() => void this.onReportPending());
    void this.onReportPending();
  }

  async onReportPending(): Promise<void> {
    try {
      await this.schedule();
    } catch (error) {
      log.warn('cloud_predictions.report.schedule_failed', { error });
    }
  }

  async onExtensionUpdated(): Promise<void> {
    try {
      const requeued = await this.images.requeueRejected();
      log.debug('cloud_predictions.report.requeued', { requeued });
    } catch (error) {
      log.warn('cloud_predictions.report.requeue_failed', { error });
    }
    await this.onReportPending();
  }

  async onAlarm(alarm: Browser.alarms.Alarm): Promise<void> {
    if (alarm.name !== REPORT_ALARM_NAME) return;
    this.flushing ??= this.flush()
      .catch((error: unknown) => log.warn('cloud_predictions.report.flush_failed', { error }))
      .finally(() => {
        this.flushing = undefined;
      });
    await this.flushing;
  }

  private async schedule(): Promise<void> {
    if (!(await this.hasWork())) {
      await browser.alarms.clear(REPORT_ALARM_NAME);
      return;
    }
    if (await browser.alarms.get(REPORT_ALARM_NAME)) return;
    const { nextAllowedAt } = await this.readBackoff();
    await this.alarmAt(Math.max(Date.now() + jitteredFlushDelay(), nextAllowedAt));
  }

  private async hasWork(): Promise<boolean> {
    if (!(await isReporting())) return false;
    const [pending] = await this.images.findPending(1);
    return pending !== undefined;
  }

  private async flush(): Promise<void> {
    const reporterId = await getReporterId();
    if (!(await isReporting()) || !reporterId) {
      await browser.alarms.clear(REPORT_ALARM_NAME);
      return;
    }
    const backoff = await this.readBackoff();
    if (Date.now() < backoff.nextAllowedAt) {
      await this.alarmAt(backoff.nextAllowedAt);
      return;
    }
    const outcome = await this.sendImages(reporterId);
    if (outcome?.status === 'failed' || outcome?.status === 'retryAfter') {
      await this.backOff(outcome, backoff);
      return;
    }
    if (outcome) await browser.storage.session.remove(REPORT_BACKOFF_STORAGE_KEY);
    await browser.alarms.clear(REPORT_ALARM_NAME);
    await this.schedule();
  }

  private async sendImages(reporterId: string): Promise<CloudReportOutcome | undefined> {
    const pending = await this.images.findPending(IMAGE_REPORTS_PER_FLUSH);
    const compatibilityKeys = shippedCompatibilityKeys();
    const sendable: { changedAt: number; report: ICloudImageReport }[] = [];
    for (const { prediction, formatVersion, reportChangedAt } of pending) {
      const compatibilityKey = prediction.modelId && compatibilityKeys.get(prediction.modelId);
      if (compatibilityKey) {
        sendable.push({ changedAt: reportChangedAt, report: { prediction, formatVersion, compatibilityKey } });
      } else {
        await this.images.markRejected(prediction.src, reportChangedAt);
      }
    }
    if (sendable.length === 0) return undefined;

    const outcome = await this.api.reportImages({ reporterId, reports: sendable.map(({ report }) => report) });
    log.debug('cloud_predictions.report.images', { count: sendable.length, status: outcome.status });
    const settle = (mark: 'markReported' | 'markRejected') =>
      Promise.all(sendable.map(({ changedAt, report }) => this.images[mark](report.prediction.src, changedAt)));
    if (outcome.status === 'ok') await settle('markReported');
    if (outcome.status === 'rejected') {
      log.warn('cloud_predictions.report.rejected', { count: sendable.length });
      await settle('markRejected');
    }
    return outcome;
  }

  private async backOff(
    failure: Exclude<CloudFailure, { status: 'rejected' }>,
    { failures }: ReportBackoff,
  ): Promise<void> {
    const next: ReportBackoff = {
      failures: failures + 1,
      nextAllowedAt: Date.now() + failureWaitMs(failure, failures),
    };
    await browser.storage.session.set({ [REPORT_BACKOFF_STORAGE_KEY]: next });
    await this.alarmAt(next.nextAllowedAt);
  }

  private async readBackoff(): Promise<ReportBackoff> {
    const stored = await browser.storage.session.get(REPORT_BACKOFF_STORAGE_KEY);
    return (stored[REPORT_BACKOFF_STORAGE_KEY] as ReportBackoff | undefined) ?? NO_BACKOFF;
  }

  private async alarmAt(when: number): Promise<void> {
    await browser.alarms.create(REPORT_ALARM_NAME, { when });
  }
}
