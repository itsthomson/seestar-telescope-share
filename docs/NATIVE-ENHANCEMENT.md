# Seestar native enhancement investigation

Automatic native enhancement is disabled. The portal uses a separate, original-preserving display processor.

## Two distinct processing paths

The current Seestar app's **AI Enhance** processes downloaded images locally on the phone/tablet. The official guide permits offline use after telescope disconnection and requires the app to remain open during processing. The public protocol analysis explicitly distinguishes this from the older device-side **AI Denoise** worker. Calling the native worker therefore must not be advertised as invoking the current app's complete AI Enhance pipeline.

No official headless AI Enhance SDK, CLI or callable app integration was identified in the reviewed sources. Automating the app UI would require a persistent compatible device and a separate upload/download workflow; it is not an established server integration.

## Native command that does exist

The reverse-engineered firmware reference documents `start_ai_process` for a named or current image. Its protocol basis is static firmware analysis; the configured-device diagnostic below adds limited runtime evidence.

```json
{
  "method": "start_ai_process",
  "params": {
    "name": "<exact verified owned archive image>",
    "brightness": 0,
    "contrast": 0,
    "saturation": 0,
    "crop": [-1, 0, 0, 0, 0, 0, 0, 0],
    "dbe": []
  }
}
```

This is a protocol shape, **not general authorization or a production-approved preset**. Never omit the image name or select an implicit current image in a portal integration. One diagnostic used these values; their adjustment semantics and image quality remain unqualified.

- Starting processing stops any prior AI worker and eventually writes processed output. It is a device mutation, not a read or JPEG format conversion.
- A successful start returns an estimated duration, not a completed image.
- `AIProcess` reports working/complete/fail/cancel states, but does not provide a verified request ID, run ID or unique input/output correlation.
- The documented `ori_path.jpg` and `dst_path.jpg` strings are firmware formatter literals. Their binding into actual completion events is still partly inferred. Neither name establishes a run-specific output URL.
- HTTP `/ai_process` can serve temporary files and accept uploads. The analysis does not prove that unique uploaded names produce uniquely named processed outputs or that `/ai_process/dst_path.jpg` is this worker's correct download URL.
- `check_ai_process` checks mosaic black gaps; it is not a progress/completion query and can return `gap_ok: true` when the image could not be loaded.
- Native batch restacking is a separate, more invasive operation with global persisted input settings. It is outside this proposed denoising-only integration.

The existing gateway's `fits_to_jpg` fallback is only format conversion and supplies none of the AI-worker completion or output-identity evidence above.

## Processor routing and idle checks

The firmware 9.75, 64-bit analysis establishes selection-based routing, not a hardware qualification on this telescope:

