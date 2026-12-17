import type { SqlDatabase, SqlValue } from "../../db/sqlite.ts";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FRESH_MS } from "./domain.ts";
import { portalCredentialDigest } from "../auth/core.ts";
import type { PortalRecord } from "../auth/credentials.ts";
import { nightlySchema, nightlyAdmission, nightlyPlanRunAdmission, NIGHTLY_CAPTURE_MINUTES, NIGHTLY_IDLE_MS } from "./nightly.ts";

// Mutation batches are synchronous SQLite transactions. Keep the ownership predicates inside the
// SQL statements: a permission check done before an await is not a lock.

// A guarded physical cleanup owns admission until its outcome is known. This
// fence is deliberately global: takeover or revocation cannot bypass an old
// unknown stop/release by advancing the controller generation.
const noGuardedCleanup = `NOT EXISTS(SELECT 1 FROM commands guarded WHERE guarded.action IN ('stop','release') AND guarded.status IN ('pending','unknown') AND EXISTS(SELECT 1 FROM json_each(CASE WHEN json_valid(guarded.fingerprint) THEN guarded.fingerprint ELSE '[]' END) entry WHERE json_extract(CASE WHEN entry.type='array' THEN entry.value ELSE '[]' END,'$[0]')='expectedRunId'))`;
// A connection request can still start the bridge after its caller yields.
// Fence observing/handback only while that request is actually in flight.
const noPendingReconnect = "NOT EXISTS(SELECT 1 FROM commands reconnect WHERE reconnect.action='reconnect' AND reconnect.status='pending')";

function runGuard(a: { expectedRunId?: string | null; generation: number }, alias = "observatory"): { sql: string; values: SqlValue[] } {
  if (a.expectedRunId === undefined) return {sql:"1",values:[]};
  // Null is for a lease in which no observation was admitted (for example a
  // definite start rejection), not a substitute for an admitted run's UUID.
  if (a.expectedRunId === null) return {sql:`${alias}.active_run_id IS NULL AND NOT EXISTS(SELECT 1 FROM runs admitted WHERE admitted.generation=?)`,values:[a.generation]};
  return {
    sql:`(${alias}.active_run_id IS NULL OR ${alias}.active_run_id=?) AND EXISTS(SELECT 1 FROM runs expected WHERE expected.id=? AND expected.generation=? AND (${alias}.active_run_id IS NOT NULL OR expected.state IN ('completed','stopped'))) AND ?=(SELECT latest.id FROM runs latest WHERE latest.generation=? ORDER BY latest.rowid DESC LIMIT 1)`,
    values:[a.expectedRunId,a.expectedRunId,a.generation,a.expectedRunId,a.generation],
  };
}

type CommandIdentity = { id: string; userId: string; fingerprint: string };
async function existingCommand(db: SqlDatabase, a: CommandIdentity) {
  const old = await db.prepare("SELECT user_id,fingerprint,status,error_code,error_message FROM commands WHERE id=?").bind(a.id).first<{user_id:string;fingerprint:string;status:string;error_code:string|null;error_message:string|null}>();
  if (!old) return null;
  if (old.user_id !== a.userId || old.fingerprint !== a.fingerprint) return {kind:"conflict" as const};
  return {kind:"existing" as const,status:old.status,code:old.error_code,message:old.error_message};
}

