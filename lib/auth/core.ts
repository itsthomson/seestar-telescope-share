import { randomUUID } from "node:crypto";
import type { SqlDatabase } from "../../db/sqlite.ts";
import { ownerCredential, ownerUserId, type PortalConfig } from "./config.ts";
import { decryptPortalCredentials, encryptPortalCredentials, newPortalPassword, type PortalPasswords, type PortalRecord } from "./credentials.ts";
import { hashPassword, randomToken, tokenHash, validPasswordHash, verifyPassword } from "./password.ts";

export const SESSION_MS = 8 * 60 * 60_000;
export type AuthUser = { userId: string; displayName: string; email: string; fullName: string; isOwner: boolean };
export class AuthError extends Error {
  code: string; status: number;
  constructor(code: string, message: string, status = 400) { super(message); this.code = code; this.status = status; }
}
type Kind = "shared" | "owner";
type SessionRow = { id: string; email: string; display_name: string; password_hash: string; credential_digest: string; grant_version: number; expires_at: number };
const OWNER_EMAIL = "owner@portal.invalid";
const userFor = (row: { id: string; display_name: string; email: string }, owner: boolean): AuthUser => ({ userId: row.id, displayName: owner ? "Owner" : row.display_name, fullName: owner ? "Owner" : row.display_name, email: owner ? OWNER_EMAIL : row.email, isOwner: owner });
const invalid = () => new AuthError("invalid_credentials", "The password is incorrect.", 401);
const unavailable = () => new AuthError("portal_unavailable", "Portal sign-in is temporarily unavailable.", 503);
const digestFor = (row: PortalRecord, kind: Kind) => tokenHash(`portal:${kind}:${kind === "owner" ? row.owner_version : row.shared_version}:${kind === "owner" ? row.owner_hash : row.shared_hash}`);
export { digestFor as portalCredentialDigest };
const recordFor = (db: SqlDatabase) => db.prepare("SELECT * FROM portal_auth WHERE id='primary'").first<PortalRecord>();
const provisioning = new WeakMap<SqlDatabase, Promise<PortalRecord>>();
function passwordsForRecord(config: PortalConfig, row: PortalRecord): PortalPasswords {
  try {
    if (!row.owner_id || !validPasswordHash(row.shared_hash) || !validPasswordHash(row.owner_hash) || !Number.isSafeInteger(row.shared_version) || row.shared_version < 1 || !Number.isSafeInteger(row.owner_version) || row.owner_version < 1) throw new Error();
    return decryptPortalCredentials(config, row);
  } catch { throw unavailable(); }
}
function checkedRecord(config: PortalConfig, row: PortalRecord): PortalRecord {
  passwordsForRecord(config, row);
  return row;
}
/** First use generates unrelated credentials. Database/key errors never reset them. */
export async function ensurePortalCredentials(db: SqlDatabase, config: PortalConfig | null, now = Date.now()): Promise<PortalRecord> {
  if (!config) throw unavailable();
  const old = await recordFor(db); if (old) return checkedRecord(config, old);
  const running = provisioning.get(db); if (running) return running;
  const work = (async () => {
    const existing = await db.prepare("SELECT owner_id FROM observatory WHERE id='primary'").first<{ owner_id: string }>();
    const ownerId = existing?.owner_id || (config.legacyOwner ? ownerUserId(config.legacyOwner) : `owner_${randomUUID()}`);
    const pair = { sharedPassword: newPortalPassword(), ownerPassword: newPortalPassword() };
    const [sharedHash, ownerHash] = await Promise.all([hashPassword(pair.sharedPassword), hashPassword(pair.ownerPassword)]);
    await db.batch([
      db.prepare("INSERT INTO portal_auth(id,owner_id,shared_hash,owner_hash,recovery_ciphertext,shared_version,owner_version,created_at,migration_closed_at) VALUES ('primary',?,?,?,?,1,1,?,NULL) ON CONFLICT(id) DO NOTHING").bind(ownerId,sharedHash,ownerHash,encryptPortalCredentials(config,ownerId,pair),now),
      db.prepare("INSERT INTO observatory(id,owner_id,owner_email,generation,roof_status,roof_updated_at) SELECT 'primary',owner_id,?,0,'unknown',? FROM portal_auth WHERE id='primary' ON CONFLICT(id) DO NOTHING").bind(OWNER_EMAIL,now),
      db.prepare("UPDATE observatory SET owner_email=? WHERE id='primary' AND owner_id=(SELECT owner_id FROM portal_auth WHERE id='primary')").bind(OWNER_EMAIL),
    ]);
    const saved = await recordFor(db), owner = await db.prepare("SELECT owner_id FROM observatory WHERE id='primary'").first<{owner_id:string}>();
    if (!saved || owner?.owner_id !== saved.owner_id) throw unavailable();
    return checkedRecord(config,saved);
  })();
  provisioning.set(db,work);
  try { return await work; } finally { if (provisioning.get(db) === work) provisioning.delete(db); }
}
/** Rate-limit hashing, with independent role buckets and no limit on eight successful friends. */
export async function rateAuthAttempt(db: SqlDatabase, subject: string, now: number): Promise<void> {
  const kind: Kind = subject === "owner" ? "owner" : "shared", start = now-60_000;
  const results = await db.batch([
    db.prepare("DELETE FROM auth_rate_limits WHERE window_start<=?").bind(start),
    db.prepare("DELETE FROM auth_sessions WHERE expires_at<=?").bind(now),
    db.prepare("INSERT INTO auth_rate_limits(key,window_start,attempts) VALUES (?,?,1) ON CONFLICT(key) DO UPDATE SET attempts=CASE WHEN window_start<=? THEN 1 ELSE attempts+1 END,window_start=CASE WHEN window_start<=? THEN excluded.window_start ELSE window_start END").bind(`attempt:${kind}`,now,start,start),
    db.prepare("SELECT attempts FROM auth_rate_limits WHERE key=?").bind(`attempt:${kind}`),
  ]);
  const attempts=Number((results[3].results[0] as {attempts?:number}|undefined)?.attempts??Infinity);
  if (attempts>(kind==="owner"?20:60)) throw new AuthError("rate_limited","Too many sign-in attempts. Try again shortly.",429);
}
export function observerName(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 80 || /[\u0000-\u001f\u007f]/.test(value)) throw new AuthError("invalid_name","Enter your name using 1–80 characters.",400);
  return value.trim();
}
export async function login(db: SqlDatabase, config: PortalConfig|null, password: string, options: {kind?:Kind;name?:unknown;existingToken?:string|null;now?:number}={}): Promise<{token:string;user:AuthUser}> {
  const kind=options.kind||"shared", now=options.now??Date.now();
  const displayName = kind === "owner" ? "Owner" : observerName(options.name);
  if (!config) throw unavailable();
  await rateAuthAttempt(db,kind,now);
  if (typeof password!=="string" || !password || password.length>512) throw invalid();
  const portal=await ensurePortalCredentials(db,config,now);
  if (!await verifyPassword(password,kind==="owner"?portal.owner_hash:portal.shared_hash)) throw invalid();
  const previous=await authenticateSession(db,config,options.existingToken,now);
  const id=kind==="owner"?portal.owner_id:previous&&!previous.isOwner?previous.userId:`observer_${randomUUID()}`;
  const email=kind==="owner"?OWNER_EMAIL:`${id}@portal.invalid`;
  const marker=`portal:${kind}`, version=kind==="owner"?portal.owner_version:portal.shared_version, hash=kind==="owner"?portal.owner_hash:portal.shared_hash;
  const token=randomToken(), current=`EXISTS(SELECT 1 FROM portal_auth WHERE id='primary' AND ${kind==="owner"?"owner_hash":"shared_hash"}=? AND ${kind==="owner"?"owner_version":"shared_version"}=?)`;
  const statements=[
    db.prepare(`INSERT INTO auth_accounts(id,email,display_name,password_hash,created_at) SELECT ?,?,?,?,? WHERE ${current} ON CONFLICT(id) DO UPDATE SET email=excluded.email,display_name=excluded.display_name,password_hash=excluded.password_hash`).bind(id,email,displayName,marker,now,hash,version),
    ...(kind==="shared"?[db.prepare(`INSERT INTO members(email,user_id,name,role,invited_at) SELECT ?,?,?,'operator',? WHERE ${current} ON CONFLICT(email) DO UPDATE SET user_id=excluded.user_id,name=excluded.name,role='operator',invited_at=excluded.invited_at`).bind(email,id,displayName,now,hash,version)]:[]),
    ...(kind==="shared"?[
      db.prepare(`UPDATE observatory SET holder_name=? WHERE id='primary' AND holder_id=? AND ${current}`).bind(displayName,id,hash,version),
      db.prepare(`UPDATE queue SET name=? WHERE user_id=? AND ${current}`).bind(displayName,id,hash,version),
      db.prepare(`UPDATE runs SET requested_by=? WHERE requested_by_id=? AND state NOT IN ('completed','stopped') AND ${current}`).bind(displayName,id,hash,version),
    ]:[]),
    db.prepare(`INSERT INTO auth_sessions(token_hash,user_id,credential_digest,grant_version,expires_at) SELECT ?,?,?,?,? WHERE ${current}`).bind(tokenHash(token),id,digestFor(portal,kind),version,now+SESSION_MS,hash,version),
    ...(kind==="owner"?[db.prepare("UPDATE portal_auth SET migration_closed_at=coalesce(migration_closed_at,?) WHERE id='primary' AND owner_hash=? AND owner_version=?").bind(now,hash,version)]:[]),
    ...(options.existingToken?[db.prepare(`DELETE FROM auth_sessions WHERE token_hash=? AND ${current}`).bind(tokenHash(options.existingToken),hash,version)]:[]),
  ];
  const results=await db.batch(statements);
  if (results[kind==="shared"?5:1].meta.changes!==1) throw invalid();
  return {token,user:userFor({id,email,display_name:displayName},kind==="owner")};
}
export async function authenticateSession(db: SqlDatabase, config: PortalConfig|null, token: string|null|undefined, now=Date.now()): Promise<AuthUser|null> {
  if (!config || !token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const portal=await recordFor(db); if (!portal) return null; checkedRecord(config,portal);
  const row=await db.prepare("SELECT a.id,a.email,a.display_name,a.password_hash,s.credential_digest,s.grant_version,s.expires_at FROM auth_sessions s JOIN auth_accounts a ON a.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?").bind(tokenHash(token),now).first<SessionRow>();
  if (!row) return null;
  const owner=row.password_hash==="portal:owner"&&row.id===portal.owner_id&&row.email===OWNER_EMAIL;
  if (!owner&&(row.password_hash!=="portal:shared"||!/^observer_[0-9a-f-]+@portal\.invalid$/.test(row.email))) return null;
  const kind=owner?"owner":"shared";
  if (row.credential_digest!==digestFor(portal,kind)||row.grant_version!==(owner?portal.owner_version:portal.shared_version)) return null;
  if (!owner&&!await db.prepare("SELECT 1 AS allowed FROM members WHERE email=? AND user_id=? AND role='operator'").bind(row.email,row.id).first()) return null;
  return userFor(row,owner);
}
/** No legacy session can access the ordinary portal; exact owner recovery is isolated here. */
export async function authenticateRecoveryOwner(db: SqlDatabase, config: PortalConfig|null, token: string|null|undefined, now=Date.now()): Promise<AuthUser|null> {
  if (!config||!token||!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const current=await authenticateSession(db,config,token,now); if (current) return current.isOwner?current:null;
  const legacy=config.legacyOwner; if (!legacy) return null;
  const portal=await ensurePortalCredentials(db,config,now);
  if (portal.migration_closed_at!==null||portal.owner_id!==ownerUserId(legacy)) return null;
  const row=await db.prepare("SELECT a.id,a.email,a.display_name,a.password_hash,s.credential_digest,s.grant_version,s.expires_at FROM auth_sessions s JOIN auth_accounts a ON a.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?").bind(tokenHash(token),now).first<SessionRow>();
  if (!row||row.id!==portal.owner_id||row.email!==legacy.email||row.credential_digest!==tokenHash(ownerCredential(legacy))||row.password_hash!==ownerCredential(legacy)||row.expires_at-SESSION_MS>portal.created_at) return null;
  return userFor(row,true);
}
export async function revealPortalCredentials(db: SqlDatabase, config: PortalConfig|null, token: string|null|undefined, now=Date.now()): Promise<PortalPasswords> {
  if (!await authenticateRecoveryOwner(db,config,token,now)) throw new AuthError("forbidden","Owner access is required to view portal passwords.",403);
  const row=await ensurePortalCredentials(db,config,now);
  if (!await authenticateRecoveryOwner(db,config,token,now)) throw new AuthError("forbidden","Owner access is required to view portal passwords.",403);
  try { return decryptPortalCredentials(config!,row); } catch { throw unavailable(); }
}
export async function logout(db: SqlDatabase, token: string|null|undefined): Promise<void> {
  if (token) await db.prepare("DELETE FROM auth_sessions WHERE token_hash=?").bind(tokenHash(token)).run();
}
/** Explicit rotation cannot remove a controller while a physical outcome is unresolved. */
export async function rotatePortalPassword(db: SqlDatabase, config: PortalConfig|null, token: string, kind: Kind, now=Date.now()): Promise<PortalPasswords> {
  return changePortalPassword(db,config,token,kind,newPortalPassword(),now);
}
export async function setSharedPassword(db: SqlDatabase, config: PortalConfig|null, token: string, password: string, now=Date.now()): Promise<PortalPasswords> {
  validateSharedPassword(password);
  return changePortalPassword(db,config,token,"shared",password,now);
}
async function changePortalPassword(db: SqlDatabase, config: PortalConfig|null, token: string, kind: Kind, password: string, now: number): Promise<PortalPasswords> {
  const owner=await authenticateSession(db,config,token,now);
  if (!owner?.isOwner) throw new AuthError("forbidden","Only the owner can rotate portal passwords.",403);
  const row = await ensurePortalCredentials(db,config,now);
  return commitPasswordChange(db, config!, row, kind, password, now, { token, userId: owner.userId });
}

function validateSharedPassword(password: string): void {
  if (typeof password !== "string" || password.length < 8 || password.length > 512) {
    throw new AuthError("invalid_password", "Choose a shared password between 8 and 512 characters.", 400);
  }
}

/** For host administrators with access to the private database and its recovery key. Never expose as an HTTP handler. */
export async function setHostSharedPassword(db: SqlDatabase, config: PortalConfig | null, password: string, now = Date.now()): Promise<"updated" | "unchanged"> {
  validateSharedPassword(password);
  if (!config) throw unavailable();
  const record = await recordFor(db);
  const observatory = await db.prepare("SELECT owner_id FROM observatory WHERE id='primary'").first<{ owner_id: string }>();
  if (!record || !observatory || observatory.owner_id !== record.owner_id) throw unavailable();
  const pair = passwordsForRecord(config, record);
  if (pair.sharedPassword === password && await verifyPassword(password, record.shared_hash)) return "unchanged";
  await commitPasswordChange(db, config, record, "shared", password, now, null);
  return "updated";
}

// Both callers use the same compare-and-swap, active-run guard and session/lease fencing.
// For a browser request the owner session must still be valid inside the transaction.
async function commitPasswordChange(db: SqlDatabase, config: PortalConfig, row: PortalRecord, kind: Kind, password: string, now: number, ownerSession: { token: string; userId: string } | null): Promise<PortalPasswords> {
  const pair = decryptPortalCredentials(config, row);
  const next={...pair,[kind==="shared"?"sharedPassword":"ownerPassword"]:password};
  const hash=await hashPassword(kind==="shared"?next.sharedPassword:next.ownerPassword,kind==="shared"?8:12), cipher=encryptPortalCredentials(config,row.owner_id,next);
  const safe=kind==="shared"?"AND NOT EXISTS(SELECT 1 FROM runs WHERE mode='live' AND state NOT IN ('completed','stopped'))":"";
  const field=kind==="shared"?"shared":"owner", oldVersion=kind==="shared"?row.shared_version:row.owner_version;
  const changed=`EXISTS(SELECT 1 FROM portal_auth WHERE id='primary' AND ${field}_hash=? AND ${field}_version=?)`;
  const activeOwner = ownerSession ? "AND EXISTS(SELECT 1 FROM auth_sessions WHERE token_hash=? AND user_id=? AND credential_digest=? AND expires_at>?)" : "";
  const ownerBindings = ownerSession ? [tokenHash(ownerSession.token), ownerSession.userId, digestFor(row,"owner"), now] : [];
  const updates = [
    db.prepare(`UPDATE portal_auth SET ${field}_hash=?, ${field}_version=${field}_version+1,
      recovery_ciphertext=?, migration_closed_at=coalesce(migration_closed_at,?)
      WHERE id='primary' AND owner_id=(SELECT owner_id FROM observatory WHERE id='primary')
      AND owner_hash=? AND owner_version=? AND shared_hash=? AND shared_version=? ${activeOwner} ${safe}`)
      .bind(hash, cipher, ownerSession ? now : null, row.owner_hash, row.owner_version,
        row.shared_hash, row.shared_version, ...ownerBindings),
  ];
  if (kind==="shared") updates.push(
    db.prepare(`DELETE FROM queue WHERE user_id IN (SELECT id FROM auth_accounts WHERE password_hash='portal:shared') AND ${changed}`).bind(hash,oldVersion+1),
    db.prepare(`UPDATE observatory SET holder_id=NULL,holder_name=NULL,lease_expires=NULL,generation=generation+1 WHERE id='primary' AND active_run_id IS NULL AND holder_id IN (SELECT id FROM auth_accounts WHERE password_hash='portal:shared') AND ${changed}`).bind(hash,oldVersion+1),
    db.prepare(`DELETE FROM members WHERE user_id IN (SELECT id FROM auth_accounts WHERE password_hash='portal:shared') AND ${changed}`).bind(hash,oldVersion+1),
  );
  updates.push(db.prepare(`DELETE FROM auth_sessions WHERE user_id IN (SELECT id FROM auth_accounts WHERE password_hash=?) AND ${changed}`).bind(`portal:${kind}`,hash,oldVersion+1));
  const results=await db.batch(updates);
  if (results[0].meta.changes!==1) throw new AuthError("rotation_blocked","Confirm that observing has stopped, then retry password rotation.",409);
  return next;
}