- `AIProcess` is a recognized function, but `is_func_work` searches the **local** function tree and also returns false when no named function matches. A local false cannot prove the peer processor is idle. Cached `AIProcess` idle/empty state is insufficient too: idle can be initial/restored, unknown internal codes fall back to idle, and the cache does not prove a fresh receipt.
- `start_ai_process` parses its image parameters **after** selection-based relay. An owned tele-camera FITS filename does not pin processing to the main processor.
- A fresh, positively returned `iscope_get_app_state.result.selected_cam` of `View`, on the matching documented firmware/architecture, establishes main/local handling for AI start. A fresh local `is_func_work` false then tests the relevant AI worker; it makes no claim about peer idle. Unknown, missing or auxiliary selection must abort this main-only trial. Do not change camera selection to force the route.
- One bounded `iscope_get_app_state` diagnostic can qualify that selection after idle/control admission. It is not a pure getter: printing completed plan/stack nodes can save plan state or close a cached output handle, and peer state may be omitted without an outer error. This request previously failed to answer within 40 seconds on this device ([connection test record](GATEWAY.md#verification-record)). That is a known acceptance tradeoff, not permission to retry or infer the missing state.
- A client timeout does not cancel the device-side handler. On diagnostic timeout, submit no AI start. On an unknown AI start, keep the durable claim consumed and never replay; a later idle snapshot alone does not prove a delayed worker cannot still start. Keep lease generation, connection epoch and processor selection stable through submission and output inspection.

For diagnostic freshness, compare the embedded native monotonic `Timestamp` against a fresh same-epoch native reply baseline. The adapter-generated `TimeStamp` is wall time created on every cache read and cannot establish event freshness. Raw AIProcess cache polling remains diagnostic-only without trusted receipt/worker-interval tracking.

## Required acceptance before an automatic integration

A separately recorded administrator operation on **one existing owned saved capture**, without starting an observation, must establish the actual accepted source name, completion payload, output location and reliable fresh-output detection. It must also establish observable worker boundaries and whether the device output is comparable to the mobile app's processing. A successful start acknowledgement, an elapsed estimate, a valid JPEG, visual similarity or a shared filename is insufficient.

Any later production worker needs durable payload-bound intent before submission, exclusive admission against controller changes and foreign AI work, connection/event-interval fencing across output transfer, bounded resources and retained original bytes. A timeout stays unknown and never replays the start. Reconnection, foreign worker transitions or missing source/output proof must prevent publication. This requires domain/API and gateway regression coverage plus the recorded device acceptance; an emulator cannot qualify the real output.

Until those facts are established, do not add a production native-enhancement switch, call undocumented methods speculatively, or label a gallery image as native-enhanced. The initial protocol analysis sent no native commands; the diagnostic below was a separate, explicitly authorized operation.

## Sources

- [ZWO: How to Use Seestar AI Enhance](https://www.seestar.com/blogs/seestar-guide/seestar-ai-enhance)
- [Protocol: processing architecture and AI processing](https://github.com/zmerlynn/seestar-spec/blob/v1/spec/control/solving-and-annotation.md#ai-processing)
- [Protocol: start_ai_process](https://github.com/zmerlynn/seestar-spec/blob/v1/docs/control/methods/start_ai_process.md)
- [Protocol: AIProcess event](https://github.com/zmerlynn/seestar-spec/blob/v1/docs/control/events/AIProcess.md)
- [Protocol: check_ai_process](https://github.com/zmerlynn/seestar-spec/blob/v1/docs/control/methods/check_ai_process.md)
- [Protocol: is_func_work](https://github.com/zmerlynn/seestar-spec/blob/v1/docs/control/methods/is_func_work.md)
- [Protocol: iscope_get_app_state](https://github.com/zmerlynn/seestar-spec/blob/v1/docs/control/methods/iscope_get_app_state.md)
- [Protocol: camera selection and settings](https://github.com/zmerlynn/seestar-spec/blob/v1/spec/control/device-state-and-settings.md)
- [Protocol: second-camera relay routing](https://github.com/zmerlynn/seestar-spec/blob/v1/spec/control/session-handshake/relay-routing.md)
- [Protocol: HTTP files and albums](https://github.com/zmerlynn/seestar-spec/blob/v1/spec/media/files-and-album.md#http-80)


## Portal rollout decision

Native device automation remains blocked by the source/output association contract above: fixed intermediate/output names, incomplete event delivery and cloud-internal role handling do not establish an exclusive worker or immutable job identity. The portal must not silently publish that candidate as a verified derivative.

The `sky-jpeg-v2` implementation instead binds deterministic server-side denoising directly to each retained original hash. It uses four-scale undecimated B3-spline wavelet shrinkage in luminance/chroma, retains the unthresholded coarsest plane, and applies shared RGB source protection around coherent compact signals. This reduces display grain without replacing the sky floor, generating stars or involving the telescope. Pooled noise estimates, overlapping halos and deterministic processing avoid tile-dependent strength or seams. It remains an aesthetic JPEG derivative, not calibrated FITS processing or a guarantee of faint-signal/color fidelity.

All existing and future saved captures receive that pipeline when viewed; the latest saved-image viewport and gallery both default to Enhanced and expose Original. Failures fall back to the same original. The existing authenticated image route, source/version-bound cache, disk limits and original exports remain in force. Active live previews are not filtered or relabeled. The software regression suite checks deterministic output, original preservation, constant/gradient fields, tile equivalence, synthetic stars/colors/diffuse signal, fallback and cancellation. This path is not labeled native AI or app AI Enhance.

Algorithm background: [Starlet-transform astronomical filtering and photometry](https://arxiv.org/html/1304.3573v1). Display-space JPEG noise estimates are heuristic; the known-source synthetic fixtures and retained original are the practical fidelity checks.
