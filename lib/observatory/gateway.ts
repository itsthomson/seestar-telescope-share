/** Server-only transport for the private telescope gateway. Never import into client code. */
import { normalizeRoofReason } from "./roof.ts";
import { createHash } from "node:crypto";
import type { CaptureImageSource, RoofReason } from "./types.ts";
export type GatewayRuntime = { GATEWAY_URL?: string; GATEWAY_TOKEN?: string };
export type GatewayRun = {
  id: string; state: "slewing" | "focusing" | "stacking" | "observing" | "completed" | "stopped" | "unknown";
  startedAt: string; finishedAt: string | null; frames: number; exposureSeconds: number;
  previewAvailable: boolean; captureAvailable: boolean; imageObservedAt: string | null;
  imageSource?: CaptureImageSource; imageFrames?: number;
  previewEnabled?: boolean; previewFresh?: boolean; previewObservedAt?: string; previewFrames?: number;
  previewFrameStart?: number; previewRevision?: string;
};
export type PreviewEvidence = { runId:string;revision:string;observedAt:string;frameStart:number;frameEnd:number;fresh:boolean };
export type GatewayStatus = {
  connected: boolean; observedAt: string; liveControlEnabled: boolean; ready: boolean;
  nativeCheckedAt?: string | null;
  reason?: string; roof?: { state: string; observedAt: string | null; reason?: RoofReason; checkedAt?: string | null; sensorUpdatedAt?: string | null };
  bridge?: { state: string }; run: GatewayRun | null; recentRuns: GatewayRun[];
};
export type GatewayCommand = {
  accepted: boolean; status: string; execution?: string; run?: GatewayRun | null;
  error?: { code?: string };
};
export class GatewayError extends Error {
  readonly kind: "configuration" | "network" | "protocol" | "http";
  readonly httpStatus?: number;
  readonly code?: "image_empty";
  constructor(kind: "configuration" | "network" | "protocol" | "http", httpStatus?: number, code?: "image_empty") {
    super(`gateway_${kind}`); this.name = "GatewayError"; this.kind = kind; this.httpStatus = httpStatus; this.code = code;
  }
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const STATES = new Set(["slewing", "focusing", "stacking", "observing", "completed", "stopped", "unknown"]);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function connectionTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 40 || !ISO_TIMESTAMP.test(value)) return null;
  const [year, month, day, hour, minute, second] = value.slice(0,19).split(/\D/).map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month-1] || hour > 23 || minute > 59 || second > 59) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

export function gatewayOrigin(config: GatewayRuntime): URL | null {
  if (!config.GATEWAY_URL || !config.GATEWAY_TOKEN || config.GATEWAY_TOKEN.length < 32 || /[\r\n]/.test(config.GATEWAY_TOKEN)) return null;
  try {
    const url = new URL(config.GATEWAY_URL);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
    const host = url.hostname.toLowerCase();
    const privateHost = ["localhost", "127.0.0.1", "[::1]"].includes(host) || (host.endsWith(".railway.internal") && host.length > ".railway.internal".length);
    return url.protocol === "https:" || (url.protocol === "http:" && privateHost) ? url : null;
  } catch { return null; }
}

async function boundedBody(response: Response, maximum: number): Promise<Uint8Array<ArrayBuffer>> {
  const declared = response.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maximum)) { await response.body?.cancel(); throw new GatewayError("protocol"); }
  const reader = response.body?.getReader();
  if (!reader) throw new GatewayError("protocol");
  const chunks: Uint8Array[] = []; let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      length += value.byteLength;
      if (length > maximum) { await reader.cancel(); throw new GatewayError("protocol"); }
      chunks.push(value);
    }
  } catch (error) { if (error instanceof GatewayError) throw error; throw new GatewayError("network"); }
  finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

async function request(config: GatewayRuntime, path: string, init: RequestInit = {}, fetcher: typeof fetch = fetch) {
  const origin = gatewayOrigin(config); if (!origin) throw new GatewayError("configuration");
  // Paths are selected in server code; no arbitrary browser-provided URL is accepted.
  const url = new URL(path, origin); if (url.origin !== origin.origin) throw new GatewayError("configuration");
  const timeout = path === "/commands" ? 60_000 : 45_000;
  try { return await fetcher(url, { ...init, redirect: "error", cache: "no-store", headers: { "content-type": "application/json", authorization: `Bearer ${config.GATEWAY_TOKEN}` }, signal: AbortSignal.timeout(timeout) }); }
  catch { throw new GatewayError("network"); }
}