export async function reserveGuardedCommand(db: SqlDatabase, a: CommandIdentity & { email:string; action:"stop"|"release"; now:number; generation:number; recovery:boolean; expectedRunId:string|null }) {
  const authority = a.recovery
    ? "o.owner_id=? AND o.generation=? AND (o.lease_expires IS NULL OR o.lease_expires<=?)"
    : "o.holder_id=? AND o.generation=? AND o.lease_expires>? AND (o.owner_id=? OR EXISTS(SELECT 1 FROM members WHERE email=? AND user_id=? AND role='operator'))";
  const authorityValues: SqlValue[] = a.recovery ? [a.userId,a.generation,a.now] : [a.userId,a.generation,a.now,a.userId,a.email,a.userId];
  const guard = runGuard(a,"o");
  const results = await db.batch([
    db.prepare(`INSERT INTO commands(id,user_id,fingerprint,action,status,created_at) SELECT ?,?,?,?,'pending',? FROM observatory o WHERE o.id='primary' AND ${authority} AND ${guard.sql} AND ${noPendingReconnect} ON CONFLICT(id) DO NOTHING`).bind(a.id,a.userId,a.fingerprint,a.action,a.now,...authorityValues,...guard.values),
    db.prepare(`SELECT EXISTS(SELECT 1 FROM observatory o WHERE o.id='primary' AND ${authority}) AS authorized`).bind(...authorityValues),
    db.prepare(`INSERT INTO commands(id,user_id,fingerprint,action,status,created_at,error_code,error_message) SELECT ?,?,?,?,'failed',?,CASE WHEN ${authority} THEN 'run_changed' ELSE 'stale_lease' END,'Control or the expected capture changed. Cleanup was not sent.' FROM observatory o WHERE o.id='primary' ON CONFLICT(id) DO NOTHING`).bind(a.id,a.userId,a.fingerprint,a.action,a.now,...authorityValues),
  ]);
  if (results[0].meta.changes === 1) return {kind:"new" as const};
  if (results[2].meta.changes === 1) return {kind:"guard_rejected" as const,authorized:results[1].results[0]?.authorized === 1};
  const old = await existingCommand(db,a);
  if (old) return old;
  return {kind:"guard_rejected" as const,authorized:results[1].results[0]?.authorized === 1};
}

export async function reserveReconnectCommand(db: SqlDatabase, a: CommandIdentity & { email:string; now:number; generation:number }) {
  const authority = "o.holder_id=? AND o.generation=? AND o.lease_expires>? AND (o.owner_id=? OR EXISTS(SELECT 1 FROM members WHERE email=? AND user_id=? AND role='operator'))";
  const values: SqlValue[] = [a.userId,a.generation,a.now,a.userId,a.email,a.userId];
  const idle = `o.active_run_id IS NULL AND NOT EXISTS(SELECT 1 FROM runs WHERE mode='live' AND state NOT IN ('completed','stopped')) AND ${noGuardedCleanup} AND ${noPendingReconnect} AND NOT EXISTS(SELECT 1 FROM commands WHERE action IN ('stop','release') AND status='pending')`;
  const results = await db.batch([
    db.prepare(`INSERT INTO commands(id,user_id,fingerprint,action,status,created_at) SELECT ?,?,?,'reconnect','pending',? FROM observatory o WHERE o.id='primary' AND ${authority} AND ${idle} ON CONFLICT(id) DO NOTHING`).bind(a.id,a.userId,a.fingerprint,a.now,...values),
    db.prepare(`SELECT EXISTS(SELECT 1 FROM observatory o WHERE o.id='primary' AND ${authority}) AS authorized`).bind(...values),
    db.prepare(`INSERT INTO commands(id,user_id,fingerprint,action,status,created_at,error_code,error_message) SELECT ?,?,?,'reconnect','failed',?,CASE WHEN ${authority} THEN 'reconnect_blocked' ELSE 'stale_lease' END,'Reconnect requires your current idle control session with no unresolved cleanup.' FROM observatory o WHERE o.id='primary' ON CONFLICT(id) DO NOTHING`).bind(a.id,a.userId,a.fingerprint,a.now,...values),
  ]);
  if (results[0].meta.changes === 1) return {kind:"new" as const};
  if (results[2].meta.changes === 1) return {kind:"reconnect_rejected" as const,authorized:results[1].results[0]?.authorized === 1};
  return await existingCommand(db,a) ?? {kind:"reconnect_rejected" as const,authorized:results[1].results[0]?.authorized === 1};
}

