import type { ObservatoryState } from "../../lib/observatory/types.ts";

export const PREVIEW_INTERVAL_MS = 5_000;
export const PREVIEW_RETRY_MS = 15_000;
export const MAX_PREVIEW_BYTES = 16 * 1024 * 1024;
export const MAX_PREVIEW_AGE_MS = 95_000;
export const PREVIEW_FUTURE_TOLERANCE_MS = 5_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
export type PreviewRequest = { runId: string; url: string; revision: string; observedAt: string; frameStart: number; frameEnd: number };
export type PreviewImage = PreviewRequest & { blob: Blob };
export type DisplayedPreview = Omit<PreviewImage,"blob"> & { src: string };
export type PreviewState = { runId: string; image: DisplayedPreview | null; loading: boolean; unavailable: boolean };
const validFrame = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 1 && Number(value) <= 999_999;
const sameSnapshot = (image: DisplayedPreview | null, request: PreviewRequest) => image?.runId === request.runId && image.revision === request.revision && image.observedAt === request.observedAt && image.frameStart === request.frameStart && image.frameEnd === request.frameEnd;
function previewTimeFresh(observedAt: string, now: number) {
  const observed = Date.parse(observedAt);
  return Number.isFinite(now) && Number.isFinite(observed) && now-observed <= MAX_PREVIEW_AGE_MS && observed-now <= PREVIEW_FUTURE_TOLERANCE_MS;
}

/** Status can authorize a cached-image read, never start or resume observing. */
export function previewRequestFor(state: Pick<ObservatoryState,"mode"|"connection"|"run"> | null, stale: boolean, now = Date.now()): PreviewRequest | null {
  const run = state?.run;
  if (!state || state.mode !== "live" || stale || state.connection.status !== "connected" || !run || run.mode !== "live" ||
      !["stacking","observing"].includes(run.state) || run.previewEnabled === false || run.previewAvailable !== true || run.previewFresh !== true ||
      !UUID.test(run.id) || !SHA256.test(run.previewRevision || "") || typeof run.previewObservedAt !== "string" ||
      !previewTimeFresh(run.previewObservedAt,now) || Date.parse(run.previewObservedAt) < Date.parse(run.startedAt) ||
      !validFrame(run.previewFrameStart) || !validFrame(run.previewFrames) || run.previewFrameStart > run.previewFrames) return null;
  // Do not let a status payload turn this reader into an arbitrary URL fetch.
  if (!/^\/(?!\/)/.test(run.previewUrl) || run.previewUrl.includes("\\")) return null;
  let url: URL;
  try { url = new URL(run.previewUrl,"https://observatory.invalid"); } catch { return null; }
  if (url.origin !== "https://observatory.invalid" || url.pathname !== "/api/observatory/preview" ||
      url.hash || [...url.searchParams.keys()].some(key=>key!=="runId"&&key!=="revision") ||
      url.searchParams.getAll("runId").length !== 1 || url.searchParams.getAll("revision").length !== 1 ||
      url.searchParams.get("runId") !== run.id || url.searchParams.get("revision") !== run.previewRevision) return null;
  return {runId:run.id,url:run.previewUrl,revision:run.previewRevision!,observedAt:run.previewObservedAt,frameStart:run.previewFrameStart,frameEnd:run.previewFrames};
}