async function json(config: GatewayRuntime, path: string, init?: RequestInit, fetcher?: typeof fetch) {
  const response = await request(config, path, init, fetcher);
  let value: unknown;
  try { value = JSON.parse(new TextDecoder().decode(await boundedBody(response, 1024 * 1024))); }
  catch (error) { if (error instanceof GatewayError) throw error; throw new GatewayError("protocol"); }
  if (!record(value)) throw new GatewayError("protocol");
  return { response, value };
}

export function gatewayRun(value: unknown): GatewayRun | null {
  if (!record(value) || typeof value.id !== "string" || !UUID.test(value.id) || typeof value.state !== "string" || !STATES.has(value.state) || typeof value.startedAt !== "string" || !Number.isFinite(Date.parse(value.startedAt))) return null;
  const imageSource = value.imageSource === "verified_preview" || value.imageSource === "native_archive" ? value.imageSource : undefined;
  const imageFrames = Number.isSafeInteger(value.imageFrames) && Number(value.imageFrames) >= 0 && Number(value.imageFrames) <= 100_000_000 ? Number(value.imageFrames) : undefined;
  const finishedAt = typeof value.finishedAt === "string" && Number.isFinite(Date.parse(value.finishedAt)) ? value.finishedAt : null;
  const previewAt=typeof value.previewObservedAt === "string" ? Date.parse(value.previewObservedAt) : NaN;
  const previewValid=typeof value.previewRevision === "string" && /^[a-f0-9]{64}$/.test(value.previewRevision)
    && typeof value.previewObservedAt === "string" && ISO_TIMESTAMP.test(value.previewObservedAt) && Number.isFinite(previewAt) && previewAt>=Date.parse(value.startedAt) && previewAt<=Date.now()+5000
    && Number.isSafeInteger(value.previewFrameStart) && Number.isSafeInteger(value.previewFrames)
    && Number(value.previewFrameStart)>0 && Number(value.previewFrameStart)<=Number(value.previewFrames) && Number(value.previewFrames)<1_000_000;
  return { id: value.id, state: value.state as GatewayRun["state"], startedAt: value.startedAt, finishedAt,
    frames: Number.isSafeInteger(value.frames) && Number(value.frames) >= 0 && Number(value.frames) <= 100_000_000 ? Number(value.frames) : 0,
    exposureSeconds: typeof value.exposureSeconds === "number" && Number.isFinite(value.exposureSeconds) && value.exposureSeconds >= 0 && value.exposureSeconds <= 3600 ? value.exposureSeconds : 0,
    previewAvailable: value.previewAvailable === true, captureAvailable: value.captureAvailable === true,
    ...(typeof value.previewEnabled==="boolean"?{previewEnabled:value.previewEnabled}:{}),
    imageObservedAt: typeof value.imageObservedAt === "string" && Number.isFinite(Date.parse(value.imageObservedAt)) ? value.imageObservedAt : null,
    ...(previewValid ? {previewFresh:value.previewFresh===true&&Date.now()-previewAt<=95_000,previewObservedAt:new Date(previewAt).toISOString(),previewFrames:Number(value.previewFrames),previewFrameStart:Number(value.previewFrameStart),previewRevision:value.previewRevision as string} : {}),
    ...(imageSource ? { imageSource, ...(imageFrames !== undefined ? { imageFrames } : {}) } : {}) };
}

/** Frame count for the saved image, with legacy progress fallback only for old records. */
export function captureFrames(run: GatewayRun): number {
  return run.imageSource ? run.imageFrames ?? 0 : run.frames;
}

const CONNECTION_FAILURES: Record<string, string> = {
  telescope_connecting: "Connecting to the telescope. Waiting for its device connection to finish…",
  telescope_disconnected: "The telescope is offline or its private connection has dropped.",
  starfront_network_required: "Starfront network configuration is required.",
  device_authentication_unconfirmed: "The telescope connected but has not confirmed its device identity.",
  site_unconfirmed: "The telescope has not confirmed its observatory location.",
  site_mismatch: "The telescope location does not match Starfront Observatory.",
  device_clock_unconfirmed: "The telescope has not confirmed its Starfront clock and time zone.",
  device_clock_mismatch: "The telescope clock differs from the current observatory time.",
  upstream_unavailable: "The telescope adapter is not responding.",
  telescope_timeout: "The telescope is not answering connection checks.",
  upstream_invalid_response: "The telescope adapter returned an unreadable response.",
  upstream_device_error: "The telescope did not return a usable response to the connection check.",
  device_not_checked: "Waiting for the first telescope connection check.",
  telemetry_stale: "Telescope telemetry is stale. Commands are paused.",
};

export function connectionFailureDetail(reason?: string): string {
  return reason && Object.hasOwn(CONNECTION_FAILURES, reason) ? CONNECTION_FAILURES[reason] : "The telescope connection could not be confirmed.";
}

