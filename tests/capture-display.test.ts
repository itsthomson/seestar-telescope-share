import test from "node:test";
import assert from "node:assert/strict";
import { captureFrameDescription, enhancedCaptureUrl } from "../components/observatory/capture-display.ts";

test("gallery distinguishes exact saved-image frames from observed session progress", () => {
  assert.equal(captureFrameDescription({ frames: 5, observedFrames: 9 }).label, "5 frames");
  assert.equal(captureFrameDescription({ frames: 0, observedFrames: 9 }).label, "9 frames observed");
  assert.match(captureFrameDescription({ frames: 0, observedFrames: 9 }).detail, /does not report its exact frame count/);
  assert.equal(captureFrameDescription({ frames: 0 }).label, "Frames not reported");
});

test("enhanced URLs change when a saved preview is replaced by its native archive", () => {
  const capture = { id: "capture", capturedAt: "2026-11-30T14:37:00.000Z", imageSource: "verified_preview" as const };
  const archive = { ...capture, imageSource: "native_archive" as const };
  assert.notEqual(enhancedCaptureUrl(capture), enhancedCaptureUrl(archive));
  assert.equal(enhancedCaptureUrl(archive, true), `${enhancedCaptureUrl(archive)}&download=1`);
  assert.match(enhancedCaptureUrl({ ...archive, id: "capture&download=1" }), /id=capture%26download%3D1&v=/);
});
