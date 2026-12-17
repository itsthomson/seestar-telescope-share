import { getDatabase } from "../../db/sqlite.ts";
import type { SqlDatabase } from "../../db/sqlite.ts";
import { assertLease, assertOperator, assertOwner, assertRoof, assertTargetVisible, fingerprint, FRESH_MS, LEASE_MS, ObservatoryError, ownerStopRecovery, simulatedProgress, targetFor } from "./domain.ts";
import { stateCatalogTargets } from "./catalog.ts";
import type { AuditEntry, Capture, Connection, Lease, Member, Mode, ObservatoryAction, ObservatoryState, ObservatoryUser, ObservingRun, Roof } from "./types.ts";
import { acquireControl, changeMembership, enqueueObserver, pruneQueue, reconcileReleasedControl, recoverGuardedCommandsOnStartup, recoverStoppedControl, reserveCommand, reserveGuardedCommand, reserveReconnectCommand, reserveRun, setSimulatorRoof, stopOrRelease } from "./store.ts";
import { captureFrames, connectedObservingDetail, connectionFailureDetail, connectGateway, GatewayError, gatewayOrigin, readGatewayImage, readGatewayStatus, sendGatewayCommand } from "./gateway.ts";
import type { GatewayCommand, GatewayRun, GatewayStatus } from "./gateway.ts";
import { normalizeRoof, roofDiagnostic } from "./roof.ts";
import { noteHumanActivity } from "./nightly.ts";

type Runtime = { OBSERVATORY_MODE?: string; LIVE_CONTROL_ENABLED?: string; GATEWAY_URL?: string; GATEWAY_TOKEN?: string };
type StateRow = { id: string; owner_id: string; owner_email: string; generation: number; holder_id: string | null; holder_name: string | null; lease_expires: number | null; active_run_id: string | null; roof_status: string; roof_updated_at: number };
type RunRow = { id: string; target_id: string; requested_by_id: string; requested_by: string; state: string; mode: Mode; started_at: number; ends_at: number; finished_at: number | null; duration_minutes: number; generation: number };
type Context = { db: SqlDatabase; config: Runtime; mode: Mode; user: ObservatoryUser; now: number; row: StateRow; telemetry?: Telemetry; commandCreatedAt?: number };
const ISO = (n: number) => new Date(n).toISOString();