export function connectedObservingDetail(status: Pick<GatewayStatus, "run" | "ready" | "liveControlEnabled">, webLiveEnabled: boolean): string {
  if (status.run?.state === "unknown") return "Telescope connected. The current observation requires stop confirmation before another can start.";
  if (!status.ready || !status.liveControlEnabled || !webLiveEnabled) return "Telescope connected; live observing is not enabled by the gateway.";
  return "Telescope connected.";
}

export async function readGatewayStatus(config: GatewayRuntime, fetcher?: typeof fetch): Promise<GatewayStatus> {
  const { response, value } = await json(config, "/status", undefined, fetcher);
  if (!response.ok) throw new GatewayError("http", response.status);
  const observedAt = connectionTimestamp(value.observedAt);
  if (typeof value.connected !== "boolean" || !observedAt) throw new GatewayError("protocol");
  // A fresh status sample can borrow native health during a bounded media read.
  // It must never advance the time of the last successful native connection check.
  const hasNativeCheck = Object.hasOwn(value,"nativeCheckedAt");
  const nativeCheckedAt = hasNativeCheck ? connectionTimestamp(value.nativeCheckedAt) : undefined;
  const checked = Date.parse(hasNativeCheck ? nativeCheckedAt || "" : observedAt), now = Date.now();
  const nativeFresh = Number.isFinite(checked) && checked <= now + 5_000 && now - checked <= 60_000;
  const proofInvalidatesConnection = !nativeFresh && (value.connected || value.ready === true);
  const recentRuns = Array.isArray(value.recentRuns) ? value.recentRuns.slice(0, 60).map(gatewayRun).filter((run): run is GatewayRun => run !== null) : [];
  const run = gatewayRun(value.run); if (run && !recentRuns.some(old => old.id === run.id)) recentRuns.unshift(run);
  const networkRequired = value.reason === "starfront_network_required";
  return { connected: !networkRequired && nativeFresh && value.connected, observedAt, ready: !networkRequired && nativeFresh && value.ready === true, liveControlEnabled: !networkRequired && nativeFresh && value.liveControlEnabled === true,
    ...(hasNativeCheck ? {nativeCheckedAt:nativeCheckedAt ?? null} : {}),
    ...(!networkRequired && proofInvalidatesConnection ? {reason:"telemetry_stale"} : typeof value.reason === "string" && /^[a-z_]{1,80}$/.test(value.reason) ? { reason: value.reason } : {}),
    ...(record(value.roof) && typeof value.roof.state === "string" ? { roof: { state: value.roof.state, observedAt: typeof value.roof.observedAt === "string" ? value.roof.observedAt : null, checkedAt: typeof value.roof.checkedAt === "string" ? value.roof.checkedAt : null, ...(typeof value.roof.sensorUpdatedAt === "string" ? {sensorUpdatedAt:value.roof.sensorUpdatedAt} : {}), ...(normalizeRoofReason(value.roof.reason) ? {reason:normalizeRoofReason(value.roof.reason)} : {}) } } : {}),
    ...(record(value.bridge) && typeof value.bridge.state === "string" && /^[a-z_]{1,30}$/.test(value.bridge.state) ? { bridge: { state: value.bridge.state } } : {}), run, recentRuns };
}

export async function sendGatewayCommand(config: GatewayRuntime, command: object, fetcher?: typeof fetch): Promise<GatewayCommand> {
  const { response, value } = await json(config, "/commands", { method: "POST", body: JSON.stringify(command) }, fetcher);
  // A valid rejection is a known non-execution, even when delivered as HTTP409/503.
  if (value.accepted === false && value.status === "rejected") return { accepted: false, status: "rejected", error: record(value.error) && typeof value.error.code === "string" ? { code: value.error.code } : undefined };
  if (!response.ok) throw new GatewayError("http", response.status);
  if (typeof value.status !== "string" || typeof value.accepted !== "boolean") throw new GatewayError("protocol");
  return { accepted: value.accepted, status: value.status, execution: typeof value.execution === "string" ? value.execution : undefined, run: gatewayRun(value.run) };
}

export async function connectGateway(config: GatewayRuntime, fetcher?: typeof fetch): Promise<void> {
  const {response,value} = await json(config, "/session", { method: "POST", body: JSON.stringify({ type: "connect" }) }, fetcher);
  if (!response.ok) throw new GatewayError("http", response.status);
  if(value.ok!==true||!record(value.bridge)||!["starting","running"].includes(String(value.bridge.state)))throw new GatewayError("protocol");
}

export async function readGatewayImage(config: GatewayRuntime, kind: "preview" | "capture", runId: string, fetcher?: typeof fetch,revision?:string) {
  if (!UUID.test(runId)) throw new GatewayError("configuration");
  if(revision!==undefined&&(kind!=="preview"||!/^[a-f0-9]{64}$/.test(revision)))throw new GatewayError("configuration");
  return readImage(config,`/${kind}?runId=${encodeURIComponent(runId)}${revision?`&revision=${revision}`:""}`,kind,fetcher,{runId,revision});
}

