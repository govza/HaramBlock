# Inference Pipeline

How a detected image becomes a set of masks: the background inference **implementation** - runtime
setup, the per-image stages, queueing, the single-run constraint, and adaptive batching. For the
model itself (classes, input/output shape, postprocessing, per-model accuracy/latency) see
[MODEL.md](MODEL.md).

## Overview: one image's journey

Content script detects an image -> sends it to the background over the MessageChannel transport ->
the background runs inference and sends predictions back -> the content script styles the element.

Background stages (per image):

1. **Cache check** - `InferenceOrchestrationService.scheduleInferenceTask` looks up cached
   predictions by `src` (IndexedDB). Hit -> return immediately (at the reader's strictness, see
   below), no inference.
2. **Run** - miss -> the task is handed to `InferenceRunner` with a priority (active tab first),
   which resolves with its raw prediction.
3. **Decode** - `prepareImage` turns the transferable `ImageBitmap` / blob / URL into a bitmap.
4. **Preprocess** - `preprocessImage` letterboxes to the model size and fills an NCHW float32
   tensor.
5. **Run** - `runSession` executes one `session.run` (GPU or WASM); the readback to CPU happens
   here.
6. **Postprocess** - per-pixel argmax/softmax -> per-class masks -> bbox -> RLE (details in
   MODEL.md).
7. **Cache + emit** - store the raw record in IndexedDB, send the thresholded prediction to the
   content script.
8. **Style** - the content script applies blur / mask overlays.

Steps 3-6 live in `utils/inference/runtimes/onnx/prediction.ts` (`processInferenceBatch`); steps 1-2
and 7 in `entrypoints/background/services/`.

### Strictness is applied on read

Every task (image, video frame, GIF frame) runs at the score floor (`MIN_SCORE_THRESHOLD`) and
semantic models add their score grid, so the result (`IRawImagePrediction`) does not depend on any
host's strictness. The `imagePredictions` row (`IStoredImagePrediction`) is that raw record: floor
detections for instance models, the score grid (and no detections) for semantic ones,
`topUnsafeScore`, and a `formatVersion` (`IMAGE_PREDICTION_FORMAT_VERSION`); a row in another format
reads as a miss and is dropped by `deleteExpired()`.

`imagePredictionAt` (`utils/imagePredictionAt.ts`) turns a raw record into the `IImagePrediction` a
content script consumes at a given strictness: it re-thresholds with `predictionsAt`, recomputes the
mask transform and builds the result field by field, so the score grid and a cache row's bookkeeping
never reach content. The two types are siblings over `IImageInferenceRecord`, and `IImagePrediction`
declares `scoreGrid?: never`, so passing a raw or stored record where a content-ready one is
expected fails to compile.

In the background, `ImagePredictionService` is the one module that holds raw and stored image
records, and each of its methods answers at the reader host's strictness (from
`HostSettingsService`): `recordInferredPrediction` caches a fresh image result,
`cachedPredictionFor` / `cachedPredictionsFor` read the cache, and `thresholdedPredictionFor`
thresholds a result that is never cached. Every image and GIF frame prediction leaving for a content
script goes through it: the image `'ok'` emit after inference, the cache-hit emit,
`BackgroundRpc.getCachedPredictions` / `getCachedImagePrediction`, and the GIF frame `'ok'` emit
(`thresholdedPredictionFor`, since GIF frames are never cached). It also owns the Incognito Tab
rule: such a reader gets nothing from the cache and leaves nothing in it, but is still answered at
its strictness. Video frames are the exception: they reach content raw (floor detections and score
grid) and the video session thresholds them itself.

Pages that read the table straight from IndexedDB (Cache Browser, Performance Statistics) use
`imagePredictionsAtOwnerStrictness` to show each row at its owning host's strictness. A strictness
change therefore no longer clears the host's image cache.

## Runtime: ONNX Runtime Web in a service worker

The extension uses ONNX Runtime Web with the WebGPU backend (WASM fallback). Service workers impose
two restrictions that break standard ORT-web usage:

1. **No dynamic `import()`** - disallowed in `ServiceWorkerGlobalScope`. ORT internally uses
   `import()` to load its WASM loader module.
2. **No SharedArrayBuffer** - service workers aren't cross-origin isolated (no COOP/COEP), so SAB is
   unavailable; the standard ORT WASM loader needs it for multi-threading.

Workarounds:

- **Service-worker polyfills** - `utils/inference/serviceWorkerPolyfills.ts` is imported **before**
  any ORT import; it patches `window` and `XMLHttpRequest`.
- **WebGPU bundle** - we import `ort.webgpu.bundle.min.mjs`, which inlines the WASM glue and avoids
  the dynamic `import()` of the JS module.
