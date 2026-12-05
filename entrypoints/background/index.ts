import { getAvailableModels } from '@inference-runtime';

import { DiwanApi } from '@/api';
import {
  ContextMenuListener,
  initDataCollectionListener,
  initHostSettingsObserver,
  initInstallListener,
  IconEventListener,
} from '@/entrypoints/background/events';
import {
  CacheEvictionService,
  HostSettingsService,
  ImagePredictionService,
  VideoPredictionCacheService,
  MediaFetchService,
  ModelService,
  InferenceRunner,
  InferenceOrchestrationService,
  IconService,
  CloudReportingService,
} from '@/entrypoints/background/services';
import {
  BALANCED_MODEL_ID,
  BASELINE_MODEL_ID,
  isAutoPreference,
  isBackendCapableOf,
} from '@/entrypoints/background/services/autoModelDecision';
import { AutoModelService } from '@/entrypoints/background/services/autoModelService';
import { FirefoxLookaheadHostService } from '@/entrypoints/background/services/firefoxLookaheadHostService';
import { resolveVideoCapability } from '@/utils/capabilities/videoCapability';
import { getBatchCap, getInferenceBackend, initializeInference, processInferenceBatch } from '@/utils/inference';
import { CompositeProvideAdapter, provideBackgroundRpc } from '@/utils/messaging';
import { getModelSettings, setModelSettings, updateAutoModelState, type ModelSettings } from '@/utils/modelSettings';
import { ATTR, getLogger, setCommonAttributes } from '@/utils/telemetry';
import { initBackgroundTelemetry } from '@/utils/telemetry/setup/background';

initBackgroundTelemetry();
const log = getLogger('background');

// Resolve which model to load at startup. A manual preference always wins. In auto mode, honor the
// remembered auto selection when this environment can run it - unlike the old auto switcher, a
// remembered sem-i320 on a WebGPU browser is a legitimate slow-GPU verdict, not forced back up to
// the balanced default. The real backend is unknown until the session exists, so WebGPU API
// availability is the proxy: with it, first-run starts at the balanced sem-i448 (~25ms on WebGPU);
// without it, the registry baseline sem-i320 loads (sem-i448 is ~110ms on WASM).
function getStartupModelId(settings: ModelSettings): string | undefined {
  if (!isAutoPreference(settings.preference)) {
    return settings.preference;
  }

  const hasWebGpu = 'gpu' in navigator;
  const remembered = settings.auto?.selectedModelId;
  if (remembered) {
    return isBackendCapableOf(remembered, hasWebGpu ? 'webgpu' : 'wasm') ? remembered : BASELINE_MODEL_ID;
  }

  return hasWebGpu ? BALANCED_MODEL_ID : undefined;
}

export default defineBackground({
  type: 'module',
  main() {
    initInstallListener();
    initDataCollectionListener();

    void resolveVideoCapability().catch(error => {
      log.error('capability.video.resolve.failed', { error });
    });

    // Initialize core services (business logic layer)
    const hostSettingsService = new HostSettingsService();
    const imagePredictionService = new ImagePredictionService(hostSettingsService);
    const iconService = new IconService();
    const modelService = new ModelService();
    const inferenceRunner = new InferenceRunner(processInferenceBatch, getBatchCap);

    const videoPredictionCacheService = new VideoPredictionCacheService();
    const cloudReportingService = new CloudReportingService(new DiwanApi());
    cloudReportingService.listen();
    imagePredictionService.setOnReportPending(() => void cloudReportingService.onReportPending());
    const inferenceService = new InferenceOrchestrationService(inferenceRunner, imagePredictionService);
    const mediaFetchService = new MediaFetchService();
    new FirefoxLookaheadHostService(inferenceService, hostSettingsService, videoPredictionCacheService).listen();

    // Initialize event listeners (event handling layer)
    const contextMenuListener = new ContextMenuListener();
    const iconEventListener = new IconEventListener();

    // Initialize and provide BackgroundRpc via comctx
    // Uses CompositeProvideAdapter to handle both browser.runtime and MessageChannel transports
    const backgroundRpc = provideBackgroundRpc(
      new CompositeProvideAdapter(),
      hostSettingsService,
      imagePredictionService,
      inferenceService,
      iconService,
      modelService,
      mediaFetchService,
      videoPredictionCacheService,
    );
    log.debug('rpc.initialized');

    void new CacheEvictionService().evictExpired();

    // Reap a closed tab's subscription entries; frames that navigate away are
    // evicted when their successor re-subscribes (see BackgroundRpc.subscribe)
    browser.tabs.onRemoved.addListener(tabId => backgroundRpc.releaseTab(tabId));

    // Wire up inference service to emit predictions via BackgroundRpc
    inferenceService.setOnImagePredictionsCallback((results, hostname) => {
      backgroundRpc.emitImagePredictions(results, hostname);
    });
    inferenceService.setOnFramePredictionsCallback((results, hostname) => {
      backgroundRpc.emitFramePredictions(results, hostname);
    });
    inferenceService.setOnGifFramePredictionsCallback((results, hostname) => {
      backgroundRpc.emitGifFramePredictions(results, hostname);
    });

    // Latency-driven auto model switching (initialized after inference below).
    const autoModelService = new AutoModelService(modelService, inferenceRunner);

    // Initialize all event listeners
    contextMenuListener.initialize((src, forcedVisibility) => {
      backgroundRpc.emitContextMenuToggle(src, forcedVisibility);
    });
    iconEventListener.initialize();

    // Initialize hostSettings observer to react to database changes
    initHostSettingsObserver(() => {
      hostSettingsService.invalidate();
      void iconService.updateIconForActiveTab();
    });

    // Initialize inference with the resolved startup model, then the auto model service.
    void (async () => {
      const settings = await getModelSettings();
      const isAuto = isAutoPreference(settings.preference);
      const preferredModelId = getStartupModelId(settings);

      try {
        await initializeInference(preferredModelId);
      } catch (error) {
        if (!preferredModelId) {
          throw error;
        }

        // The model failed to load. initializeModel rolls currentModelId back to the default on
        // failure, so the no-arg call falls back to a model that loads. Only forget a stored choice
        // when it's genuinely gone from the registry - a transient failure shouldn't discard it.
        const stillAvailable = getAvailableModels().some(m => m.id === preferredModelId);
        log.warn('model.load.fallback', { [ATTR.modelId]: preferredModelId, stillAvailable, error });
        if (!stillAvailable) {
          if (isAuto) {
            await updateAutoModelState({ selectedModelId: undefined });
          } else {
            await setModelSettings({ preference: 'auto' });
          }
        }
        await initializeInference();
      }

      setCommonAttributes({ [ATTR.backend]: getInferenceBackend() });

      await autoModelService.initialize();
    })().catch(error => {
      log.error('inference.init.failed', { error });
    });
  },
});