export function runtime(): Runtime {
  return {
    OBSERVATORY_MODE: process.env.OBSERVATORY_MODE,
    LIVE_CONTROL_ENABLED: process.env.LIVE_CONTROL_ENABLED,
    GATEWAY_URL: process.env.GATEWAY_URL,
    GATEWAY_TOKEN: process.env.GATEWAY_TOKEN,
  };
}
async function stateRow(db: SqlDatabase) { const row = await db.prepare("SELECT * FROM observatory WHERE id = 'primary'").first<StateRow>(); if (!row) throw new ObservatoryError("owner_unconfigured", "The observatory owner has not been configured.", 503); return row; }
export async function context(): Promise<Context> {
  const { getChatGPTUser } = await import("../../app/chatgpt-auth");
  const signedIn = await getChatGPTUser();
  if (!signedIn) throw new ObservatoryError("unauthenticated", "Sign in to visit this observatory.", 401);
  const config = runtime(); const db = getDatabase();
  await recoverGuardedCommandsOnStartup(db);
  const now = Date.now();
  if (signedIn.isOwner === true) await db.prepare("INSERT INTO observatory (id,owner_id,owner_email,generation,roof_status,roof_updated_at) VALUES ('primary',?,?,0,'open',?) ON CONFLICT(id) DO NOTHING").bind(signedIn.userId, signedIn.email.toLowerCase(), now).run();
  const row = await stateRow(db);
  const member = await db.prepare("SELECT role FROM members WHERE email = ?").bind(signedIn.email.trim().toLowerCase()).first<{ role: string }>();
  if (member) await db.prepare("UPDATE members SET user_id=?,name=? WHERE email=?").bind(signedIn.userId,signedIn.fullName?.slice(0,80)||signedIn.email.split("@")[0],signedIn.email.trim().toLowerCase()).run();
  const role = row.owner_id === signedIn.userId ? "owner" : member?.role === "operator" ? "operator" : "viewer";
  const user: ObservatoryUser = { id: signedIn.userId, name: signedIn.fullName?.slice(0, 80) || signedIn.email.split("@")[0].slice(0, 80), email: signedIn.email, role };
  return { db, config, mode: config.OBSERVATORY_MODE === "live" ? "live" : "simulator", user, now, row };
}
function leaseFor(row: StateRow, now: number): Lease | null {
  return row.holder_id && row.lease_expires && row.lease_expires > now ? { holderId: row.holder_id, holderName: row.holder_name || "Observer", expiresAt: ISO(row.lease_expires), generation: row.generation } : null;
}
function gatewayConfigured(c: Context) { return gatewayOrigin(c.config) !== null; }
type Telemetry = { roof: Roof; connection: Connection; ready: boolean; gateway?: GatewayStatus };
async function telemetry(c: Context, force = false): Promise<Telemetry> {
  if (c.telemetry && !force) return c.telemetry;
  if (c.mode === "simulator") return { roof: { status: c.row.roof_status === "open" ? "open" : "closed", updatedAt: ISO(c.now), ageSeconds: 0, source: "Simulator" }, connection: { status: "connected", detail: "Simulator connected. No physical telescope is being controlled.", checkedAt: ISO(c.now) }, ready: true };
  const unknownRoof: Roof = normalizeRoof(undefined,c.now);
  if (!gatewayConfigured(c)) return { roof: unknownRoof, connection: { status: "unconfigured", detail: "The private telescope gateway is not configured.", checkedAt: ISO(c.now) }, ready: false };
  try {
    const raw = await readGatewayStatus(c.config);
    c.now = Date.now();
    const checked = Date.parse(raw.observedAt);
    const fresh = checked <= c.now + 5_000 && c.now - checked <= FRESH_MS;
    const nativeCheckedAt = Object.hasOwn(raw,"nativeCheckedAt") ? raw.nativeCheckedAt : raw.observedAt;
    const nativeChecked = Date.parse(nativeCheckedAt || "");
    const nativeFresh = Number.isFinite(nativeChecked) && nativeChecked <= c.now + 5_000 && c.now - nativeChecked <= FRESH_MS;
    const networkRequired = fresh && raw.reason === "starfront_network_required";
    const phases: Record<string, NonNullable<Connection["phase"]>> = { starting: "connecting", stopping: "releasing", stopped: "released", failed: "failed" };
    const phase = fresh && !networkRequired ? phases[raw.bridge?.state || ""] || (raw.reason === "telescope_connecting" ? "connecting" : undefined) : undefined;
    const connected = fresh && nativeFresh && raw.connected && !phase;
    const roof=normalizeRoof(raw.roof,c.now);
    let detail = "Telescope connected.";
    if (!fresh) detail = "Telescope telemetry is stale. Commands are paused.";
    else if (networkRequired) detail = connectionFailureDetail(raw.reason);
    else if (raw.bridge?.state === "starting") detail = "Connecting to the telescope…";
    else if (raw.bridge?.state === "stopping") detail = "Releasing the telescope connection…";
    else if (raw.bridge?.state === "stopped") detail = "Telescope connection released. Take control to reconnect.";
    else if (raw.bridge?.state === "failed") detail = "The telescope connection failed to start.";
    else if (raw.reason === "telescope_connecting") detail = connectionFailureDetail(raw.reason);
    else if (!raw.connected) detail = connectionFailureDetail(raw.reason);
    else if (roof.status !== "open") detail = `Telescope connected. ${roofDiagnostic(roof,c.now).message}`;
    else detail = connectedObservingDetail(raw,c.config.LIVE_CONTROL_ENABLED === "true");
    return c.telemetry = { roof, connection: { status: networkRequired ? "unconfigured" : connected ? "connected" : "disconnected", checkedAt: nativeCheckedAt ?? ISO(0), detail, ...(phase ? { phase } : {}), ...(networkRequired ? { reason: "starfront_network_required" as const } : {}) }, ready: !networkRequired && connected && roof.status === "open" && raw.ready && raw.liveControlEnabled && c.config.LIVE_CONTROL_ENABLED === "true", ...(fresh ? { gateway: raw } : {}) };
  } catch { return { roof: unknownRoof, connection: { status: "unknown", detail: "Gateway connection could not be confirmed. Commands are paused.", checkedAt: ISO(c.now) }, ready: false }; }
}
async function reconcileLive(c: Context, status?: GatewayStatus) {
  if (!status || c.mode !== "live") return;
  for (const run of status.recentRuns) {
    // Only records carrying our exact durable run ID can change local job state.
    // An idle device or a missing journal entry never certifies an uncertain stop.
    const terminal = run.state === "completed" || run.state === "stopped";
    const finished = run.finishedAt ? Date.parse(run.finishedAt) : NaN;
    if (terminal && (!Number.isFinite(finished) || finished > c.now + 5_000)) continue;
    await c.db.prepare("UPDATE runs SET state=?,finished_at=? WHERE id=? AND mode='live' AND state NOT IN ('completed','stopped') AND started_at<=?").bind(run.state, terminal ? Math.min(finished,c.now) : null,run.id,terminal ? finished : c.now).run();
  }
  await c.db.prepare("UPDATE observatory SET active_run_id=NULL WHERE id='primary' AND active_run_id IN (SELECT id FROM runs WHERE mode='live' AND state IN ('completed','stopped'))").run();
  await reconcileReleasedControl(c.db,{bridgeState:status.bridge?.state || "unknown",observedAt:Date.parse(status.observedAt),now:c.now});
  c.row = await stateRow(c.db);
}
async function settle(c: Context) {
  // Wall-clock completion is allowed only for simulated jobs. Physical jobs
  // require a matching confirmed gateway record, including after a restart.
  await c.db.batch([
    c.db.prepare("UPDATE runs SET state='completed',finished_at=ends_at WHERE mode='simulator' AND state IN ('slewing','focusing','stacking') AND ends_at<=?").bind(c.now),
    ...(c.mode === "live" ? [c.db.prepare("UPDATE runs SET state='stopped',finished_at=min(ends_at,?) WHERE mode='simulator' AND id=(SELECT active_run_id FROM observatory WHERE id='primary') AND state NOT IN ('completed','stopped')").bind(c.now)] : []),
    c.db.prepare("UPDATE observatory SET active_run_id=NULL WHERE id='primary' AND active_run_id IN (SELECT id FROM runs WHERE state IN ('completed','stopped'))"),
  ]);
  await pruneQueue(c.db,c.now); c.row = await stateRow(c.db);
}
function runFor(row: RunRow, now: number, observed?: GatewayRun): ObservingRun {
  const target = targetFor(row.target_id,now)!;
  const finish = row.finished_at ?? row.ends_at;
  const progress = row.mode === "simulator" ? simulatedProgress(row.started_at, finish, now, row.state) : { state: observed?.state ?? row.state, elapsedSeconds: Math.max(0, Math.floor(((row.finished_at ?? now) - row.started_at) / 1000)), remainingSeconds: row.finished_at ? 0 : Math.max(0, Math.ceil((row.ends_at - now) / 1000)), frames: observed?.frames ?? 0 };
  const verifiedPreview=observed&&observed.previewRevision&&observed.previewObservedAt&&observed.imageSource!=="native_archive"
    ? {previewObservedAt:observed.previewObservedAt,previewFrames:observed.previewFrames,previewFrameStart:observed.previewFrameStart,previewRevision:observed.previewRevision} : undefined;
  const previewUrl=row.mode === "simulator" ? target.imageUrl : observed?.previewAvailable
    ? verifiedPreview ? `/api/observatory/preview?runId=${row.id}&revision=${verifiedPreview.previewRevision}`
      : observed.captureAvailable ? `/api/observatory/preview?runId=${row.id}&frame=${encodeURIComponent(observed.imageObservedAt ?? String(observed.frames))}` : ""
    : "";
  return { id: row.id, targetId: target.id, targetName: target.name, requestedBy: row.requested_by, durationMinutes: row.duration_minutes, startedAt: ISO(row.started_at), endsAt: ISO(row.ends_at), ...progress, exposureSeconds: row.mode === "simulator" ? 10 : observed?.exposureSeconds ?? 0, mode: row.mode, previewUrl, generation: row.generation,
    ...(row.mode==="live"?{...(observed?.previewEnabled!==undefined?{previewEnabled:observed.previewEnabled}:{}),previewAvailable:Boolean(observed?.previewAvailable&&verifiedPreview),previewFresh:Boolean(observed?.previewFresh&&verifiedPreview),...verifiedPreview}:{}) } as ObservingRun;
}
export async function getState(c = undefined as Context | undefined,selectedTargetId?:string): Promise<ObservatoryState> {
  c ??= await context(); await settle(c);
  if(selectedTargetId!==undefined&&(!/^[a-z0-9]{1,40}$/.test(selectedTargetId)||!targetFor(selectedTargetId,c.now)))throw new ObservatoryError("invalid_catalog_query","Choose a valid catalog target.");
  const tel = await telemetry(c); await reconcileLive(c,tel.gateway);
  const [queued, recentRuns, auditRows, memberRows, stats] = await Promise.all([
    c.db.prepare("SELECT user_id,name,joined_at FROM queue ORDER BY joined_at,user_id LIMIT 50").all<{ user_id: string; name: string; joined_at: number }>(),
    c.db.prepare("SELECT * FROM runs WHERE mode=? ORDER BY started_at DESC LIMIT 60").bind(c.mode).all<RunRow>(),
    c.db.prepare("SELECT id,actor,action,detail,created_at FROM audit ORDER BY created_at DESC LIMIT 40").all<{ id: string; actor: string; action: string; detail: string; created_at: number }>(),
    c.user.role === "owner" ? c.db.prepare("SELECT email,name,role,invited_at FROM members ORDER BY invited_at DESC").all<{ email: string; name: string; role: Member["role"]; invited_at: number }>() : Promise.resolve({ results: [] }),
    c.db.prepare("SELECT count(*) as sessions,sum(CASE WHEN state IN ('completed','stopped') THEN 1 ELSE 0 END) as captures,coalesce(sum(CASE WHEN finished_at IS NOT NULL AND mode='simulator' THEN CAST(max(0,finished_at-started_at-18000)/10000 AS INTEGER)*10/60.0 ELSE 0 END),0) as integration_minutes FROM runs WHERE mode=?").bind(c.mode).first<{ sessions: number; captures: number; integration_minutes: number }>(),
  ]);
  const observed = new Map(tel.gateway?.recentRuns.map(run => [run.id,run]) ?? []);
  let active = recentRuns.results.find(r => r.id === c.row.active_run_id);
  if (c.row.active_run_id && !active) active = await c.db.prepare("SELECT * FROM runs WHERE id=?").bind(c.row.active_run_id).first<RunRow>() ?? undefined;
  const captures: Capture[] = recentRuns.results.filter(r => (r.state === "completed" || r.state === "stopped") && (r.mode === "simulator" || observed.get(r.id)?.captureAvailable)).map(r => {
    const image = observed.get(r.id);
    const run = runFor(r,c!.now,image);
    const capturedAt = image?.imageSource === "verified_preview" && image.imageObservedAt ? image.imageObservedAt : ISO(r.finished_at ?? r.ends_at);
    const previewUrl = run.previewUrl && image?.imageSource ? `${run.previewUrl}&source=${image.imageSource}` : run.previewUrl;
    return { id: r.id, targetId: r.target_id, targetName: run.targetName, capturedAt, durationSeconds: run.elapsedSeconds, frames: r.mode === "live" && image ? captureFrames(image) : run.frames, ...(r.mode === "live" && image && image.frames > 0 ? { observedFrames: image.frames } : {}), requestedBy: r.requested_by, mode: r.mode, previewUrl, downloadUrl: `/api/observatory/export?id=${r.id}`, ...(image?.imageSource ? { imageSource: image.imageSource } : {}) };
  });
  const integrationMinutes = c.mode === "simulator" ? Math.round(stats?.integration_minutes || 0) : Math.round([...observed.values()].reduce((sum,run) => sum + run.frames * run.exposureSeconds / 60,0));
  return { mode: c.mode, user: { id: c.user.id, name: c.user.name, role: c.user.role }, lease: leaseFor(c.row,c.now), leaseGeneration: c.row.generation, queue: queued.results.map(q => ({ userId: q.user_id, name: q.name, joinedAt: ISO(q.joined_at) })), run: active ? runFor(active,c.now,observed.get(active.id)) : null, captures, audit: auditRows.results.map(a => ({ ...a, createdAt: ISO(a.created_at) })) as AuditEntry[], roof: tel.roof, connection: tel.connection, targets: stateCatalogTargets([...(selectedTargetId?[selectedTargetId]:[]),...(active?[active.target_id]:[]),...captures.map(capture=>capture.targetId)],c.now), members: memberRows.results.map(m => ({ email: m.email,name: m.name,role: m.role,invitedAt: ISO(m.invited_at) })), stats: { sessions: stats?.sessions || 0,captures: c.mode === "simulator" ? stats?.captures || 0 : captures.length,integrationMinutes }, liveControlEnabled: c.mode === "live" && tel.ready, serverTime: ISO(c.now) };
}
async function log(c: Context, action: string, detail: string) { await c.db.prepare("INSERT INTO audit (id,actor_id,actor,action,detail,created_at) VALUES (?,?,?,?,?,?)").bind(crypto.randomUUID(), c.user.id, c.user.name, action, detail, c.now).run(); }
async function sendLive(c: Context, command: object): Promise<GatewayCommand> {
  let result: GatewayCommand;
  try { result = await sendGatewayCommand(c.config,command); }
  catch { throw new ObservatoryError("command_unknown", "The telescope did not confirm this command. Control is paused; reconcile the device before retrying.",409); }
  if (result.status === "unknown") throw new ObservatoryError("command_unknown", "The telescope state is unknown. Control remains paused until its state is confirmed.",409);
  if (!result.accepted || !["accepted","completed","releasing","executing"].includes(result.status)) throw new ObservatoryError("command_rejected", "The telescope gateway rejected this request. Check the current connection and safety status.",409);
  return result;
}
export async function act(action: ObservatoryAction, suppliedContext?: Context): Promise<ObservatoryState> {
  const c = suppliedContext ?? await context(); await settle(c);
  if (c.mode === "live" && c.row.active_run_id && !["stop","release","reconnect"].includes(action.action)) { const tel = await telemetry(c); await reconcileLive(c,tel.gateway); }
  const f = fingerprint(action);
  c.commandCreatedAt = c.now;
  const guarded = (action.action === "stop" || action.action === "release") && action.expectedRunId !== undefined;
  if (guarded) assertOperator(c.user);
  if (action.action === "reconnect") {
    assertLease(c.user, leaseFor(c.row,c.now), action.generation, c.now);
    if (c.mode !== "live") throw new ObservatoryError("reconnect_unavailable", "Reconnect is available only for the live telescope.",409);
  }
  const identity = {id:action.idempotencyKey,userId:c.user.id,fingerprint:f,action:action.action,now:c.now};
  const reservation = action.action === "reconnect"
    ? await reserveReconnectCommand(c.db,{...identity,email:c.user.email.trim().toLowerCase(),generation:action.generation})
    : guarded
    ? await reserveGuardedCommand(c.db,{...identity,action:action.action as "stop"|"release",email:c.user.email.trim().toLowerCase(),generation:action.generation!,recovery:ownerStopRecovery(c.user,c.mode,leaseFor(c.row,c.now),action.generation!,c.row.generation),expectedRunId:action.expectedRunId!})
    : await reserveCommand(c.db,identity);
  if (reservation.kind === "guard_rejected") throw new ObservatoryError(reservation.authorized ? "run_changed" : "stale_lease", "Control or the expected capture changed. Cleanup was not sent.",409);
  if (reservation.kind === "reconnect_rejected") throw new ObservatoryError(reservation.authorized ? "reconnect_blocked" : "stale_lease", "Reconnect requires your current idle control session with no unresolved cleanup.",409);
  if (reservation.kind === "lifecycle_busy") throw new ObservatoryError("reconnect_busy", "Connection recovery is still pending. Refresh status before releasing control.",409);
  if (reservation.kind === "conflict") throw new ObservatoryError("idempotency_conflict", "This request ID was already used for a different action.", 409);
  if (reservation.kind === "existing") {
    if (reservation.status === "done") return getState(c);
    if (action.action === "release" && reservation.status === "unknown") return getState(c);
    throw new ObservatoryError(reservation.code || "request_in_progress", reservation.message || "This request is still being processed. Refresh its result instead of repeating it.", 409);
  }
  try {
    const pending = await execute(c,action);
    if (pending === "release_pending") await c.db.prepare("UPDATE commands SET status='unknown',error_code='release_pending',error_message='Telescope handback is awaiting confirmation.' WHERE id=?").bind(action.idempotencyKey).run();
    else await c.db.prepare("UPDATE commands SET status='done' WHERE id=?").bind(action.idempotencyKey).run();
  }
  catch (error) {
    const e = error instanceof ObservatoryError ? error : new ObservatoryError("action_failed", "The action could not be completed.", 500);
    await c.db.prepare("UPDATE commands SET status=?,error_code=?,error_message=? WHERE id=?").bind(e.code === "command_unknown" || e.code === "reconnect_unknown" ? "unknown" : "failed", e.code, e.message, action.idempotencyKey).run();
    throw e;
  }
  return getState(c);
}
async function execute(c: Context, a: ObservatoryAction) {
  const lease = leaseFor(c.row, c.now);
  if (a.action === "invite" || a.action === "revoke") {
    assertOwner(c.user);
    if (a.email === c.row.owner_email) throw new ObservatoryError("owner_protected", "The owner’s access cannot be changed here.");
    if (!await changeMembership(c.db,{email:a.email,role:a.action === "invite" ? a.role : null,now:c.now})) throw new ObservatoryError("session_active", "Confirm that this operator’s real telescope session has stopped before changing their access.",409);
    await log(c, a.action, a.action === "invite" ? `Invited ${a.email} as ${a.role}` : `Revoked ${a.email}`); return;
  }
  if (a.action === "roof") {
    assertOwner(c.user); if (c.mode !== "simulator") throw new ObservatoryError("roof_read_only", "Real roof status comes from Starfront and cannot be changed here.", 403);
    await setSimulatorRoof(c.db,a.status,c.now); await log(c, "roof", `Simulated roof ${a.status}`); return;
  }
  assertOperator(c.user);
  await noteHumanActivity(c.db,c.user.id,c.now);
  if (a.action === "reconnect") {
    // The durable reservation has fenced new starts/cleanup in SQLite. This
    // fixed lifecycle request never sends a telescope command or changes control.
    assertLease(c.user, leaseFor(c.row,c.now), a.generation, c.now);
    try { await connectGateway(c.config); }
    catch (error) {
      if (error instanceof GatewayError && error.httpStatus === 409) throw new ObservatoryError("reconnect_busy", "The telescope connection is still being released. Wait for handback before reconnecting.",409);
      throw new ObservatoryError("reconnect_unknown", "The connection request was not confirmed. Refresh status; this request will not be resent.",409);
    }
    c.telemetry = undefined;
    await log(c, "reconnect", "Requested telescope connection recovery without changing control");
    return;
  }
  if (c.mode === "simulator" && c.row.active_run_id) {
    const active = await c.db.prepare("SELECT mode FROM runs WHERE id=?").bind(c.row.active_run_id).first<{mode:string}>();
    if (active?.mode === "live") throw new ObservatoryError("real_session_active","A real telescope session still needs confirmation. Restore live mode before changing control.",409);
  }
  if (a.action === "join-queue") {
    if (lease?.holderId === c.user.id) throw new ObservatoryError("already_controlling", "You already have control.", 409);
    const count = await c.db.prepare("SELECT count(*) as n FROM queue").first<{n:number}>();
    if ((count?.n ?? 0) >= 50) throw new ObservatoryError("queue_full", "The waiting list is full.", 409);
    if (!await enqueueObserver(c.db,{userId:c.user.id,email:c.user.email.trim().toLowerCase(),name:c.user.name,now:c.now})) throw new ObservatoryError("queue_changed", "The queue or your operator access changed. Refresh before joining again.",409);
    await log(c, "join-queue", "Joined the observing queue"); return;
  }
  if (a.action === "leave-queue") { await c.db.prepare("DELETE FROM queue WHERE user_id=?").bind(c.user.id).run(); await log(c, "leave-queue", "Left the observing queue"); return; }
  if (a.action === "acquire" || a.action === "takeover") {
    if (a.action === "takeover") assertOwner(c.user);
    if (c.mode === "live" && c.row.active_run_id) throw new ObservatoryError("device_busy", "Reconcile and stop the current device session before changing control.", 409);
    if (a.action === "acquire" && lease) throw new ObservatoryError("telescope_occupied", "The telescope already has an active controller.", 409);
    if (c.mode === "live" && (await telemetry(c)).connection.reason === "starfront_network_required") throw new ObservatoryError("starfront_network_required", connectionFailureDetail("starfront_network_required"), 503);
    const first = await c.db.prepare("SELECT user_id FROM queue ORDER BY joined_at,user_id LIMIT 1").first<{user_id:string}>();
    if (a.action === "acquire" && first && first.user_id !== c.user.id) throw new ObservatoryError("queue_order", "Another observer is next in the queue.", 409);
    if (!await acquireControl(c.db,{ userId:c.user.id,email:c.user.email.trim().toLowerCase(),name:c.user.name,now:c.now,expiresAt:c.now+LEASE_MS,generation:c.row.generation,takeover:a.action === "takeover",simulator:c.mode === "simulator" })) throw new ObservatoryError("control_changed", "Control changed while you were requesting it. Refresh and try again.", 409);
    await c.db.prepare("DELETE FROM queue WHERE user_id=?").bind(c.user.id).run();
    if (c.mode === "live" && gatewayConfigured(c)) { try { await connectGateway(c.config); } catch { /* The next telemetry response reports connection failure without hiding the acquired lease. */ } c.telemetry = undefined; }
    await log(c, a.action, `${a.action === "takeover" ? "Owner took" : "Acquired"} control for 30 minutes`); return;
  }
  if (a.action === "start" || a.action === "stop" || a.action === "release") {
    const recovery = a.action !== "start" && ownerStopRecovery(c.user,c.mode,lease,a.generation!,c.row.generation);
    if (!recovery) assertLease(c.user, lease, a.generation, c.now);
    if (a.action === "start") {
      const target = targetFor(a.targetId,c.now);
      if(!target) throw new ObservatoryError("invalid_capture","Choose a catalog target.");
      if(target.captureSupported===false) throw new ObservatoryError("unsupported_capture",target.captureReason||"This target does not support shared capture.",409);
      // The 30-minute choice means "rest of session"; preserve the lease's
      // hard deadline instead of making that choice impossible after a click.
      const end = a.durationMinutes === 30 ? Math.min(c.now+30*60_000,Date.parse(lease!.expiresAt)) : c.now + a.durationMinutes * 60_000;
      if (end > Date.parse(lease!.expiresAt)) throw new ObservatoryError("session_too_short", "Choose a capture that finishes within your remaining control time.", 409);
      const tel = await telemetry(c); assertRoof(tel.roof, c.now);
      if (c.mode === "live") { if (!tel.ready) throw new ObservatoryError("live_control_locked", "Live observing is paused until the telescope connection and safety readings are ready.", 409); assertTargetVisible(target, c.now, end); }
      const id = crypto.randomUUID();
      if (!await reserveRun(c.db,{id,targetId:target.id,userId:c.user.id,email:c.user.email.trim().toLowerCase(),name:c.user.name,now:c.now,end,durationMinutes:a.durationMinutes,generation:a.generation,mode:c.mode})) throw new ObservatoryError("device_busy", "The telescope is busy or your control session changed.", 409);
      if (c.mode === "live") {
        try { await sendLive(c, { requestId: a.idempotencyKey, runId: id, leaseGeneration: a.generation, type: "start", expiresAt: ISO(end), target: { id: target.id, name: target.name, raHours: target.raHours, decDegrees: target.decDegrees }, durationSeconds: Math.max(1,Math.floor((end-c.now)/1000)) }); }
        catch (error) { if (error instanceof ObservatoryError && error.code === "command_rejected") await c.db.batch([c.db.prepare("DELETE FROM runs WHERE id=?").bind(id),c.db.prepare("UPDATE observatory SET active_run_id=NULL WHERE active_run_id=?").bind(id)]); throw error; }
      }
      await log(c, "start", `${c.mode === "simulator" ? "Simulated" : "Requested"} ${a.durationMinutes} minute capture of ${target.name}`); return;
    }
    if (c.mode === "live") {
      const activeId = c.row.active_run_id;
      const result = await sendLive(c,{ requestId: a.idempotencyKey,leaseGeneration: a.generation,type: a.action,expiresAt: ISO(Date.now()+60_000) });
      const tel = await telemetry(c,true);
      if (result.run && tel.gateway && !tel.gateway.recentRuns.some(run => run.id === result.run!.id)) tel.gateway.recentRuns.unshift(result.run);
      await reconcileLive(c,tel.gateway);
      const stopped = !activeId || !c.row.active_run_id;
      const observedAfterRequest = !!tel.gateway && Date.parse(tel.gateway.observedAt) >= (c.commandCreatedAt ?? Infinity);
      const released = a.action !== "release" || result.status === "completed" || (tel.gateway?.bridge?.state === "stopped" && observedAfterRequest);
      if (a.action === "release" && (!stopped || !released)) {
        tel.ready = false;
        tel.connection.detail = "Releasing the telescope connection for the native app. Control remains reserved until handback completes.";
        c.telemetry = tel;
        return "release_pending";
      }
      if (!stopped) throw new ObservatoryError("command_unknown","The stop request is awaiting device confirmation. Control remains paused.",409);
      // A poll or a preceding pending release may have won the same confirmed
      // handback while this response was in flight. Do not turn that success
      // into a stale-lease error or clear any newer controller.
      if (a.action === "release" && c.row.holder_id === null && c.row.generation === a.generation!+1) return;
    }
    // Compare generation inside the same SQLite transaction as the stop/release, so
    // an old browser cannot interrupt a new controller after a takeover.
    const changed = recovery ? await recoverStoppedControl(c.db,{ownerId:c.user.id,generation:a.generation!,now:c.now,release:a.action === "release",expectedRunId:a.expectedRunId}) : await stopOrRelease(c.db,{userId:c.user.id,email:c.user.email.trim().toLowerCase(),generation:a.generation!,now:c.now,release:a.action === "release",expectedRunId:a.expectedRunId});
    if (!changed) throw new ObservatoryError("stale_lease", "Control changed. The old command was discarded.", 409);
    await log(c,a.action,a.action === "release" ? "Released telescope control" : "Stopped the current capture"); return;
  }
}
export async function exportCapture(id: string) {
  const c = await context(); await settle(c);
  return c.db.prepare("SELECT * FROM runs WHERE id=? AND state IN ('completed','stopped')").bind(id).first<RunRow>();
}

export async function liveImage(kind: "preview" | "capture", selection: { runId?: string; targetId?: string;revision?:string }) {
  const c = await context();
  const row = selection.runId ? await c.db.prepare("SELECT * FROM runs WHERE id=? AND mode='live'").bind(selection.runId).first<RunRow>() : selection.targetId ? await c.db.prepare("SELECT * FROM runs WHERE target_id=? AND mode='live' ORDER BY started_at DESC LIMIT 1").bind(selection.targetId).first<RunRow>() : null;
  if (!row || (kind === "capture" && !["completed","stopped"].includes(row.state))) throw new ObservatoryError("image_unavailable","No confirmed telescope image is available for this capture.",404);
  if(selection.revision!==undefined&&(kind!=="preview"||!selection.runId||!/^[a-f0-9]{64}$/.test(selection.revision)))throw new ObservatoryError("invalid_image_request","Choose a valid image revision.");
  try { return { ...await readGatewayImage(c.config,kind,row.id,undefined,selection.revision),targetId:row.target_id,id:row.id }; }
  catch(error) { throw new ObservatoryError("image_unavailable","The telescope image is not currently available.",error instanceof GatewayError&&error.httpStatus===404?404:503); }
}