- **Asyncify WASM preload** - we manually preload the asyncify WASM variant (async/await instead of
  SAB):

  ```typescript
  const WASM_PATH = '/ort/ort-wasm-simd-threaded.asyncify.wasm';
  ort.env.wasm.wasmBinary = await fetch(WASM_PATH).then(r => r.arrayBuffer());
  ```

- **Single-threaded config**:

  ```typescript
  ort.env.wasm.numThreads = 1; // no Web Workers in service workers
  ort.env.wasm.proxy = false; // direct execution, no worker proxy
  ```

### Backend selection

WebGPU is preferred whenever the browser exposes `navigator.gpu`, with WASM as the fallback. Decided
at runtime, so one build covers all platforms:

- **Chrome / Chromium**: WebGPU first, WASM fallback.
- **Firefox desktop (141+)**: WebGPU first (with the queue-poke workaround below), WASM fallback.
- **Firefox Android / browsers without WebGPU**: WASM (no `navigator.gpu`).
- **WebGPU session-creation failure** (blocklisted GPU, driver issues): automatic WASM fallback.

### WASM files

Copied from `node_modules/onnxruntime-web/dist/` to `ort/` in the build output via the
`build:publicAssets` hook in `modules/inference-runtime.ts`:

```
ort/
├── ort-wasm-simd-threaded.asyncify.mjs   # Asyncify JS glue
├── ort-wasm-simd-threaded.asyncify.wasm  # Asyncify WASM binary (preloaded at runtime)
├── ort-wasm-simd-threaded.mjs            # Standard JS glue
└── ort-wasm-simd-threaded.wasm           # Standard WASM binary
```

## The single-run constraint and the run mutex

onnxruntime-web cannot overlap `session.run` calls - the asyncify bundle has a single suspension
stack, and the JSEP bundle hangs (verified under `pnpm bench --concurrency=3`). The GPU is also one
device. So **exactly one `session.run` is ever in flight**, enforced by an async mutex
(`withRunLock`) in `runSession` (`utils/inference/runtimes/onnx/modelLoader.ts`).

Everything below is built around this: queue concurrency and batching overlap the _surrounding_ CPU
work and group images into one run - they never start two runs at once.

## Queue and concurrency

`InferenceRunner` (`entrypoints/background/services/inferenceRunner.ts`) takes a task and resolves
with its raw prediction. Inside, a p-queue holds pending tasks, dequeued by **priority** (active tab
first), and every admitted task goes through the batch collector. Concurrency equals the active
model's **batch cap** (1 for static models and on WASM): enough admitted tasks to fill one batch,
and no more, so low-priority tasks cannot form a second batch ahead of an active-tab task still in
the queue. The runner reads the cap again each time it admits a task, so a model switch needs no
notice. `AutoModelService` asks it whether tasks are unfinished and defers a switch until they are
all done.

## Adaptive batching

Groups images into a single `session.run` to raise throughput on the GPU.

### How the batch size is decided

It is **not** tuned to the machine's spec:

```
batchSize = min(cap, images waiting in the queue when the GPU finishes its current run)
```

- **cap** is a fixed per-model ceiling (`computeBatchCap` in
  `utils/inference/shared/modelRegistry.ts`), applied only to dynamic-batch exports on WebGPU:

  | Model input | cap |
  | ----------- | --- |
  | 320         | 8   |
  | 448         | 4   |
  | 640         | 4   |

- the rest is driven by **backlog**, via the GPU-busy window below. The cap is the maximum; the
  actual batch is usually smaller.

### The GPU-busy window

Since only one run is in flight, images that arrive while a run is executing **accumulate**. When
the run finishes, the collector (`entrypoints/background/services/batchCollector.ts`) flushes up to
`cap` of the waiting images as the next batch. Batches therefore form naturally from whatever piled
up during the previous run.

```
t0   img A arrives, queue idle             -> flush [A]          (batch 1)
t1   run [A] starts on the GPU
t1.. imgs B,C,D,E,F arrive during run [A]  -> they wait
t2   run [A] done; 5 waiting               -> flush [B,C,D,E]    (batch 4 = cap)
t3   run [B..E] done; F still waiting       -> flush [F]          (batch 1)
```

- **Bursty page** (many images at once) -> batches fill toward the cap.
- **Trickle** (one image occasionally) -> mostly batch 1, with no added delay beyond one event-loop
  tick.

### It adapts to load, not to PC power

Counterintuitively, a **faster** GPU finishes each run sooner, so fewer images pile up between runs
-> **smaller** batches; a **slower** GPU lets more accumulate -> **larger** batches (still capped).
So batch size reacts to queue pressure, not to hardware strength. On one test machine the average
was ~4: at 448/640 that is the cap (queue stays saturated), and at 320 the cap is 8 but the average
is still ~4 because the 320 model drains the queue faster than it fills.

