import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteDatabase } from "../db/sqlite.ts";
import { ownerCredential, ownerUserId, portalConfig, type OwnerConfig, type PortalConfig } from "../lib/auth/config.ts";
import { AuthError, authenticateRecoveryOwner, authenticateSession, ensurePortalCredentials, login, logout, rateAuthAttempt, revealPortalCredentials, rotatePortalPassword, setSharedPassword, SESSION_MS } from "../lib/auth/core.ts";
import { decryptPortalCredentials } from "../lib/auth/credentials.ts";
import { assertPrivateAuthRead, attachSession, authBody, cookieName, sessionTokenFromCookie } from "../lib/auth/http.ts";
import { hashPassword, randomToken, tokenHash, verifyPassword } from "../lib/auth/password.ts";
import { acquireControl, enqueueObserver, stopOrRelease } from "../lib/observatory/store.ts";

const now=1_800_000_000_000;
const legacy: OwnerConfig={email:"private-provider@example.test",mode:"seestar",sessionVersion:"1"};
const config: PortalConfig={encryptionKey:"synthetic-private-portal-encryption-key-64-characters-for-tests-only",legacyOwner:legacy};
const code=(expected:string)=>(error:unknown)=>error instanceof AuthError&&error.code===expected;
async function fixture() {
  const db=new SqliteDatabase(":memory:"), row=await ensurePortalCredentials(db,config,now);
  return {db,row,pair:decryptPortalCredentials(config,row)};
}
async function legacySession(db:SqliteDatabase,userId=ownerUserId(legacy),email=legacy.email,issuedAt=now-1000) {
  const token=randomToken(), marker=ownerCredential(legacy);
  await db.prepare("INSERT INTO auth_accounts(id,email,display_name,password_hash,created_at) VALUES (?,?,?, ?,?)").bind(userId,email,"Legacy owner",marker,issuedAt).run();
  await db.prepare("INSERT INTO auth_sessions(token_hash,user_id,credential_digest,grant_version,expires_at) VALUES (?,?,?,0,?)").bind(tokenHash(token),userId,tokenHash(marker),issuedAt+SESSION_MS).run();
  return token;
}

test("portal configuration requires an independent private key and scrypt rejects malformed cost/passwords",async()=>{
  assert.equal(portalConfig({}),null);
  assert.equal(portalConfig({GATEWAY_TOKEN:"short"}),null);
  assert.equal(portalConfig({PORTAL_AUTH_KEY:config.encryptionKey})?.encryptionKey,config.encryptionKey);
  const hash=await hashPassword("Synthetic password for hashing");
  assert.equal(await verifyPassword("Synthetic password for hashing",hash),true);
  assert.equal(await verifyPassword("wrong",hash),false);
  assert.equal(await verifyPassword("Synthetic password for hashing",hash.replace("16384","99999999")),false);
  await assert.rejects(hashPassword("short"));
});
test("fresh provisioning seeds stable private ownership before the first shared visitor without granting ownership",async()=>{
  const {db,row,pair}=await fixture();
  try {
    const state=await db.prepare("SELECT owner_id,owner_email,roof_status FROM observatory").first<{owner_id:string;owner_email:string;roof_status:string}>();
    assert.deepEqual({...state},{owner_id:ownerUserId(legacy),owner_email:"owner@portal.invalid",roof_status:"unknown"});
    assert.notEqual(pair.sharedPassword,pair.ownerPassword);
    const first=await login(db,config,pair.sharedPassword,{name:"Test observer",now});
    assert.equal(first.user.isOwner,false); assert.notEqual(first.user.userId,row.owner_id);
    assert.match(first.user.email,/@portal\.invalid$/);
    const member=await db.prepare("SELECT role,user_id FROM members WHERE email=?").bind(first.user.email).first<{role:string;user_id:string}>();
    assert.deepEqual({...member},{role:"operator",user_id:first.user.userId});
    assert.equal(JSON.stringify(first.user).includes(legacy.email),false);
  } finally {db.close();}
});
test("provisioned secrets persist across restart as hashes and authenticated ciphertext, never plaintext",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"portal-auth-")),path=join(dir,"db.sqlite");
  let db=new SqliteDatabase(path);
  try {
    const row=await ensurePortalCredentials(db,config,now),pair=decryptPortalCredentials(config,row);
    assert.equal(await verifyPassword(pair.sharedPassword,row.shared_hash),true);
    assert.equal(await verifyPassword(pair.ownerPassword,row.owner_hash),true);
    assert.equal(JSON.stringify(row).includes(pair.sharedPassword),false); assert.equal(JSON.stringify(row).includes(pair.ownerPassword),false);
    db.close(); db=new SqliteDatabase(path);
    assert.deepEqual(await ensurePortalCredentials(db,config,now+1000),row);
    assert.deepEqual(decryptPortalCredentials(config,row),pair);
    await assert.rejects(ensurePortalCredentials(db,{...config,encryptionKey:"different-private-key-for-recovery-must-fail-closed"},now),code("portal_unavailable"));
    assert.deepEqual(await ensurePortalCredentials(db,config,now),row);
  } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});
