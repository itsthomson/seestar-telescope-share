// Explicit host-administrator hardware acceptance, never enabled by tests or CI.
// All observing actions use the existing authenticated HTTP API. No native RPC,
// credential provisioning, takeover or automatic movement retry exists here.
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { SqliteDatabase } from "../db/sqlite.ts";
import { portalConfig } from "../lib/auth/config.ts";
import { decryptPortalCredentials } from "../lib/auth/credentials.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TARGETS = new Set(["m31", "m42", "m45", "m33", "ngc7000", "m81"]);
const DURATION_MS = 300_000;
const MAX_JSON = 262_144;
const MAX_JPEG = 20 * 1024 * 1024;
const MAX_PREVIEW_JPEG = 16 * 1024 * 1024;
const MAX_PREVIEW_ATTEMPTS = 20;
// The gateway may spend 60 seconds confirming a control command. Allow its
// reply/bookkeeping to finish, without extending the explicit activation.
const CONTROL_TIMEOUT_MS = 65_000;
const SHA256 = /^[0-9a-f]{64}$/;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
/** @typedef {{event: string, outcome: string, jpegBytes?: number, sha256?: string, handbackConfirmed?: boolean, previewVerified?: boolean, previewImages?: number, operationId?: string, preflight?: {idle: boolean, roofStatus: string, roofFresh: boolean, connectionStatus: string, connectionPhase: string, targetVisible: boolean, targetObservableTonight: boolean, nightlyEnabled: boolean}}} AcceptanceSummary */
/** @typedef {{environment?: Record<string, string | undefined>, now?: () => number, sleep?: (ms: number) => Promise<void>, http?: typeof acceptanceHttp, output?: (value: AcceptanceSummary) => void}} AcceptanceOptions */
class AcceptanceFailure extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = code => { throw new AcceptanceFailure(code); };

export function acceptanceConfig(environment, now) {
  const id = environment.HARDWARE_ACCEPTANCE_OPERATION_ID;
  if (!id) return null;
  const preflightFlag = environment.HARDWARE_ACCEPTANCE_PREFLIGHT_ONLY;
  if (preflightFlag !== undefined && preflightFlag !== "true" && preflightFlag !== "false") fail("configuration_invalid");
  const previewFlag = environment.HARDWARE_ACCEPTANCE_REQUIRE_PREVIEWS;
  if (previewFlag !== undefined && previewFlag !== "true" && previewFlag !== "false") fail("configuration_invalid");
  if (!UUID.test(id) || !TARGETS.has(environment.HARDWARE_ACCEPTANCE_TARGET_ID)) fail("configuration_invalid");
  const relative = environment.HARDWARE_ACCEPTANCE_WINDOW_SECONDS !== undefined;
  let notBefore = null, expiresAt = null;
  if (!Number.isSafeInteger(now)) fail("configuration_invalid");
  if (relative) {
    if (environment.HARDWARE_ACCEPTANCE_WINDOW_SECONDS !== "900" ||
        environment.HARDWARE_ACCEPTANCE_NOT_BEFORE !== undefined || environment.HARDWARE_ACCEPTANCE_EXPIRES_AT !== undefined ||
        !Number.isSafeInteger(now + 900_000)) fail("configuration_invalid");
  } else {
    notBefore = Date.parse(environment.HARDWARE_ACCEPTANCE_NOT_BEFORE || "");
    expiresAt = Date.parse(environment.HARDWARE_ACCEPTANCE_EXPIRES_AT || "");
    if (!Number.isSafeInteger(notBefore) || !Number.isSafeInteger(expiresAt) ||
        expiresAt - notBefore < DURATION_MS + 90_000 || expiresAt - notBefore > 15 * 60_000 ||
        now < notBefore || now >= expiresAt || now + DURATION_MS + 60_000 > expiresAt) fail("activation_expired");
  }
  if (environment.NODE_ENV !== "production" || environment.OBSERVATORY_MODE !== "live" || environment.LIVE_CONTROL_ENABLED !== "true") fail("live_acceptance_disabled");
  if (!environment.DB_PATH || !isAbsolute(environment.DB_PATH) || !portalConfig(environment)) fail("configuration_invalid");
  let origin;
  try {
    const url = new URL(environment.APP_ORIGIN);
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) fail("configuration_invalid");
    origin = url.origin;
  } catch { fail("configuration_invalid"); }
  const port = Number(environment.PORT || "3000");
  if (!Number.isInteger(port) || port < 1 || port > 65535 || String(port) !== (environment.PORT || "3000")) fail("configuration_invalid");
  return { id, targetId: environment.HARDWARE_ACCEPTANCE_TARGET_ID, durationSeconds: 300, requirePreviews: previewFlag === "true", preflightOnly: preflightFlag === "true",
    activationMode: relative ? "relative" : "absolute", windowSeconds: relative ? 900 : null, notBefore, expiresAt,
    origin, port, filename: environment.DB_PATH };
}