export async function readGatewayLatestImage(config: GatewayRuntime, fetcher?: typeof fetch) {
  return readImage(config,"/latest-image","latest",fetcher);
}

export function previewEvidence(headers:Headers,expected?:{runId:string;revision?:string}):PreviewEvidence|undefined {
  const names=["x-seestar-preview-sha256","x-seestar-preview-observed-at","x-seestar-preview-frame-start","x-seestar-preview-frame-end","x-seestar-preview-fresh"];
  if(!names.some(name=>headers.has(name))&&!expected?.revision)return undefined;
  const runId=headers.get("x-seestar-run-id")||"",revision=headers.get(names[0])||"",observed=headers.get(names[1])||"";
  const first=headers.get(names[2])||"",last=headers.get(names[3])||"",fresh=headers.get(names[4]);
  const stamp=Date.parse(observed);
  if(!UUID.test(runId)||!/^[a-f0-9]{64}$/.test(revision)||observed.length>40||!ISO_TIMESTAMP.test(observed)||!Number.isFinite(stamp)||stamp<0||stamp>Date.now()+5000||fresh==="true"&&Date.now()-stamp>95_000
    ||!/^\d{1,6}$/.test(first)||!/^\d{1,6}$/.test(last)||Number(first)<1||Number(first)>Number(last)
    ||!["true","false"].includes(fresh||"")||expected&&(runId!==expected.runId||expected.revision!==undefined&&revision!==expected.revision))throw new GatewayError("protocol");
  return {runId,revision,observedAt:new Date(stamp).toISOString(),frameStart:Number(first),frameEnd:Number(last),fresh:fresh==="true"};
}

async function readImage(config: GatewayRuntime, path: string, kind: "preview" | "capture" | "latest", fetcher?: typeof fetch,expectedPreview?:{runId:string;revision?:string}) {
  const response = await request(config,path,undefined,fetcher);
  if (kind === "latest" && response.status === 404) {
    let empty = false;
    try {
      const value: unknown = JSON.parse(new TextDecoder().decode(await boundedBody(response, 4096)));
      empty = record(value) && record(value.error) && value.error.code === "image_unavailable";
    } catch { /* Only the gateway's recognized empty-gallery response is an empty image. */ }
    throw new GatewayError("http", 404, empty ? "image_empty" : undefined);
  }
  if (!response.ok) { await response.body?.cancel(); throw new GatewayError("http", response.status); }
  const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (!["image/jpeg", "image/png", "image/webp", "application/fits", "image/fits"].includes(type || "")) { await response.body?.cancel(); throw new GatewayError("protocol"); }
  let preview:PreviewEvidence|undefined;
  try { preview=kind==="preview"?previewEvidence(response.headers,expectedPreview):undefined; }
  catch(error){await response.body?.cancel();throw error;}
  const bytes = await boundedBody(response,(kind === "preview" ? 16 : kind === "latest" ? 20 : 64) * 1024 * 1024);
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const png = bytes.slice(0, 8).every((n, i) => n === [137,80,78,71,13,10,26,10][i]) && bytes.length >= 8;
  const webp = new TextDecoder().decode(bytes.slice(0,4)) === "RIFF" && new TextDecoder().decode(bytes.slice(8,12)) === "WEBP";
  const fits = new TextDecoder().decode(bytes.slice(0,9)) === "SIMPLE  =";
  if ((type === "image/jpeg" && !jpeg) || (type === "image/png" && !png) || (type === "image/webp" && !webp) || ((type === "application/fits" || type === "image/fits") && !fits) || (kind !== "capture" && fits) || (kind === "latest" && !jpeg)) throw new GatewayError("protocol");
  if(preview&&(type!=="image/jpeg"||!jpeg||bytes[bytes.length-2]!==0xff||bytes[bytes.length-1]!==0xd9||createHash("sha256").update(bytes).digest("hex")!==preview.revision))throw new GatewayError("protocol");
  const name = response.headers.get("x-seestar-image-name");
  const imageName = name && /^[\x20-\x7e]{1,160}$/.test(name) && !/[\\/]/.test(name) ? name : undefined;
  const modified = response.headers.get("last-modified");
  const at = modified ? Date.parse(modified) : NaN;
  const lastModified = Number.isFinite(at) && at <= Date.now()+5_000 ? new Date(at).toUTCString() : undefined;
  return { bytes, contentType: type!, extension: jpeg ? "jpg" : png ? "png" : webp ? "webp" : "fits", imageName,lastModified,...(preview?{preview}:{}) };
}