/** Run once before this process admits requests, never as an age-based retry. */
export async function recoverGuardedCommandsOnStartup(db: SqlDatabase) {
  const filename = (db as SqlDatabase & {filename?:string}).filename;
  const identity = filename && filename !== ":memory:" ? realpathSync(filename.startsWith("file:") ? fileURLToPath(filename) : resolve(filename)) : db;
  const processState = globalThis as typeof globalThis & {__seestarGuardRecovery?:Map<string|SqlDatabase,Promise<void>>};
  processState.__seestarGuardRecovery ??= new Map();
  let recovery = processState.__seestarGuardRecovery.get(identity);
  if (!recovery) {
    recovery = db.prepare(`UPDATE commands SET status='unknown',error_code=CASE WHEN action='reconnect' THEN 'reconnect_unknown' ELSE 'command_unknown' END,error_message='A previous process could not confirm the request. Refresh status before another action.' WHERE status='pending' AND (action='reconnect' OR action IN ('stop','release') AND EXISTS(SELECT 1 FROM json_each(CASE WHEN json_valid(commands.fingerprint) THEN commands.fingerprint ELSE '[]' END) entry WHERE json_extract(CASE WHEN entry.type='array' THEN entry.value ELSE '[]' END,'$[0]')='expectedRunId'))`).run().then(()=>undefined);
    processState.__seestarGuardRecovery.set(identity,recovery);
  }
  await recovery;
}