### No GPU (WASM) and static models -> no batching

`getBatchCap()` returns **1** (batching off) when:

- the backend is **WASM** - single-threaded CPU runs a batch of N as ~N sequential runs, so there is
  no throughput gain, only added latency; WASM keeps the per-image low-latency path.
- the model is a **static** export (`args.dynamic: false`) - its input batch dim is fixed at 1.

### Tradeoff and priority

A batch returns only once **all** its images finish, so an image waits on its slowest sibling -
batching trades per-image latency for throughput (good for bulk/background filtering). Priority is
preserved: the collector flushes the highest-priority waiting images first, so the active tab is
batched ahead of background tabs.

### Per-image accounting

`processInferenceBatch` amortizes the batch's wall time across its images
(`inferenceTime = batchTime / batchSize`) so the popup's throughput (`1000 / mean(inferenceTime)`)
reflects batching instead of undercounting by the batch size.

### Planned: ArgMax-head export

The `float32[N,4,H,W]` logits readback is 35-40% of per-image cost (1.64MB@320 → 52MB@640 b8).
Re-exporting the model with an ArgMax head (`uint8[N,H,W]` output; 16x smaller readback, 64x if
emitted at /4 resolution where postprocess already subsamples) would also delete the JS
argmax/softmax loop. Same export path as the dynamic-batch models, so it composes with batching. Not
yet exported or measured — the bench harness is ready for it (`pnpm bench --batch --variant`,
output-tensor reporting confirms the readback shrank and the run stayed on the WebGPU EP).

## Firefox 100ms readback poll + queue poke

Firefox polls WebGPU from a ~100ms timer rather than when work completes, so the `mapAsync` readback
ending every `session.run` stalls ~100ms regardless of model size. Workaround
(`utils/inference/runtimes/onnx/webgpuQueuePoker.ts`, Firefox+WebGPU only): submit empty command
buffers while a run is pending, which drains the readback in a few ms.

Open upstream at [Bugzilla 1870699](https://bugzilla.mozilla.org/show_bug.cgi?id=1870699). Once a
Firefox release fixes it (plain `webgpu` matches `webgpu-poke-t` under `pnpm bench`), delete the
poker and its branch in `runSession()`. Cold start still incurs a ~6.7s shader-compilation penalty
on Firefox (no pipeline cache).

## Known warnings

- **"powerPreference ignored"** - Chrome bug on Windows ([crbug.com/369219127]) - cosmetic, no
  functional impact.

## Standalone harness (`session.run` only)

`pnpm bench` (see `scripts/benchmark/README.md`) measures **pure** `session.run` latency in a
Playwright page - no decode/preprocess/postprocess/cache. Use it to reason about the GPU step in
isolation; use the popup stats (below) for end-to-end. Key findings: concurrent `session.run` hangs
(hence the run mutex); on Firefox only queue poking helps the 100ms wall; on Chromium graph capture
/ JSPI save only ~2-3ms over a ~12ms baseline. See [MODEL.md](MODEL.md) for the per-size tables.

## Observability

- **Popup -> Performance Statistics** (`entrypoints/popup/components/PerformanceStats.tsx`), over
  cached predictions:
  - **Detections** - total detections on total images, at each row's host strictness.
  - **Inference** - median per-image `inferenceTime` (per-image share of the batch).
  - **Throughput** - `1000 / mean(inferenceTime)` (an inference-speed metric, not wall-clock).
  - **E2E** - median `e2eTime` (request -> result, includes queue wait).
  - **Batch** - average `batchSize`.
- **Traces** (`utils/telemetry`, see [LOGGING.md](LOGGING.md)): the `inference.run` span carries
  per-image timing attributes (`hb.timing.*`), `hb.batch_size`, `hb.backend`, `hb.model_id`.

## File map

| Concern                           | File                                                               |
| --------------------------------- | ------------------------------------------------------------------ |
| Orchestration, cache, emit        | `entrypoints/background/services/inferenceOrchestrationService.ts` |
| Queue (priority, concurrency)     | `entrypoints/background/services/inferenceRunner.ts`               |
| Batch collector                   | `entrypoints/background/services/batchCollector.ts`                |
| Model load, run mutex, backend    | `utils/inference/runtimes/onnx/modelLoader.ts`                     |
| Decode / preprocess / run / slice | `utils/inference/runtimes/onnx/prediction.ts`                      |
| Batch caps                        | `utils/inference/shared/modelRegistry.ts` (`computeBatchCap`)      |
| Firefox readback workaround       | `utils/inference/runtimes/onnx/webgpuQueuePoker.ts`                |
| Public API (incl. `getBatchCap`)  | `utils/inference/index.ts`                                         |
