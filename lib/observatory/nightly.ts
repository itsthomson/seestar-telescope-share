import type { SqlDatabase, SqlValue } from "../../db/sqlite.ts";

export const NIGHTLY_IDLE_MS = 10 * 60_000;
export const NIGHTLY_NAME = "Nightly autopilot";
export const NIGHTLY_CAPTURE_MINUTES = 25;

// A private runtime journal, like the hardware-acceptance journal. It contains
// no telescope credentials and is intentionally absent from public state.
export function nightlySchema(db: SqlDatabase) {
  return [db.prepare(voteSchema),db.prepare(`CREATE TABLE IF NOT EXISTS _seestar_nightly (
    id TEXT PRIMARY KEY CHECK(id='primary'), operator_id TEXT, activation_id TEXT,
    enabled INTEGER NOT NULL DEFAULT 0, human_activity_at INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'disabled', blocked_reason TEXT NOT NULL DEFAULT '',
    heartbeat_at INTEGER, record TEXT NOT NULL DEFAULT '{}',
    lock_owner TEXT, lock_until INTEGER NOT NULL DEFAULT 0
  )`),db.prepare("INSERT INTO _seestar_nightly(id) VALUES ('primary') ON CONFLICT(id) DO NOTHING"),
  db.prepare(`CREATE TABLE IF NOT EXISTS _seestar_autoplan (
    id TEXT PRIMARY KEY CHECK(id='primary'), revision INTEGER NOT NULL DEFAULT 0,
    active TEXT, draft TEXT
  )`),db.prepare("INSERT INTO _seestar_autoplan(id) VALUES ('primary') ON CONFLICT(id) DO NOTHING")];
}
export async function ensureNightlyState(db: SqlDatabase) {
  await db.batch(nightlySchema(db));
}

// Used INSIDE the acquisition/start transaction. A human queue request or
// pause committed before this statement wins, even after a worker's old read.
export const nightlyAdmission = `NOT EXISTS(SELECT 1 FROM _seestar_nightly n
  WHERE n.id='primary' AND n.operator_id=? AND
  (n.enabled<>1 OR n.blocked_reason<>'' OR n.human_activity_at>?
    OR COALESCE(json_extract(n.record,'$.planRevision'),0)<>(SELECT revision FROM _seestar_autoplan WHERE id='primary')
    OR EXISTS(SELECT 1 FROM queue)
    OR EXISTS(SELECT 1 FROM runs WHERE mode='live' AND state NOT IN ('completed','stopped'))))`;

// Only the registered worker in automatic mode can reserve the longer slice.
// Imported schedule deadlines are checked atomically against its private selection.
export const nightlyPlanRunAdmission = `(? <> ${NIGHTLY_CAPTURE_MINUTES} OR EXISTS(
  SELECT 1 FROM _seestar_nightly n JOIN _seestar_autoplan p ON p.id=n.id
  WHERE n.operator_id=observatory.holder_id AND p.active IS NULL))
  AND NOT EXISTS(SELECT 1 FROM _seestar_nightly n
  JOIN _seestar_autoplan p ON p.id=n.id WHERE n.operator_id=observatory.holder_id AND p.active IS NOT NULL AND
  (COALESCE(json_extract(n.record,'$.planSelection.targetId'),'')<>?
    OR COALESCE(json_extract(n.record,'$.planSelection.startsAt'),0)>?
    OR COALESCE(json_extract(n.record,'$.planSelection.endsAt'),0)<?))`;

export async function noteHumanActivity(db: SqlDatabase, userId: string, now: number) {
  await ensureNightlyState(db);
  await db.prepare("UPDATE _seestar_nightly SET human_activity_at=max(human_activity_at,?) WHERE id='primary' AND operator_id IS NOT ?").bind(now,userId).run();
}

export async function nightlyStatus(db: SqlDatabase, configured: boolean) {
  await ensureNightlyState(db);
  const row = await db.prepare("SELECT enabled,status,blocked_reason,heartbeat_at FROM _seestar_nightly WHERE id='primary'").first<{enabled:number;status:string;blocked_reason:string;heartbeat_at:number|null}>();
  return { configured, enabled:configured && row?.enabled===1, status:row?.status || "disabled",
    blockedReason:row?.blocked_reason || "", checkedAt:row?.heartbeat_at ? new Date(row.heartbeat_at).toISOString() : null };
}

export async function setNightlyEnabled(db: SqlDatabase, enabled: boolean, actorId: string, actorName: string, now: number, auditId: string, proof: {sql:string;values:SqlValue[]}) {
  await ensureNightlyState(db);
  // Owner identity is rechecked in the same transaction as the setting.
  const result = await db.batch([
    db.prepare(`SELECT (${proof.sql}) AND EXISTS(SELECT 1 FROM observatory WHERE id='primary' AND owner_id=?) AS allowed`).bind(...proof.values,actorId),
    db.prepare(`UPDATE _seestar_nightly SET enabled=?,blocked_reason=CASE WHEN ?=1 AND NOT EXISTS(SELECT 1 FROM runs WHERE mode='live' AND state NOT IN ('completed','stopped')) THEN '' ELSE blocked_reason END,human_activity_at=max(human_activity_at,?) WHERE id='primary' AND ${proof.sql} AND EXISTS(SELECT 1 FROM observatory WHERE id='primary' AND owner_id=?)`).bind(Number(enabled),Number(enabled),now,...proof.values,actorId),
    db.prepare("INSERT INTO audit(id,actor_id,actor,action,detail,created_at) SELECT ?,?,?,'nightly',?,? WHERE changes()=1").bind(auditId,actorId,actorName,enabled ? "Enabled nightly observing" : "Paused nightly observing; waiting for guarded handback",now),
  ]);
  return result[0].results[0]?.allowed===1;
}

export const voteSchema = `CREATE TABLE IF NOT EXISTS sky_votes(
  mode TEXT, user_id TEXT, night TEXT, target_id TEXT, created_at INTEGER,
  PRIMARY KEY(mode,user_id))`;

// Ballots expire at site noon or when the requested object gets a turn.
export function pendingVotes(db:SqlDatabase,mode:string,night:string,userId:string) {
  return db.prepare(`SELECT v.target_id AS id,count(*) AS votes,max(v.user_id=?) AS mine
    FROM sky_votes v WHERE v.mode=? AND v.night=? AND NOT EXISTS
    (SELECT 1 FROM runs r WHERE r.mode=v.mode AND r.target_id=v.target_id AND r.started_at>=v.created_at)
    GROUP BY v.target_id ORDER BY votes DESC,min(v.created_at),v.target_id`).bind(userId,mode,night);
}
