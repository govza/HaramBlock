import type { CloudFailure, CloudLookupOutcome, CloudReportOutcome, IDiwanApi } from '@/utils/types';

const NOT_CONNECTED: CloudFailure = { status: 'failed' };

/**
 * The api background services are given until the real one exists: every call fails without touching the
 * network, so pending records stay pending and are sent once a build carries the real api.
 */
export class DiwanApi implements IDiwanApi {
  reportImages(): Promise<CloudReportOutcome> {
    return Promise.resolve(NOT_CONNECTED);
  }

  reportVideo(): Promise<CloudReportOutcome> {
    return Promise.resolve(NOT_CONNECTED);
  }

  lookUpPredictions(): Promise<CloudLookupOutcome> {
    return Promise.resolve(NOT_CONNECTED);
  }
}