test("concurrent first use on two database handles creates only one durable credential pair",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"portal-race-")),path=join(dir,"db.sqlite"),a=new SqliteDatabase(path),b=new SqliteDatabase(path);
  try {
    const rows=await Promise.all([ensurePortalCredentials(a,config,now),ensurePortalCredentials(b,config,now)]);
    assert.deepEqual(rows[0],rows[1]);
    assert.equal((await a.prepare("SELECT count(*) AS n FROM portal_auth").first<{n:number}>())?.n,1);
    assert.equal((await a.prepare("SELECT owner_id FROM observatory").first<{owner_id:string}>())?.owner_id,rows[0].owner_id);
  } finally {a.close();b.close();rmSync(dir,{recursive:true,force:true});}
});
test("named shared browsers have different identities and cannot release another browser's fenced lease",async()=>{
  const {db,pair}=await fixture();
  try {
    const a=await login(db,config,pair.sharedPassword,{name:" Alice ",now}),b=await login(db,config,pair.sharedPassword,{name:"Bob",now});
    assert.equal(a.user.fullName,"Alice"); assert.equal(b.user.fullName,"Bob");
    assert.notEqual(a.user.userId,b.user.userId); assert.notEqual(a.user.email,b.user.email);
    const attempt=(u:typeof a.user)=>({userId:u.userId,email:u.email,name:u.fullName,now,expiresAt:now+1800000,generation:0,takeover:false,simulator:true});
    const outcomes=await Promise.all([acquireControl(db,attempt(a.user)),acquireControl(db,attempt(b.user))]);
    assert.equal(outcomes.filter(Boolean).length,1);
    const winner=outcomes[0]?a:b,other=outcomes[0]?b:a;
    assert.equal(await stopOrRelease(db,{userId:other.user.userId,email:other.user.email,generation:1,now,release:true}),false);
    assert.equal((await db.prepare("SELECT holder_id FROM observatory").first<{holder_id:string}>())?.holder_id,winner.user.userId);
    assert.equal(await enqueueObserver(db,{userId:other.user.userId,email:other.user.email,name:other.user.fullName,now}),true);
  } finally {db.close();}
});
test("signing in again within the same browser retains its principal while rotating the opaque token",async()=>{
  const {db,pair}=await fixture();
  try {
    const a=await login(db,config,pair.sharedPassword,{name:"Test observer",now}),b=await login(db,config,pair.sharedPassword,{name:"Test observer",now,existingToken:a.token});
    assert.equal(a.user.userId,b.user.userId); assert.notEqual(a.token,b.token);
    assert.equal(await authenticateSession(db,config,a.token,now),null); assert.ok(await authenticateSession(db,config,b.token,now));
    const stored=await db.prepare("SELECT token_hash FROM auth_sessions").first<{token_hash:string}>();
    assert.equal(stored?.token_hash,tokenHash(b.token)); assert.notEqual(stored?.token_hash,b.token);
  } finally {db.close();}
});
test("owner password is distinct, preserves the saved owner ID and is required for secret recovery",async()=>{
  const db=new SqliteDatabase(":memory:");
  try {
    await db.prepare("INSERT INTO observatory(id,owner_id,owner_email,generation,roof_status,roof_updated_at) VALUES ('primary','saved-owner','old@example.test',7,'closed',?)").bind(now).run();
    const row=await ensurePortalCredentials(db,config,now),pair=decryptPortalCredentials(config,row);
    const guest=await login(db,config,pair.sharedPassword,{name:"Test observer",now});
    await assert.rejects(login(db,config,pair.sharedPassword,{kind:"owner",now}),code("invalid_credentials"));
    await assert.rejects(revealPortalCredentials(db,config,guest.token,now),code("forbidden"));
    await assert.rejects(rotatePortalPassword(db,config,guest.token,"shared",now),code("forbidden"));
    const owner=await login(db,config,pair.ownerPassword,{kind:"owner",now});
    assert.equal(owner.user.userId,"saved-owner"); assert.equal(owner.user.email,"owner@portal.invalid");
    assert.deepEqual(await revealPortalCredentials(db,config,owner.token,now),pair);
    assert.equal((await db.prepare("SELECT generation FROM observatory").first<{generation:number}>())?.generation,7);
  } finally {db.close();}
});
test("legacy owner cookie is recovery-only, makes no provider request and closes permanently on new owner login",async()=>{
  const db=new SqliteDatabase(":memory:"),original=globalThis.fetch; let calls=0;
  globalThis.fetch=async()=>{calls++;throw new Error("Provider must never be used by portal authentication");};
  try {
    const old=await legacySession(db),row=await ensurePortalCredentials(db,config,now),pair=decryptPortalCredentials(config,row);
    assert.equal(await authenticateSession(db,config,old,now),null);
    assert.equal((await authenticateRecoveryOwner(db,config,old,now))?.email,"owner@portal.invalid");
    assert.deepEqual(await revealPortalCredentials(db,config,old,now),pair);
    await assert.rejects(login(db,config,"An old telescope password",{kind:"owner",now}),code("invalid_credentials"));
    const owner=await login(db,config,pair.ownerPassword,{kind:"owner",now});
    assert.equal(await authenticateRecoveryOwner(db,config,old,now),null);
    const rotated=await rotatePortalPassword(db,config,owner.token,"owner",now+1);
    await assert.rejects(revealPortalCredentials(db,config,old,now+1),code("forbidden"));
    assert.equal(calls,0); assert.notEqual(rotated.ownerPassword,pair.ownerPassword);
    assert.ok((await db.prepare("SELECT migration_closed_at FROM portal_auth").first<{migration_closed_at:number}>())?.migration_closed_at);
  } finally {globalThis.fetch=original;db.close();}
});
test("old guest cookies and post-provisioning legacy sessions cannot bypass the shared gate",async()=>{
  const {db}=await fixture();
  try {
    const guest=await legacySession(db,"old-guest","guest@example.test");
    assert.equal(await authenticateSession(db,config,guest,now),null); assert.equal(await authenticateRecoveryOwner(db,config,guest,now),null);
    const late=await legacySession(db,ownerUserId(legacy),legacy.email,now+1);
    assert.equal(await authenticateRecoveryOwner(db,config,late,now+2),null);
  } finally {db.close();}
});
test("sessions expire, logout works, and revoked membership cannot retain operator access",async()=>{
  const {db,pair}=await fixture();
  try {
    const a=await login(db,config,pair.sharedPassword,{name:"Test observer",now});
    assert.equal(await authenticateSession(db,config,a.token,now+SESSION_MS),null);
    await db.prepare("UPDATE members SET role='viewer' WHERE user_id=?").bind(a.user.userId).run();
    assert.equal(await authenticateSession(db,config,a.token,now),null);
    const b=await login(db,config,pair.sharedPassword,{name:"Test observer",now}); await logout(db,b.token);
    assert.equal(await authenticateSession(db,config,b.token,now),null);
    assert.equal(await authenticateSession(db,config,"forged",now),null);
  } finally {db.close();}
});
test("legitimate friends and eight bad guesses cannot cause a fifteen-minute shared lockout",async()=>{
  const {db,pair}=await fixture();
  try {
    for(let i=0;i<10;i++) assert.equal((await login(db,config,pair.sharedPassword,{name:"Test observer",now})).user.isOwner,false);
    for(let i=0;i<8;i++) await assert.rejects(login(db,config,"wrong shared password",{name:"Test observer",now}),code("invalid_credentials"));
    assert.ok(await login(db,config,pair.sharedPassword,{name:"Test observer",now}));
    assert.equal((await login(db,config,pair.ownerPassword,{kind:"owner",now})).user.isOwner,true);
    assert.ok(await login(db,config,pair.sharedPassword,{name:"Test observer",now:now+60_000}));
    for(let i=0;i<20;i++) await rateAuthAttempt(db,"owner",now);
    await assert.rejects(login(db,config,pair.ownerPassword,{kind:"owner",now}),code("rate_limited"));
  } finally {db.close();}
});
test("pre-hash rate limits use a fixed bounded set of buckets",async()=>{
  const {db,pair}=await fixture();
  try {
    for(let i=0;i<60;i++) await rateAuthAttempt(db,`attacker-chosen-${i}`,now);
    await assert.rejects(login(db,config,pair.sharedPassword,{name:"Test observer",now}),code("rate_limited"));
    assert.equal((await db.prepare("SELECT count(*) AS n FROM auth_rate_limits").first<{n:number}>())?.n,1);
    assert.ok(await login(db,config,pair.sharedPassword,{name:"Test observer",now:now+60_000}));
  } finally {db.close();}
});
test("shared password rotation revokes shared sessions and fences an idle lease while preserving owner access",async()=>{
  const {db,pair}=await fixture();
  try {
    const owner=await login(db,config,pair.ownerPassword,{kind:"owner",now}),guest=await login(db,config,pair.sharedPassword,{name:"Test observer",now});
    await acquireControl(db,{userId:guest.user.userId,email:guest.user.email,name:guest.user.fullName,now,expiresAt:now+1800000,generation:0,takeover:false,simulator:true});
    const next=await rotatePortalPassword(db,config,owner.token,"shared",now);
    assert.equal(next.ownerPassword,pair.ownerPassword); assert.notEqual(next.sharedPassword,pair.sharedPassword);
    assert.equal(await authenticateSession(db,config,guest.token,now),null); assert.ok(await authenticateSession(db,config,owner.token,now));
    assert.deepEqual({...await db.prepare("SELECT holder_id,generation FROM observatory").first()},{holder_id:null,generation:2});
    await assert.rejects(login(db,config,pair.sharedPassword,{name:"Test observer",now}),code("invalid_credentials"));
    assert.ok(await login(db,config,next.sharedPassword,{name:"Test observer",now}));
  } finally {db.close();}
});
test("rotation cannot abandon unresolved real observing work",async()=>{
  const {db,pair}=await fixture();
  try {
    const owner=await login(db,config,pair.ownerPassword,{kind:"owner",now});
    await db.prepare("INSERT INTO runs(id,target_id,requested_by_id,requested_by,state,mode,started_at,ends_at,duration_minutes,generation) VALUES ('unknown','m31','observer','Observer','unknown','live',?,?,5,1)").bind(now,now+300000).run();
    await assert.rejects(rotatePortalPassword(db,config,owner.token,"shared",now),code("rotation_blocked"));
    assert.deepEqual(await revealPortalCredentials(db,config,owner.token,now),pair);
  } finally {db.close();}
});
test("mixed owner/shared rotations cannot overwrite recovery with a stale password pair",async()=>{
  const {db,pair}=await fixture();
  try {
    const owner=await login(db,config,pair.ownerPassword,{kind:"owner",now});
    const results=await Promise.allSettled([rotatePortalPassword(db,config,owner.token,"shared",now),rotatePortalPassword(db,config,owner.token,"owner",now)]);
    assert.equal(results.filter(x=>x.status==="fulfilled").length,1);
    const row=await ensurePortalCredentials(db,config,now),actual=decryptPortalCredentials(config,row);
    assert.equal(await verifyPassword(actual.sharedPassword,row.shared_hash),true); assert.equal(await verifyPassword(actual.ownerPassword,row.owner_hash),true);
    const winner=results.find(x=>x.status==="fulfilled"); if(winner?.status==="fulfilled") assert.deepEqual(actual,winner.value);
  } finally {db.close();}
});
test("ciphertext tampering and owner-context changes fail closed without silently resetting hashes",async()=>{
  const {db,row}=await fixture();
  try {
    const parts=row.recovery_ciphertext.split("."); parts[3]=(parts[3][0]==="A"?"B":"A")+parts[3].slice(1);
    await db.prepare("UPDATE portal_auth SET recovery_ciphertext=?").bind(parts.join(".")).run();
    await assert.rejects(ensurePortalCredentials(db,config,now),code("portal_unavailable"));
    assert.equal((await db.prepare("SELECT shared_hash FROM portal_auth").first<{shared_hash:string}>())?.shared_hash,row.shared_hash);
    assert.throws(()=>decryptPortalCredentials(config,{...row,owner_id:"another-owner"}));
  } finally {db.close();}
});
test("secret reads require same-origin script fetches and sign-in mutations reject cross-origin JSON",async()=>{
  const old=process.env.APP_ORIGIN; process.env.APP_ORIGIN="https://scope.example";
  try {
    assertPrivateAuthRead(new Request("https://scope.example/api/auth/portal-credentials",{headers:{"sec-fetch-site":"same-origin"}}));
    assertPrivateAuthRead(new Request("http://127.0.0.1:3456/api/auth/portal-credentials",{headers:{origin:"https://scope.example","sec-fetch-site":"same-origin"}}));
    assert.throws(()=>assertPrivateAuthRead(new Request("https://scope.example/api/auth/portal-credentials",{headers:{origin:"https://evil.example","sec-fetch-site":"cross-site"}})),code("origin_rejected"));
    assert.throws(()=>assertPrivateAuthRead(new Request("https://scope.example/api/auth/portal-credentials")),code("origin_rejected"));
    await assert.rejects(authBody(new Request("https://scope.example/api/auth/login",{method:"POST",headers:{origin:"https://evil.example","content-type":"application/json"},body:'{"password":"anything"}'})));
  } finally {if(old===undefined)delete process.env.APP_ORIGIN;else process.env.APP_ORIGIN=old;}
});
test("forged platform headers cannot create sessions and production cookies remain host-only secure",()=>{
  const forged=new Request("https://scope.example",{headers:{"oai-authenticated-user-id":"owner","oai-authenticated-user-email":legacy.email}});
  assert.equal(sessionTokenFromCookie(forged.headers.get("cookie"),true),null);
  const token=randomToken(); assert.equal(sessionTokenFromCookie(`seestar_session=${token}`,true),null); assert.equal(sessionTokenFromCookie(`__Host-seestar_session=${token}`,true),token);
  const before=process.env.NODE_ENV; Object.assign(process.env,{NODE_ENV:"production"});
  try {const value=attachSession(new Response(),token).headers.get("set-cookie")!;assert.equal(cookieName(),"__Host-seestar_session");assert.match(value,/HttpOnly/);assert.match(value,/Secure/);assert.match(value,/SameSite=Lax/);assert.match(value,/Path=\//);assert.doesNotMatch(value,/Domain=/);}
  finally {if(before===undefined)Reflect.deleteProperty(process.env,"NODE_ENV");else Object.assign(process.env,{NODE_ENV:before});}
});

test("shared entry requires a trimmed bounded person name before creating a principal",async()=>{
  const {db,pair}=await fixture();
  try {
    for (const name of [undefined,"","   ","x".repeat(81),"name\nline",42]) await assert.rejects(login(db,config,pair.sharedPassword,{name,now}),code("invalid_name"));
    assert.equal((await db.prepare("SELECT count(*) AS n FROM auth_accounts").first<{n:number}>())?.n,0);
    const named=await login(db,config,pair.sharedPassword,{name:"  Ada Lovelace  ",now});
    assert.equal(named.user.fullName,"Ada Lovelace");
  } finally {db.close();}
});
test("same-browser name change preserves an unknown physical job and only renames that principal's control records",async()=>{
  const {db,pair}=await fixture();
  try {
    const first=await login(db,config,pair.sharedPassword,{name:"First name",now}),other=await login(db,config,pair.sharedPassword,{name:"Other person",now});
    await acquireControl(db,{userId:first.user.userId,email:first.user.email,name:first.user.fullName,now,expiresAt:now+1800000,generation:0,takeover:false,simulator:true});
    await db.prepare("INSERT INTO queue(user_id,name,joined_at) VALUES (?,?,?)").bind(first.user.userId,"First name",now).run();
    await db.prepare("INSERT INTO queue(user_id,name,joined_at) VALUES (?,?,?)").bind(other.user.userId,"Other person",now+1).run();
    await db.prepare("INSERT INTO runs(id,target_id,requested_by_id,requested_by,state,mode,started_at,ends_at,duration_minutes,generation) VALUES ('unknown-owned','m31',?,?,'unknown','live',?,?,5,1)").bind(first.user.userId,"First name",now,now+300000).run();
    await db.prepare("UPDATE observatory SET active_run_id='unknown-owned'").run();
    const renamed=await login(db,config,pair.sharedPassword,{name:"Actual person",existingToken:first.token,now});
    assert.equal(renamed.user.userId,first.user.userId); assert.equal(renamed.user.fullName,"Actual person");
    assert.deepEqual({...await db.prepare("SELECT holder_id,holder_name,generation,active_run_id FROM observatory").first()},{holder_id:first.user.userId,holder_name:"Actual person",generation:1,active_run_id:"unknown-owned"});
    assert.deepEqual({...await db.prepare("SELECT state,requested_by FROM runs WHERE id='unknown-owned'").first()},{state:"unknown",requested_by:"Actual person"});
    assert.equal((await db.prepare("SELECT name FROM queue WHERE user_id=?").bind(first.user.userId).first<{name:string}>())?.name,"Actual person");
    assert.equal((await db.prepare("SELECT name FROM queue WHERE user_id=?").bind(other.user.userId).first<{name:string}>())?.name,"Other person");
  } finally {db.close();}
});
test("an owner can choose a nine-character shared password without weakening owner recovery or exposing plaintext",async()=>{
  const {db,pair}=await fixture();
  try {
    const owner=await login(db,config,pair.ownerPassword,{kind:"owner",now}),guest=await login(db,config,pair.sharedPassword,{name:"Guest",now});
    await assert.rejects(setSharedPassword(db,config,guest.token,"ambermoon",now),code("forbidden"));
    await assert.rejects(setSharedPassword(db,config,owner.token,"seven!!",now),code("invalid_password"));
    const next=await setSharedPassword(db,config,owner.token,"ambermoon",now);
    assert.equal(next.sharedPassword.length,9); assert.equal(next.ownerPassword,pair.ownerPassword);
    const row=await ensurePortalCredentials(db,config,now);
    assert.equal(JSON.stringify(row).includes(next.sharedPassword),false);
    assert.equal(await verifyPassword(next.sharedPassword,row.shared_hash),true);
    assert.deepEqual(await revealPortalCredentials(db,config,owner.token,now),next);
    assert.equal(await authenticateSession(db,config,guest.token,now),null);
    assert.ok(await login(db,config,next.sharedPassword,{name:"New guest",now}));
    assert.ok(await authenticateSession(db,config,owner.token,now));
  } finally {db.close();}
});
test("chosen shared password update is blocked by unknown physical work and shares the full-pair rotation CAS",async()=>{
  const {db,pair}=await fixture();
  try {
    const owner=await login(db,config,pair.ownerPassword,{kind:"owner",now});
    await db.prepare("INSERT INTO runs(id,target_id,requested_by_id,requested_by,state,mode,started_at,ends_at,duration_minutes,generation) VALUES ('physical','m31','observer','Observer','unknown','live',?,?,5,1)").bind(now,now+300000).run();
    await assert.rejects(setSharedPassword(db,config,owner.token,"ambermoon",now),code("rotation_blocked"));
    assert.deepEqual(await revealPortalCredentials(db,config,owner.token,now),pair);
    await db.prepare("UPDATE runs SET state='stopped',finished_at=? WHERE id='physical'").bind(now).run();
    const results=await Promise.allSettled([setSharedPassword(db,config,owner.token,"ambermoon",now),rotatePortalPassword(db,config,owner.token,"owner",now)]);
    assert.equal(results.filter(value=>value.status==="fulfilled").length,1);
    const row=await ensurePortalCredentials(db,config,now),actual=decryptPortalCredentials(config,row);
    assert.equal(await verifyPassword(actual.sharedPassword,row.shared_hash),true);
    assert.equal(await verifyPassword(actual.ownerPassword,row.owner_hash),true);
  } finally {db.close();}
});
