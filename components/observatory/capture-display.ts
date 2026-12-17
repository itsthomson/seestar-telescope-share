import type { Capture } from "../../lib/observatory/types.ts";

export function captureFrameDescription(capture: Pick<Capture, "frames" | "observedFrames">) {
  if (capture.frames > 0) return { label: `${capture.frames} frames`, detail: "Verified frame count for this saved image." };
  if (capture.observedFrames && capture.observedFrames > 0) return {
    label: `${capture.observedFrames} frames observed`,
    detail: "Frames reported during this telescope session. The saved JPEG does not report its exact frame count.",
  };
  return { label: "Frames not reported", detail: "The telescope did not supply a verified frame count for this saved image." };
}

type CaptureVersion = Pick<Capture, "id" | "imageSource" | "capturedAt">;

export function captureImageVersion(capture: CaptureVersion) {
  return `${capture.imageSource ?? "archive"}-${capture.capturedAt}`;
}

export function enhancedCaptureUrl(capture: CaptureVersion, download = false) {
  return `/api/observatory/enhanced?id=${encodeURIComponent(capture.id)}&v=${encodeURIComponent(captureImageVersion(capture))}${download ? "&download=1" : ""}`;
}