function actionId(operation, action) {
  const bytes = createHash("sha256").update(`seestar-hardware-acceptance:v1:${operation}:${action}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString("hex");
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

// Fixed loopback destination. node:http never consults ambient proxy variables;
// redirects are returned, never followed with an owner password or cookie.
export function acceptanceHttp({ port, path, headers, body, limit, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const encoded = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const request = httpRequest({ hostname: "127.0.0.1", port, path, method: encoded ? "POST" : "GET", agent: false,
      headers: { ...headers, ...(encoded ? { "content-length": String(encoded.length) } : {}) },
      signal: AbortSignal.timeout(timeoutMs) }, response => {
      let length = 0; const chunks = [];
      response.on("data", chunk => {
        length += chunk.length;
        if (length > limit) { response.destroy(); reject(new AcceptanceFailure("response_too_large")); return; }
        chunks.push(chunk);
      });
      response.on("error", () => reject(new AcceptanceFailure("request_unavailable")));
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, bytes: Buffer.concat(chunks) }));
    });
    request.on("error", () => reject(new AcceptanceFailure("request_unavailable")));
    request.end(encoded);
  });
}

function jsonReply(response) {
  try {
    const value = JSON.parse(response.bytes.toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) fail("response_invalid");
    return value;
  } catch { fail("response_invalid"); }
}
function freshState(state, ownerId, now) {
  if (state.mode !== "live" || state.user?.id !== ownerId || state.user?.role !== "owner") fail("owner_unconfirmed");
  const stamp = Date.parse(state.serverTime);
  if (!Number.isFinite(stamp) || stamp > now + 5000 || now - stamp > 30_000) fail("state_stale");
  return state;
}
function roofReady(state, now) {
  const stamp = Date.parse(state.roof?.updatedAt);
  if (state.roof?.status !== "open" || !Number.isFinite(stamp) || stamp > now + 5000 || now - stamp > 60_000) fail("safety_not_ready");
}
function ready(state, now) {
  roofReady(state, now);
  if (!state.liveControlEnabled || state.connection?.status !== "connected") fail("safety_not_ready");
}

// Check JPEG framing and bounded SOF/SOS geometry without decoding pixels or
// retaining an image in the operation journal. The SHA binds the actual bytes.
function previewJpeg(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 5 || bytes.length > MAX_PREVIEW_JPEG ||
      !bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255])) || !bytes.subarray(-2).equals(Buffer.from([255, 217]))) return false;
  let offset = 2, components = 0;
  for (let markers = 0; markers < 256 && offset < bytes.length - 2; markers++) {
    if (bytes[offset++] !== 255) return false;
    while (bytes[offset] === 255) offset++;
    const marker = bytes[offset++];
    if (marker === undefined || marker === 0 || marker === 216 || marker === 217 || offset + 2 > bytes.length) return false;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length - 2) return false;
    if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(marker)) {
      if (components || length < 8) return false;
      const height = bytes.readUInt16BE(offset + 3), width = bytes.readUInt16BE(offset + 5);
      components = bytes[offset + 7];
      if (bytes[offset + 2] !== 8 || !height || !width || height > 8192 || width > 8192 ||
          ![1, 3].includes(components) || length !== 8 + 3 * components) return false;
    }
    if (marker === 218) {
      const scanComponents = bytes[offset + 2];
      return components > 0 && scanComponents > 0 && scanComponents <= components &&
        length === 6 + 2 * scanComponents && offset + length < bytes.length - 2;
    }
    offset += length;
  }
  return false;
}

function previewEvidence(run, now, origin) {
  if (!run || run.state !== "stacking" || run.previewAvailable !== true || run.previewFresh !== true ||
      typeof run.previewRevision !== "string" || !SHA256.test(run.previewRevision) ||
      typeof run.previewObservedAt !== "string" || !Number.isSafeInteger(run.previewFrameStart) ||
      !Number.isSafeInteger(run.previewFrames) || run.previewFrameStart < 1 || run.previewFrames < run.previewFrameStart ||
      run.previewFrames >= 1_000_000 || !Number.isSafeInteger(run.frames) || run.frames < run.previewFrames ||
      run.frames > 100_000_000 || typeof run.previewUrl !== "string" || run.previewUrl.length > 1024) return null;
  const observed = Date.parse(run.previewObservedAt), started = Date.parse(run.startedAt), end = Date.parse(run.endsAt);
  if (!Number.isFinite(observed) || !Number.isFinite(started) || !Number.isFinite(end) || observed < started ||
      observed >= end || observed > now + 5000 || now - observed > 90_000) return null;
  try {
    const url = new URL(run.previewUrl, origin);
    if (url.origin !== origin || url.username || url.password || url.pathname !== "/api/observatory/preview" || url.hash ||
        [...url.searchParams.keys()].sort().join(",") !== "revision,runId" ||
        url.searchParams.get("runId") !== run.id || url.searchParams.get("revision") !== run.previewRevision) return null;
  } catch { return null; }
  return { revision: run.previewRevision, observedAt: run.previewObservedAt, observed,
    frameStart: run.previewFrameStart, frameEnd: run.previewFrames, nativeFrames: run.frames };
}

/** @param {AcceptanceOptions} [options] @returns {Promise<AcceptanceSummary>} */
export async function runHardwareAcceptance(options = {}) {
  const { environment = process.env, now = Date.now, sleep = delay,
    http = acceptanceHttp, output = value => console.log(JSON.stringify(value)) } = options;
  let db, cookie = "", config, ownerId, record = {}, claimed = false;
  /** @type {AcceptanceSummary} */
  let summary = { event: "hardware_acceptance", outcome: "configuration_invalid" };
  const save = (phase, values = {}) => {
    record = { ...record, ...values, phase };
    db.raw.prepare("UPDATE _seestar_hardware_acceptance SET record=? WHERE operation_id=?").run(JSON.stringify(record), config.id);
  };
  const request = async (path, body, limit = MAX_JSON, timeoutMs = 10_000) => {
    const remaining = config.expiresAt - now();
    if (remaining <= 0) fail("activation_expired");
    return http({ port: config.port, path, body, limit, timeoutMs: Math.max(1, Math.min(timeoutMs, remaining)),
      headers: { host: new URL(config.origin).host, origin: config.origin, "sec-fetch-site": "same-origin",
        ...(body === undefined ? {} : { "content-type": "application/json" }), ...(cookie ? { cookie } : {}) } });
  };
  const state = async () => {
    const response = await request("/api/observatory");
    if (response.status !== 200) fail("state_unavailable");
    return freshState(jsonReply(response), ownerId, now());
  };
  const action = (name, fields = {}) => request("/api/observatory/action", {
    action: name, idempotencyKey: actionId(config.id, name), ...fields,
  }, MAX_JSON, CONTROL_TIMEOUT_MS);
  const ownLease = current => current.lease?.holderId === ownerId && current.lease?.generation === record.generation;
  const terminalRun = () => {
    if (!record.runId) return false;
    const run = db.raw.prepare("SELECT requested_by_id,target_id,generation,mode,state FROM runs WHERE id=?").get(record.runId);
    return !!run && run.requested_by_id === ownerId && run.target_id === config.targetId && run.generation === record.generation &&
      run.mode === "live" && ["completed", "stopped"].includes(run.state);
  };
  const release = async expectedRunId => {
    const before = await state();
    if (!ownLease(before) || (before.run && before.run.id !== expectedRunId)) return false;
    if (expectedRunId === null ? before.run !== null : !terminalRun()) return false;
    if (expectedRunId === null && db.raw.prepare("SELECT 1 FROM runs WHERE generation=? LIMIT 1").get(record.generation)) return false;
    save("release_submitted", { releaseSubmitted: true });
    const response = await action("release", { generation: record.generation, expectedRunId });
    if (response.status !== 200) return false;
    let released = freshState(jsonReply(response).state, ownerId, now());
    for (;;) {
      // The action route wraps state; subsequent reads return it directly.
      if (!ownLease(released)) return true;
      if (now() + 2000 >= config.expiresAt) return false;
      await sleep(2000);
      released = await state();
    }
  };
  const previewAttempts = new Set();
  const previewSamples = [];
  const collectPreview = async current => {
    if (!config.requirePreviews || previewSamples.length >= 2 || previewAttempts.size >= MAX_PREVIEW_ATTEMPTS) return current;
    try { ready(current, now()); } catch { return current; }
    const evidence = previewEvidence(current.run, now(), config.origin);
    if (!evidence || previewAttempts.has(evidence.revision)) return current;
    const previous = previewSamples.at(-1);
    if (previous && (evidence.observed <= previous.observed || evidence.frameStart < previous.frameEnd ||
        evidence.frameEnd <= previous.frameEnd || evidence.nativeFrames <= previous.nativeFrames)) return current;
    previewAttempts.add(evidence.revision);
    save("observing", { previewAttempts: previewAttempts.size });
    let image;
    try {
      image = await request(`/api/observatory/preview?runId=${encodeURIComponent(record.runId)}&revision=${evidence.revision}`, undefined, MAX_PREVIEW_JPEG);
    } catch { return current; } // Read failure never retries control or ends its finite plan.
    if (image.status !== 200 || !/^image\/jpeg(?:;|$)/i.test(String(image.headers["content-type"] || "")) ||
        !previewJpeg(image.bytes) || createHash("sha256").update(image.bytes).digest("hex") !== evidence.revision ||
        image.headers["x-seestar-run-id"] !== record.runId || image.headers["x-seestar-preview-sha256"] !== evidence.revision ||
        image.headers["x-seestar-preview-observed-at"] !== evidence.observedAt ||
        image.headers["x-seestar-preview-frame-start"] !== String(evidence.frameStart) ||
        image.headers["x-seestar-preview-frame-end"] !== String(evidence.frameEnd) ||
        image.headers["x-seestar-preview-fresh"] !== "true") return current;
    let after;
    try { after = await state(); } catch { return current; }
    if (!ownLease(after) || after.run && (after.run.id !== record.runId || after.run.mode !== "live" ||
        after.run.targetId !== config.targetId || after.run.generation !== record.generation)) fail("control_changed");
    try { ready(after, now()); } catch { return after; }
    const checked = previewEvidence(after.run, now(), config.origin);
    if (!checked || checked.revision !== evidence.revision || checked.observedAt !== evidence.observedAt ||
        checked.frameStart !== evidence.frameStart || checked.frameEnd !== evidence.frameEnd ||
        checked.nativeFrames < evidence.nativeFrames) return after;
    previewSamples.push({ ...evidence, nativeFrames: checked.nativeFrames, jpegBytes: image.bytes.length });
    save("observing", { previewSamples });
    return after;
  };
  try {
    config = acceptanceConfig(environment, now());
    if (!config) return { event: "hardware_acceptance", outcome: "disabled" };
    db = new SqliteDatabase(config.filename, { existingOnly: true });
    // This connection's pre-control claim must reach durable storage before
    // the independently finite telescope plan can be submitted.
    db.raw.exec("PRAGMA synchronous=FULL");
    const portal = db.raw.prepare("SELECT p.* FROM portal_auth p JOIN observatory o ON o.id='primary' AND o.owner_id=p.owner_id JOIN auth_accounts a ON a.id=p.owner_id AND a.password_hash='portal:owner' AND a.email='owner@portal.invalid' WHERE p.id='primary'").get();
    if (!portal || !Number.isSafeInteger(portal.migration_closed_at) || portal.migration_closed_at > now()) fail("owner_unconfirmed");
    ownerId = portal.owner_id;
    // Private administrative journal, separate from application control rows.
    db.raw.exec("CREATE TABLE IF NOT EXISTS _seestar_hardware_acceptance (operation_id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,owner_id TEXT NOT NULL,created_at INTEGER NOT NULL,record TEXT NOT NULL)");
    // Relative activation binds the requested window, never a freshly computed
    // deadline. Reusing an operation UUID cannot acquire another runtime window.
    const activation = config.activationMode === "relative" ? { mode: "relative", windowSeconds: config.windowSeconds } :
      { mode: "absolute", notBefore: config.notBefore, expiresAt: config.expiresAt };
    const fingerprint = createHash("sha256").update(JSON.stringify({ ownerId, targetId: config.targetId,
      durationSeconds: config.durationSeconds, activation, ...(config.requirePreviews ? { requirePreviews: true } : {}),
      ...(config.preflightOnly ? { preflightOnly: true } : {}) })).digest("hex");
    db.raw.exec("BEGIN IMMEDIATE");
    try {
      const old = db.raw.prepare("SELECT fingerprint FROM _seestar_hardware_acceptance WHERE operation_id=?").get(config.id);
      if (old) {
        db.raw.exec("COMMIT");
        summary.outcome = old.fingerprint === fingerprint ? "already_claimed" : "operation_conflict";
        return summary;
      }
      const claimedAt = now();
      if (config.activationMode === "relative") {
        config.notBefore = claimedAt; config.expiresAt = claimedAt + 900_000;
      }
      if (!Number.isSafeInteger(config.expiresAt) || claimedAt < config.notBefore ||
          claimedAt + DURATION_MS + 60_000 > config.expiresAt) fail("activation_expired");
      record = { phase: "claimed", notBefore: config.notBefore, expiresAt: config.expiresAt,
        ...(config.requirePreviews ? { requirePreviews: true, previewSamples: [], previewAttempts: 0 } : {}) };
      db.raw.prepare("INSERT INTO _seestar_hardware_acceptance VALUES(?,?,?,?,?)").run(config.id, fingerprint, ownerId, claimedAt, JSON.stringify(record));
      db.raw.exec("COMMIT"); claimed = true;
    } catch (error) { try { db.raw.exec("ROLLBACK"); } catch {} throw error; }
    const password = decryptPortalCredentials(portalConfig(environment), portal).ownerPassword;
    // Wait only for this existing server to become healthy within the explicit
    // activation window. No auth or control request is retried.
    while (true) {
      try { if ((await request("/api/health")).status === 200) break; } catch {}
      if (now() + DURATION_MS + 60_000 >= config.expiresAt) fail("server_unavailable");
      await sleep(500);
    }
    const signedIn = await request("/api/auth/owner/login", { password });
    if (signedIn.status !== 200) fail("owner_unconfirmed");
    const setCookies = signedIn.headers["set-cookie"];
    for (const value of Array.isArray(setCookies) ? setCookies : [setCookies]) {
      const match = typeof value === "string" && /^(__Host-seestar_session=[A-Za-z0-9_-]{43})(?:;|$)/.exec(value);
      if (match) cookie = match[1];
    }
    if (!cookie) fail("owner_unconfirmed");
    let current = await state();
    if (config.preflightOnly) {
      const stamp = Date.parse(current.roof?.updatedAt), target = current.targets?.find(item => item.id === config.targetId);
      summary = { event: "hardware_acceptance", outcome: "preflight", operationId: config.id, preflight: {
        idle: !current.lease && !current.run && Array.isArray(current.queue) && current.queue.length === 0,
        roofStatus: ["open", "closed", "unknown"].includes(current.roof?.status) ? current.roof.status : "unknown",
        roofFresh: Number.isFinite(stamp) && stamp <= now() + 5000 && now() - stamp <= 60_000,
        connectionStatus: ["connected", "disconnected", "unconfigured", "unknown"].includes(current.connection?.status) ? current.connection.status : "unknown",
        connectionPhase: ["released", "connecting", "releasing", "failed", "unconfigured"].includes(current.connection?.phase) ? current.connection.phase : "none",
        targetVisible: target?.visible === true, targetObservableTonight: target?.observableTonight === true,
        nightlyEnabled: environment.NIGHTLY_OBSERVING_ENABLED === "true",
      } };
      save("finished", summary);
      return summary;
    }
    for (;;) {
      // A reconnect may temporarily leave readiness false after deployment.
      // Only passive state reads may wait; occupied or unknown work never does.
      if (current.lease || current.run || !Array.isArray(current.queue) || current.queue.length) fail("observatory_occupied");
      try {
        roofReady(current, now());
        if (current.connection?.status === "disconnected" && current.connection?.phase === "released") break;
        ready(current, now()); break;
      }
      catch (error) {
        if (!(error instanceof AcceptanceFailure) || error.code !== "safety_not_ready") throw error;
        if (now() + DURATION_MS + 60_000 + 2000 > config.expiresAt) fail("safety_not_ready");
        await sleep(2000);
        current = await state();
      }
    }
    if (now() + DURATION_MS + 60_000 > config.expiresAt) fail("activation_expired");
    save("acquire_submitted");
    let acquired;
    try { acquired = await action("acquire"); } catch { fail("acquire_unknown"); }
    if (acquired.status !== 200) fail(acquired.status >= 400 && acquired.status < 500 ? "acquire_rejected" : "acquire_unknown");
    try { current = freshState(jsonReply(acquired).state, ownerId, now()); } catch { fail("acquire_unknown"); }
    if (current.lease?.holderId !== ownerId || !Number.isSafeInteger(current.lease.generation) || current.lease.generation < 1 || current.run) fail("acquire_unknown");
    save("acquired", { generation: current.lease.generation });
    try {
      const connectedBy = Math.min(now() + 90_000, config.expiresAt - DURATION_MS - 60_000);
      for (;;) {
        current = await state();
        if (!ownLease(current) || current.run || !Array.isArray(current.queue) || current.queue.length) fail("control_changed");
        try { ready(current, now()); break; }
        catch (error) {
          if (!(error instanceof AcceptanceFailure) || error.code !== "safety_not_ready" || now() + 2000 > connectedBy) throw error;
          await sleep(2000);
        }
      }
      if (now() + DURATION_MS + 60_000 > config.expiresAt) fail("activation_expired");
    } catch (error) {
      await release(null).catch(() => false);
      throw error;
    }
    // A start response contains current state, not a command-bound run receipt.
    // No other owner session may have admitted even a completed run under this
    // freshly acquired generation. Do not clean up a generation another session
    // has used; its normal API history is retained for the post-start proof.
    if (db.raw.prepare("SELECT 1 FROM runs WHERE generation=? LIMIT 1").get(record.generation)) fail("control_changed");
    save("start_submitted", { startSubmittedAt: now() });
    let started;
    try { started = await action("start", { generation: record.generation, targetId: config.targetId, durationMinutes: 5 }); }
    catch { fail("start_unknown"); }
    if (started.status !== 200) {
      let code;
      try { code = jsonReply(started).code; } catch { fail("start_unknown"); }
      const definite = ["roof_unsafe", "outside_observing_window", "target_below_horizon", "target_near_sun", "live_control_locked",
        "session_too_short", "command_rejected", "stale_lease", "control_changed", "device_busy", "lease_required", "origin_rejected"].includes(code);
      if (definite) { await release(null).catch(() => false); fail("start_rejected"); }
      fail("start_unknown");
    }
    try { current = freshState(jsonReply(started).state, ownerId, now()); } catch { fail("start_unknown"); }
    const run = current.run;
    if (!ownLease(current) || !run || !UUID.test(run.id) || run.mode !== "live" || run.targetId !== config.targetId || run.generation !== record.generation) fail("start_unknown");
    // One SQLite snapshot across the entire generation must show exactly one
    // admitted run. Two retained rows prove another session's run could have
    // replaced ours in the HTTP response, even with identical owner and target.
    const admitted = db.raw.prepare("SELECT id,requested_by_id,generation,mode,target_id FROM runs WHERE generation=? LIMIT 2").all(record.generation);
    const owned = admitted[0];
    if (admitted.length !== 1 || owned.id !== run.id || owned.requested_by_id !== ownerId ||
        owned.generation !== record.generation || owned.mode !== "live" || owned.target_id !== config.targetId) fail("start_unknown");
    save("observing", { runId: run.id });
    const runEnd = Date.parse(run.endsAt);
    const runStart = Date.parse(run.startedAt);
    if (!Number.isFinite(runEnd) || !Number.isFinite(runStart) || runStart < record.startSubmittedAt ||
        runStart > now() + 5000 || runEnd <= runStart || runEnd - runStart > DURATION_MS || runEnd > config.expiresAt) fail("run_unknown");
    const captureDeadline = Math.min(runEnd + 60_000, config.expiresAt - 30_000);
    while (now() < captureDeadline) {
      if (!ownLease(current) || (current.run && (current.run.id !== record.runId || current.run.mode !== "live" ||
          current.run.targetId !== config.targetId || current.run.generation !== record.generation))) fail("control_changed");
      // Acknowledgement precedes the monitor's first owned native event. An
      // initially unknown run may reconcile through passive reads only; it
      // never permits another start or cleanup while its outcome is unknown.
      const unknown = current.run?.state === "unknown";
      const capture = Array.isArray(current.captures) && current.captures.find(item => item.id === record.runId && item.mode === "live" && item.imageSource === "native_archive");
      if (!unknown && capture && terminalRun()) {
        save("export_requested");
        const image = await request(`/api/observatory/export?id=${encodeURIComponent(record.runId)}`, undefined, MAX_JPEG);
        if (image.status !== 200 || !/^image\/jpeg(?:;|$)/i.test(String(image.headers["content-type"] || "")) ||
            image.bytes.length < 5 || image.bytes.length > MAX_JPEG || !image.bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255])) ||
            !image.bytes.subarray(-2).equals(Buffer.from([255, 217]))) fail("image_unverified");
        const sha256 = createHash("sha256").update(image.bytes).digest("hex");
        const handbackConfirmed = await release(record.runId).catch(() => false);
        summary = { event: "hardware_acceptance", outcome: config.requirePreviews ?
          !handbackConfirmed ? "handback_unconfirmed" : previewSamples.length >= 2 ? "preview_verified" : "preview_unverified" : "jpeg_verified",
          jpegBytes: image.bytes.length, sha256, handbackConfirmed,
          ...(config.requirePreviews ? { previewVerified: previewSamples.length >= 2, previewImages: previewSamples.length } : {}) };
        save("finished", summary);
        return summary;
      }
      current = await collectPreview(current);
      await sleep(2000);
      try { current = await state(); } catch { /* Read-only polling may resume, never a control request. */ }
    }
    if (!current.run && terminalRun()) {
      const handbackConfirmed = await release(record.runId).catch(() => false);
      summary = { event: "hardware_acceptance", outcome: "image_unavailable", handbackConfirmed };
    } else summary = { event: "hardware_acceptance", outcome: "run_unknown" };
    save("finished", summary);
    return summary;
  } catch (error) {
    const unknown = record.phase === "start_submitted" ? "start_unknown" : record.phase === "acquire_submitted" ? "acquire_unknown" :
      record.phase === "observing" ? "run_unknown" : "acceptance_unavailable";
    summary = { event: "hardware_acceptance", outcome: error instanceof AcceptanceFailure ? error.code : unknown };
    if (claimed && record.phase === "export_requested" && terminalRun() && !record.releaseSubmitted) {
      summary.handbackConfirmed = await release(record.runId).catch(() => false);
    }
    if (claimed) { try { save("finished", summary); } catch {} }
    return summary;
  } finally {
    // This is a new dedicated owner session, never an existing browser cookie.
    if (cookie && config && now() < config.expiresAt) { try { await request("/api/auth/logout", {}); } catch {} }
    db?.close();
    if (environment.HARDWARE_ACCEPTANCE_OPERATION_ID) output(summary);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 2) {
    console.log(JSON.stringify({ event: "hardware_acceptance", outcome: "configuration_invalid" }));
    process.exitCode = 1;
  } else {
    const result = await runHardwareAcceptance();
    if (!["disabled", "already_claimed", "preflight", "jpeg_verified", "preview_verified"].includes(result.outcome)) process.exitCode = 1;
  }
}