/** The response manifest and digest bind metadata to the JPEG actually received. */
export async function readLivePreview(request: PreviewRequest, signal: AbortSignal, fetcher: typeof fetch = fetch): Promise<PreviewImage | null> {
  try {
    const response = await fetcher(request.url,{credentials:"same-origin",cache:"no-store",redirect:"error",signal});
    const h = response.headers;
    if (!response.ok || h.get("content-type")?.split(";")[0].trim() !== "image/jpeg" ||
        h.get("x-seestar-run-id") !== request.runId || h.get("x-seestar-preview-sha256") !== request.revision ||
        h.get("x-seestar-preview-observed-at") !== request.observedAt || h.get("x-seestar-preview-frame-start") !== String(request.frameStart) ||
        h.get("x-seestar-preview-frame-end") !== String(request.frameEnd) || h.get("x-seestar-preview-fresh") !== "true") {
      await response.body?.cancel(); return null;
    }
    const declared = h.get("content-length");
    if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_PREVIEW_BYTES)) { await response.body?.cancel(); return null; }
    const reader = response.body?.getReader(); if (!reader) return null;
    const chunks: Uint8Array[] = []; let length = 0;
    try {
      for (;;) { const {done,value} = await reader.read(); if (done) break; length += value.length; if (length > MAX_PREVIEW_BYTES) { await reader.cancel(); return null; } chunks.push(value); }
    } finally { reader.releaseLock(); }
    if (signal.aborted || length < 5 || declared !== null && Number(declared) !== length) return null;
    const bytes = new Uint8Array(length); let offset = 0; for (const chunk of chunks) { bytes.set(chunk,offset); offset += chunk.length; }
    if (bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255 || bytes.at(-2) !== 255 || bytes.at(-1) !== 217) return null;
    const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))].map(value=>value.toString(16).padStart(2,"0")).join("");
    if (signal.aborted || digest !== request.revision) return null;
    return {...request,blob:new Blob([bytes],{type:"image/jpeg"})};
  } catch { return null; }
}

type StreamOptions = {
  publish: (state: PreviewState) => void;
  prepare: (blob: Blob, signal: AbortSignal) => Promise<string>;
  release: (src: string) => void;
  load?: typeof readLivePreview; now?: () => number;
};

/** One in-flight cached read; a failed next frame never replaces the last good one. */
export class LivePreviewStream {
  private state: PreviewState = {runId:"",image:null,loading:false,unavailable:false};
  private request: PreviewRequest | null = null;
  private inFlight: AbortController | null = null;
  private nextAttempt = 0;
  private epoch = 0;
  private closed = false;
  private options: StreamOptions;
  constructor(options: StreamOptions) { this.options = options; }
  private publish() { this.options.publish({...this.state}); }
  update(runId: string, request: PreviewRequest | null) {
    if (this.closed) return;
    if (this.state.runId !== runId) {
      this.epoch++; this.inFlight?.abort(); this.inFlight = null;
      if (this.state.image) this.options.release(this.state.image.src);
      this.state = {runId,image:null,loading:false,unavailable:false}; this.nextAttempt = 0;
      this.publish();
    }
    this.request = request?.runId === runId ? request : null;
    if (!this.request && this.inFlight) { this.epoch++; this.inFlight.abort(); this.inFlight = null; this.state.loading = false; this.publish(); }
  }
  async tick() {
    const now = this.options.now || Date.now, request = this.request;
    if (request && !previewTimeFresh(request.observedAt,now())) { this.update(this.state.runId,null); return; }
    if (this.closed || !request || this.inFlight || now() < this.nextAttempt || sameSnapshot(this.state.image,request)) return;
    const controller = new AbortController(), epoch = this.epoch;
    const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(20_000)]);
    this.inFlight = controller; this.nextAttempt = now() + PREVIEW_INTERVAL_MS; this.state.loading = true; this.publish();
    let prepared = "";
    const current = () => !this.closed && epoch === this.epoch && !controller.signal.aborted && this.request !== null && this.state.runId === request.runId && previewTimeFresh(request.observedAt,now());
    try {
      const image = await (this.options.load || readLivePreview)(request,signal);
      if (!current()) return;
      if (!image) throw new Error("unavailable");
      if (this.state.image && Date.parse(image.observedAt) < Date.parse(this.state.image.observedAt)) return;
      prepared = await this.options.prepare(image.blob,signal);
      if (!current()) return;
      const previous = this.state.image;
      this.state.image = {...request,src:prepared}; prepared = "";
      this.state.unavailable = false;
      if (previous) this.options.release(previous.src);
    } catch {
      if (current()) { this.state.unavailable = true; this.nextAttempt = now() + PREVIEW_RETRY_MS; }
    } finally {
      if (prepared) this.options.release(prepared);
      if (this.inFlight === controller) { this.inFlight = null; this.state.loading = false; if (!this.closed) this.publish(); }
    }
  }
  close() {
    this.closed = true; this.epoch++; this.inFlight?.abort(); this.inFlight = null;
    if (this.state.image) this.options.release(this.state.image.src);
  }
}