export async function reserveCommand(db: SqlDatabase, a: { id: string; userId: string; fingerprint: string; action: string; now: number }) {
  const result = await db.prepare(`INSERT INTO commands (id,user_id,fingerprint,action,status,created_at) SELECT ?,?,?,?,'pending',? WHERE (? NOT IN ('stop','release') OR ${noPendingReconnect}) ON CONFLICT(id) DO NOTHING`).bind(a.id,a.userId,a.fingerprint,a.action,a.now,a.action).run();
  if (result.meta.changes === 1) return { kind: "new" as const };
  const old = await db.prepare("SELECT user_id,fingerprint,status,error_code,error_message FROM commands WHERE id=?").bind(a.id).first<{user_id:string;fingerprint:string;status:string;error_code:string|null;error_message:string|null}>();
  if (!old) return {kind:"lifecycle_busy" as const};
  if (old.user_id !== a.userId || old.fingerprint !== a.fingerprint) return { kind: "conflict" as const };
  return { kind: "existing" as const, status: old.status, code: old.error_code, message: old.error_message };
}
export async function pruneQueue(db: SqlDatabase, now = Date.now()) {
  const portal = await db.prepare("SELECT * FROM portal_auth WHERE id='primary'").first<PortalRecord>();
  const operator = "EXISTS(SELECT 1 FROM members WHERE members.user_id=queue.user_id AND members.role='operator')";
  if (!portal) {
    // Preserve the membership-only path for deployments without portal auth.
    await db.prepare(`DELETE FROM queue WHERE user_id!=(SELECT owner_id FROM observatory WHERE id='primary') AND NOT ${operator}`).run();
    return;
  }
  // Recheck the credential snapshot and live grants in the DELETE itself. A
  // renewed/second session admitted before this statement preserves its place;
  // credential rotation cannot apply an old digest to a new grant generation.
  // The email predicates are the shared-principal syntax used by portal auth:
  // observer_[0-9a-f-]+@portal.invalid. Queue age is not an eligibility test.
  await db.prepare(`DELETE FROM queue WHERE user_id!=(SELECT owner_id FROM observatory WHERE id='primary') AND (
    NOT ${operator} OR (
      EXISTS(SELECT 1 FROM portal_auth WHERE id='primary' AND owner_id=? AND shared_hash=? AND shared_version=?)
      AND NOT EXISTS(
        SELECT 1 FROM auth_accounts account JOIN auth_sessions session ON session.user_id=account.id
        JOIN members member ON member.email=account.email AND member.user_id=account.id AND member.role='operator'
        WHERE account.id=queue.user_id AND account.password_hash='portal:shared'
        AND account.email GLOB 'observer_*@portal.invalid' AND length(account.email)>24
        AND substr(account.email,10,length(account.email)-24) NOT GLOB '*[^0-9a-f-]*'
        AND session.expires_at>? AND session.grant_version=? AND session.credential_digest=?
      )
    )
  )`).bind(portal.owner_id,portal.shared_hash,portal.shared_version,now,portal.shared_version,portalCredentialDigest(portal,"shared")).run();
}
export async function enqueueObserver(db: SqlDatabase, a: { userId: string; email: string; name: string; now: number }) {
  // Membership is checked in the INSERT itself, so a request authorized before
  // revocation cannot reinsert its former operator behind the cleanup batch.
  const result = await db.prepare("INSERT INTO queue(user_id,name,joined_at) SELECT ?,?,? FROM observatory WHERE id='primary' AND (owner_id=? OR EXISTS(SELECT 1 FROM members WHERE email=? AND user_id=? AND role='operator')) AND (SELECT count(*) FROM queue)<50 ON CONFLICT(user_id) DO NOTHING").bind(a.userId,a.name,a.now,a.userId,a.email,a.userId).run();
  return result.meta.changes === 1;
}
export async function acquireControl(db: SqlDatabase, a: { userId: string; email: string; name: string; now: number; expiresAt: number; generation: number; takeover: boolean; simulator: boolean }) {
  const conditions = a.takeover ? (a.simulator ? "AND (active_run_id IS NULL OR active_run_id IN (SELECT id FROM runs WHERE mode='simulator'))" : "AND active_run_id IS NULL") : "AND (holder_id IS NULL OR lease_expires<=?) AND active_run_id IS NULL AND (NOT EXISTS(SELECT 1 FROM queue) OR ?=(SELECT user_id FROM queue ORDER BY joined_at,user_id LIMIT 1))";
  const authority = a.takeover ? "AND owner_id=?" : "AND (owner_id=? OR EXISTS(SELECT 1 FROM members WHERE email=? AND role='operator'))";
  const update = db.prepare(`UPDATE observatory SET holder_id=?,holder_name=?,lease_expires=?,generation=generation+1,active_run_id=NULL WHERE id='primary' AND generation=? ${authority} ${conditions} AND ${noGuardedCleanup} AND ${noPendingReconnect} AND ${nightlyAdmission}`).bind(a.userId,a.name,a.expiresAt,a.generation,a.userId,...(!a.takeover ? [a.email,a.now,a.userId] : []),a.userId,a.now-NIGHTLY_IDLE_MS);
  const batch = a.takeover && a.simulator ? [db.prepare(`UPDATE runs SET state='stopped',finished_at=min(ends_at,?) WHERE mode='simulator' AND id=(SELECT active_run_id FROM observatory WHERE id='primary' AND generation=? AND owner_id=? AND ${noGuardedCleanup}) AND state NOT IN ('stopped','completed')`).bind(a.now,a.generation,a.userId),update] : [update];
  const result = await db.batch([...nightlySchema(db),...batch]); return result[result.length-1].meta.changes === 1;
}
export async function reserveRun(db: SqlDatabase, a: { id: string; targetId: string; userId: string; email: string; name: string; now: number; end: number; durationMinutes: number; generation: number; mode: "simulator" | "live" }) {
  const requiredLeaseEnd = a.durationMinutes === NIGHTLY_CAPTURE_MINUTES ? a.end + 60_000 : a.end;
  const results = await db.batch([
    ...nightlySchema(db),
    db.prepare(`INSERT INTO runs(id,target_id,requested_by_id,requested_by,state,mode,started_at,ends_at,duration_minutes,generation) SELECT ?,?,?,?,?,?,?,?,?,? FROM observatory WHERE id='primary' AND holder_id=? AND generation=? AND lease_expires>=? AND active_run_id IS NULL AND (?='live' OR roof_status='open') AND (owner_id=? OR EXISTS(SELECT 1 FROM members WHERE email=? AND role='operator')) AND ${noGuardedCleanup} AND ${noPendingReconnect} AND ${nightlyAdmission} AND ${nightlyPlanRunAdmission}`).bind(a.id,a.targetId,a.userId,a.name,a.mode === "simulator" ? "slewing" : "unknown",a.mode,a.now,a.end,a.durationMinutes,a.generation,a.userId,a.generation,requiredLeaseEnd,a.mode,a.userId,a.email,a.userId,a.now-NIGHTLY_IDLE_MS,a.durationMinutes,a.targetId,a.now,a.end),
    db.prepare("UPDATE observatory SET active_run_id=? WHERE id='primary' AND changes()=1 AND EXISTS(SELECT 1 FROM runs WHERE id=?)").bind(a.id,a.id),
  ]); return results[results.length-1].meta.changes === 1;
}
export async function stopOrRelease(db: SqlDatabase, a: { userId: string; email: string; generation: number; now: number; release: boolean; expectedRunId?:string|null }) {
  const guard = runGuard(a);
  const results = await db.batch([
    db.prepare(`UPDATE runs SET state='stopped',finished_at=min(ends_at,?) WHERE mode='simulator' AND id=(SELECT active_run_id FROM observatory WHERE id='primary' AND holder_id=? AND generation=? AND (owner_id=? OR EXISTS(SELECT 1 FROM members WHERE email=? AND role='operator')) AND ${guard.sql}) AND state NOT IN ('stopped','completed')`).bind(a.now,a.userId,a.generation,a.userId,a.email,...guard.values),
    db.prepare(`UPDATE observatory SET active_run_id=NULL ${a.release ? ",holder_id=NULL,holder_name=NULL,lease_expires=NULL,generation=generation+1" : ""} WHERE id='primary' AND holder_id=? AND generation=? AND (owner_id=? OR EXISTS(SELECT 1 FROM members WHERE email=? AND role='operator')) AND NOT EXISTS(SELECT 1 FROM runs WHERE id=observatory.active_run_id AND mode='live' AND state NOT IN ('completed','stopped')) AND ${guard.sql}`).bind(a.userId,a.generation,a.userId,a.email,...guard.values),
  ]); return results[1].meta.changes === 1;
}
export async function recoverStoppedControl(db: SqlDatabase, a: { ownerId: string; generation: number; now: number; release: boolean; expectedRunId?:string|null }) {
  const guard = runGuard(a);
  const result = await db.prepare(`UPDATE observatory SET active_run_id=NULL ${a.release ? ",holder_id=NULL,holder_name=NULL,lease_expires=NULL,generation=generation+1" : ""} WHERE id='primary' AND owner_id=? AND generation=? AND (lease_expires IS NULL OR lease_expires<=?) AND NOT EXISTS(SELECT 1 FROM runs WHERE id=observatory.active_run_id AND mode='live' AND state NOT IN ('completed','stopped')) AND ${guard.sql}`).bind(a.ownerId,a.generation,a.now,...guard.values).run();
  return result.meta.changes === 1;
}
function cleanupFence(value: string) {
  try {
    const pairs: unknown = JSON.parse(value);
    if (!Array.isArray(pairs) || pairs.some(pair => !Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string")) return null;
    const entries = pairs as [string,unknown][];
    if (new Set(entries.map(([key])=>key)).size !== entries.length) return null;
    const action = entries.find(([key])=>key === "action")?.[1];
    const generation = entries.find(([key])=>key === "generation")?.[1];
    if ((action !== "stop" && action !== "release") || !Number.isSafeInteger(generation) || Number(generation) < 1) return null;
    const expected = entries.find(([key])=>key === "expectedRunId");
    if (!expected) return {action,generation:Number(generation)};
    const expectedValue = expected[1];
    if (!(action === "release" && expectedValue === null) && !(typeof expectedValue === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(expectedValue))) return null;
    return {action,generation:Number(generation),expectedRunId:expectedValue as string|null};
  } catch { return null; }
}

/** Finish accepted handback only from fresh after-request transport-stop proof. */
export async function reconcileReleasedControl(db: SqlDatabase, a: { bridgeState: string; observedAt: number; now: number }) {
  if (a.bridgeState !== "stopped" || !Number.isSafeInteger(a.observedAt) || !Number.isSafeInteger(a.now) || a.observedAt > a.now+5000 || a.now-a.observedAt > FRESH_MS) return false;
  const control = await db.prepare("SELECT holder_id,holder_name,generation,active_run_id FROM observatory WHERE id='primary'").first<{holder_id:string|null;holder_name:string|null;generation:number;active_run_id:string|null}>();
  if (!control || control.active_run_id) return false;
  let changed = false;
  if (control.holder_id) {
    const candidates = await db.prepare("SELECT id,user_id,fingerprint FROM commands WHERE action='release' AND status='unknown' AND user_id=? AND created_at<=? ORDER BY created_at DESC").bind(control.holder_id,a.observedAt).all<{id:string;user_id:string;fingerprint:string}>();
    for (const command of candidates.results) {
      const fence = cleanupFence(command.fingerprint);
      if (!fence || fence.action !== "release" || fence.generation !== control.generation) continue;
      const guard = runGuard(fence);
      const result = await db.batch([
        db.prepare(`UPDATE observatory SET holder_id=NULL,holder_name=NULL,lease_expires=NULL,generation=generation+1 WHERE id='primary' AND holder_id=? AND generation=? AND active_run_id IS NULL AND ${guard.sql} AND ${noPendingReconnect} AND EXISTS(SELECT 1 FROM commands WHERE id=? AND user_id=? AND fingerprint=? AND action='release' AND status='unknown' AND created_at<=?)`).bind(command.user_id,fence.generation,...guard.values,command.id,command.user_id,command.fingerprint,a.observedAt),
        // changes() binds command completion and its audit to the same winning
        // control update; a stale poll never clears a newer controller.
        db.prepare("UPDATE commands SET status='done',error_code=NULL,error_message=NULL WHERE changes()=1 AND id=? AND user_id=? AND fingerprint=? AND action='release' AND status='unknown'").bind(command.id,command.user_id,command.fingerprint),
        db.prepare("INSERT INTO audit(id,actor_id,actor,action,detail,created_at) SELECT ?,?,?,'release','Released telescope control after confirmed native-app handback',? WHERE changes()=1").bind(crypto.randomUUID(),command.user_id,control.holder_name || "Observer",a.now),
      ]);
      if (result[0].meta.changes === 1) { changed = true; break; }
    }
  }
  // A revoked/independently released controller can leave an unknown guard.
  // Transport stop is not physical stop proof. runGuard additionally requires
  // the exact UUID's trusted terminal state, or no admitted run for a null
  // guard. These predicates retire only that old outcome, never ownership.
  // A still-pending request is intentionally excluded: it may still send later.
  const abandoned = await db.prepare("SELECT id,user_id,fingerprint,action FROM commands WHERE status='unknown' AND action IN ('stop','release') AND created_at<=?").bind(a.observedAt).all<{id:string;user_id:string;fingerprint:string;action:string}>();
  for (const command of abandoned.results) {
    const fence = cleanupFence(command.fingerprint);
    if (!fence || fence.expectedRunId === undefined || fence.action !== command.action) continue;
    const guard = runGuard(fence,"o");
    const result = await db.prepare(`UPDATE commands SET status='done',error_code=NULL,error_message=NULL WHERE id=? AND user_id=? AND fingerprint=? AND status='unknown' AND created_at<=? AND EXISTS(SELECT 1 FROM observatory o WHERE o.id='primary' AND o.active_run_id IS NULL AND ${guard.sql} AND (?='stop' OR o.holder_id IS NULL OR o.holder_id!=? OR o.generation!=?))`).bind(command.id,command.user_id,command.fingerprint,a.observedAt,...guard.values,command.action,command.user_id,fence.generation).run();
    changed = result.meta.changes === 1 || changed;
  }
  return changed;
}
export async function setSimulatorRoof(db: SqlDatabase, status: "open" | "closed", now: number) {
  await db.batch([
    db.prepare("UPDATE observatory SET roof_status=?,roof_updated_at=? WHERE id='primary'").bind(status,now),
    ...(status === "closed" ? [db.prepare("UPDATE runs SET state='stopped',finished_at=min(ends_at,?) WHERE mode='simulator' AND id=(SELECT active_run_id FROM observatory WHERE id='primary') AND state NOT IN ('stopped','completed')").bind(now),db.prepare("UPDATE observatory SET active_run_id=NULL WHERE id='primary' AND active_run_id IN (SELECT id FROM runs WHERE mode='simulator' AND state IN ('completed','stopped'))")] : []),
  ]);
}
export async function changeMembership(db: SqlDatabase, a: { email: string; role: "operator" | "viewer" | null; now: number }) {
  // All predicates inspect the same transaction, including a start that won a
  // race immediately before this batch. A live job can never be silently handed
  // off by revoking its operator; confirmation of the device stop is required.
  const busy = "EXISTS(SELECT 1 FROM observatory o JOIN runs r ON r.id=o.active_run_id JOIN members m ON m.user_id=r.requested_by_id WHERE o.id='primary' AND m.email=? AND r.mode='live' AND r.state NOT IN ('completed','stopped'))";
  const user = "(SELECT user_id FROM members WHERE email=?)";
  const cleanup = a.role !== "operator";
  const batch = [db.prepare(`SELECT ${busy} AS busy`).bind(a.email)];
  if (cleanup) batch.push(
    // Delete credentials in the same transaction as the grant change. A later
    // re-invitation at the same millisecond cannot revive old sessions or links.
    db.prepare(`DELETE FROM auth_sessions WHERE user_id IN (SELECT id FROM auth_accounts WHERE email=?) AND NOT ${busy}`).bind(a.email,a.email),
    db.prepare(`DELETE FROM auth_invites WHERE email=? AND NOT ${busy}`).bind(a.email,a.email),
    db.prepare(`UPDATE runs SET state='stopped',finished_at=min(ends_at,?) WHERE mode='simulator' AND requested_by_id=${user} AND id=(SELECT active_run_id FROM observatory WHERE id='primary') AND state NOT IN ('completed','stopped') AND NOT ${busy}`).bind(a.now,a.email,a.email),
    db.prepare(`DELETE FROM queue WHERE user_id=${user} AND NOT ${busy}`).bind(a.email,a.email),
    db.prepare(`UPDATE observatory SET holder_id=NULL,holder_name=NULL,lease_expires=NULL,active_run_id=NULL,generation=generation+1 WHERE id='primary' AND holder_id=${user} AND NOT ${busy}`).bind(a.email,a.email),
  );
  if (a.role === null) batch.push(db.prepare(`DELETE FROM members WHERE email=? AND NOT ${busy}`).bind(a.email,a.email));
  else batch.push(db.prepare(`INSERT INTO members(email,name,role,invited_at) SELECT ?,?,?,? WHERE NOT ${busy} ON CONFLICT(email) DO UPDATE SET role=excluded.role,invited_at=excluded.invited_at`).bind(a.email,a.email.split("@")[0],a.role,a.now,a.email));
  const results = await db.batch(batch);
  return !(results[0].results[0] as {busy?:number}|undefined)?.busy;
}
