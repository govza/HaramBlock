import { isEligibleForReport } from '@/utils/cloudPredictions/eligibility';

import type { IRawImagePrediction, IReportTracking, StoredModelId } from '@/utils/types';

/**
 * The Cloud Predictions tracking an image row starts with when this install inferred it: a Local Prediction that
 * waits to be reported under the page hostname it was seen on when it is eligible, and has no Report Status when
 * it is not.
 */
export function inferredImageReportTracking(
  { src, hostname, modelId, cacheMetadata }: IRawImagePrediction,
  shippedModelIds: ReadonlySet<StoredModelId>,
  now: number,
): IReportTracking {
  const isReportable = isEligibleForReport(
    {
      media: { kind: 'image', src, contentType: cacheMetadata.contentType, cacheControl: cacheMetadata.cacheControl },
      hostname,
      modelId,
    },
    shippedModelIds,
  );
  if (!isReportable) return { provenance: 'local' };
  return { provenance: 'local', reportStatus: 'pending', reportChangedAt: now, reportHostname: hostname };
}
