// Idle-time observing uses ONLY the normal authenticated application API.
// No native RPC, owner takeover, movement retry or roof operation is allowed.
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { SqliteDatabase } from "../db/sqlite.ts";
import { portalConfig } from "../lib/auth/config.ts";
import { decryptPortalCredentials } from "../lib/auth/credentials.ts";
import { pendingVotes, ensureNightlyState, NIGHTLY_CAPTURE_MINUTES, NIGHTLY_IDLE_MS, NIGHTLY_NAME } from "../lib/observatory/nightly.ts";
import { currentPlanSlot, planCaptureMinutes, planNight } from "../lib/observatory/autoplan-schedule.ts";
import { acceptanceHttp } from "./hardware-acceptance.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TERMINAL = new Set(["completed","stopped"]);
const AUTOMATIC_CAPTURE_MINUTES = [NIGHTLY_CAPTURE_MINUTES, 15];
const LOCK_MS = 300_000;
const POLL_MS = 15_000;
const MAX_CAPTURES = 32;
const code = value => { throw new Error(value); };
const payloadFingerprint = payload => JSON.stringify(Object.entries(payload).filter(([key])=>key!=="idempotencyKey").sort(([a],[b])=>a.localeCompare(b)));

/** @param {Record<string,string|undefined>} environment */
export function nightlyConfig(environment = process.env) {
  if (environment.NIGHTLY_OBSERVING_ENABLED !== "true") return null;
  const port = Number(environment.PORT || "3000");
  const url = new URL(environment.APP_ORIGIN || "");
  if (environment.NODE_ENV !== "production" || !["simulator","live"].includes(environment.OBSERVATORY_MODE || "simulator") ||
    environment.OBSERVATORY_MODE === "live" && environment.LIVE_CONTROL_ENABLED !== "true" ||
    !UUID.test(environment.NIGHTLY_OBSERVING_ACTIVATION_ID || "") || !isAbsolute(environment.DB_PATH || "") ||
    !portalConfig(environment) || url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
    !Number.isSafeInteger(port) || port<1 || port>65535) code("configuration_invalid");
  return { activationId:environment.NIGHTLY_OBSERVING_ACTIVATION_ID, port, origin:url.origin,
    filename:environment.DB_PATH, mode:environment.OBSERVATORY_MODE || "simulator", credentials:portalConfig(environment) };
}

// Observing nights run across midnight. Noon is safely outside this night-only
// planner, including daylight-saving changes at the Starfront site.
export function observingNight(now) { return planNight(now); }

export function chooseNightlyCapture(targets, now, counts = {}, leaseEnd = Infinity) {
  const candidates = targets.filter(target => target.captureSupported !== false && target.type !== "Planet" &&
    Number.isFinite(target.altitudeDegrees) && target.altitudeDegrees >= 35)
    .sort((a,b)=>(counts[a.id]||0)-(counts[b.id]||0) || b.altitudeDegrees-a.altitudeDegrees || a.id.localeCompare(b.id));
  for (const target of candidates) {
    const durationMinutes = AUTOMATIC_CAPTURE_MINUTES.find(minutes =>
      (target.minimumMinutes || 0) <= minutes && now + (minutes + 1) * 60_000 <= leaseEnd &&
      target.observingWindows?.some(window => Date.parse(window.startsAt) <= now &&
        Date.parse(window.endsAt) >= now + (minutes + 2) * 60_000));
    if (durationMinutes) return {target, durationMinutes};
  }
  return null;
}

export class NightlyObserver {
  constructor({ db, config, http=acceptanceHttp, now=Date.now, output=value=>console.log(JSON.stringify(value)) }) {
    this.db=db; this.config=config; this.http=http; this.now=now; this.output=output; this.owner=randomUUID();
  }
  async initialize() {
    await ensureNightlyState(this.db);
    // A new administrator-recorded activation enables once. Restarting the
    // same activation never undoes an owner's pause or an unresolved outcome.
    await this.db.batch([
      this.db.prepare("UPDATE _seestar_nightly SET activation_id=?,enabled=1,human_activity_at=?,status='waiting',blocked_reason='' WHERE id='primary' AND activation_id IS NOT ?")
        .bind(this.config.activationId,this.now(),this.config.activationId),
      this.db.prepare("INSERT INTO audit(id,actor_id,actor,action,detail,created_at) SELECT ?,'system:nightly','Nightly autopilot','nightly_activation',?,? WHERE changes()=1")
        .bind(randomUUID(),`Administrator activated nightly observing: ${this.config.activationId}`,this.now()),
    ]);
  }
  row() { return this.db.raw.prepare("SELECT * FROM _seestar_nightly WHERE id='primary'").get(); }
  save(record, status, blockedReason="") {
    const result=this.db.raw.prepare("UPDATE _seestar_nightly SET record=?,status=?,blocked_reason=?,heartbeat_at=? WHERE id='primary' AND lock_owner=? AND lock_until>?")
      .run(JSON.stringify(record),status,blockedReason,this.now(),this.owner,this.now());
    if(result.changes!==1)code("worker_fenced");
  }
  block(record, reason) { this.save(record,"needs_attention",reason); return reason; }
  async request(path, record, body) {
    return this.http({port:this.config.port,path,body,limit:262144,timeoutMs:body===undefined?10000:65000,
      headers:{host:new URL(this.config.origin).host,origin:this.config.origin,"sec-fetch-site":"same-origin",
        ...(body===undefined?{}:{"content-type":"application/json"}),...(record.cookie?{cookie:record.cookie}:{})}});
  }
  json(response) {
    const result=JSON.parse(response.bytes.toString("utf8"));
    if(!result || typeof result!=="object" || Array.isArray(result))code("response_invalid");
    return result;
  }
  async state(record,targetId) {
    const response=await this.request(`/api/observatory${targetId?`?targetId=${encodeURIComponent(targetId)}`:""}`,record);
    if(response.status!==200)code("state_unavailable");
    const state=this.json(response), stamp=Date.parse(state.serverTime);
    if(state.mode!==this.config.mode || state.user?.id!==record.userId || state.user?.role!=="operator" ||
      !Number.isFinite(stamp) || stamp>this.now()+5000 || this.now()-stamp>30_000 || !Array.isArray(state.queue) || !Array.isArray(state.targets))code("state_unconfirmed");
    return state;
  }
  async selection(record,state) {
    const setting=this.db.raw.prepare("SELECT active,revision FROM _seestar_autoplan WHERE id='primary'").get();
    record.planRevision=setting.revision;record.planSelection=null;
    if(!setting.active) {
      const leaseEnd = state.lease ? Date.parse(state.lease.expiresAt) : Infinity;
      if(!this.safe(state))return null;
      const rows=await pendingVotes(this.db,this.config.mode,planNight(this.now()),record.userId).all();
      const ids=rows.results.slice(0,8).map(v=>v.id);
      const pool=new Map(state.targets.map(t=>[t.id,t]));
      const missing=ids.filter(id=>!pool.has(id));
      if(missing.length){
        // One catalog-only lookup for picks outside the compact status pool.
        const reply=await this.request("/api/observatory/explore?targets="+encodeURIComponent(missing.join(",")),record);
        if(reply.status===200){
          const targets=JSON.parse(reply.bytes.toString("utf8"));
          if(Array.isArray(targets))for(const t of targets)if(missing.includes(t.id))pool.set(t.id,t);
        }
      }
      for(const id of ids){
        const target=pool.get(id);
        const choice=target&&chooseNightlyCapture([target],this.now(),record.counts,leaseEnd);
        if(choice)return choice;
      }
      return chooseNightlyCapture(state.targets, this.now(), record.counts, leaseEnd);
    }
    const plan=JSON.parse(setting.active),slot=currentPlanSlot(plan,this.now());
    if(!slot)return null;
    // The public status pool is intentionally small. Request the imported
    // canonical target explicitly, then use its current calculated windows.
    const fresh=await this.state(record,slot.targetId);
    const target=fresh.targets.find(target=>target.id===slot.targetId);
    const durationMinutes=target && planCaptureMinutes(slot,target,this.now(),fresh.lease?.holderId===record.userId?Date.parse(fresh.lease.expiresAt):Infinity);
    if(!this.safe(fresh)||!durationMinutes)return null;
    record.planSelection={key:slot.key,targetId:slot.targetId,startsAt:slot.startsAt,endsAt:slot.endsAt};
    return {target,durationMinutes};
  }
  async login(record) {
    const portal=this.db.raw.prepare("SELECT * FROM portal_auth WHERE id='primary'").get();
    if(!portal || !portal.migration_closed_at)code("portal_not_ready");
    const {sharedPassword}=decryptPortalCredentials(this.config.credentials,portal);
    const response=await this.request("/api/auth/login",record,{name:NIGHTLY_NAME,password:sharedPassword});
    if(response.status!==200)code("authentication_unavailable");
    const cookie=response.headers["set-cookie"];
    const values=Array.isArray(cookie)?cookie:cookie?[cookie]:[];
    const session=values.map(value=>value.split(";")[0]).find(value=>/^__Host-seestar_session=[A-Za-z0-9_-]{43}$/.test(value));
    if(!session)code("authentication_unavailable");
    record.cookie=session;
    const fresh=await this.request("/api/observatory",record);
    if(fresh.status!==200)code("authentication_unavailable");
    const state=this.json(fresh);
    if(state.user?.role!=="operator" || !state.user.id || record.userId && record.userId!==state.user.id)code("identity_changed");
    record.userId=state.user.id; record.loginAt=this.now();
    // This binding is private server data. A browser choosing the same display
    // name cannot register itself as the worker or gain its privileges.
    this.db.raw.prepare("UPDATE _seestar_nightly SET operator_id=? WHERE id='primary' AND lock_owner=? AND lock_until>?")
      .run(record.userId,this.owner,this.now());
    this.save(record,"waiting");
  }
  safe(state) {
    const stamp=Date.parse(state.roof?.updatedAt);
    return state.roof?.status==="open" && Number.isFinite(stamp) && stamp<=this.now()+5000 && this.now()-stamp<=60_000;
  }
  unfinished() {
    return this.db.raw.prepare("SELECT id FROM runs WHERE mode='live' AND state NOT IN ('completed','stopped') LIMIT 1").get();
  }
  async action(record, action, fields={}) {
    if(record.pending)code("command_already_submitted");
    if(this.row().lock_owner!==this.owner || this.row().lock_until<=this.now())code("worker_fenced");
    const payload={action,...fields,idempotencyKey:randomUUID()};
    record.pending={payload,at:this.now()};
    // Commit intent before I/O. A crash or network timeout can only enter the
    // read-only reconciliation path; the physical request is never replayed.
    this.save(record,`${action}_pending`);
    try { await this.request("/api/observatory/action",record,payload); }
    catch { return this.block(record,"command_outcome_unknown"); }
    const command=this.db.raw.prepare("SELECT status FROM commands WHERE id=? AND user_id=? AND fingerprint=?").get(payload.idempotencyKey,record.userId,payloadFingerprint(payload));
    if(!command || !["done","failed"].includes(command.status))return this.block(record,"command_outcome_unknown");
    record.pending=null;
    if(command.status==="failed") {
      // Definite rejections permit a later planning pass, never a replay.
      record.notBefore=this.now()+5*60_000;
      this.save(record,"waiting");
      return "rejected";
    }
    this.save(record,action==="start"?"observing":"waiting");
    return "done";
  }
  reconcile(record) {
    if(!record.pending)return false;
    const pending=record.pending, action=pending.payload.action;
    const command=this.db.raw.prepare("SELECT status FROM commands WHERE id=? AND user_id=? AND fingerprint=?").get(pending.payload.idempotencyKey,record.userId,payloadFingerprint(pending.payload));
    if(!command)return false;
    if(command?.status==="done" || command?.status==="failed") {
      record.pending=null;
      this.save(record,"waiting");
      return true;
    }
    // Start admission and the generation bind a subsequent native terminal
    // confirmation to this worker, rather than an unrelated idle telescope.
    if(action==="start") {
      const run=this.db.raw.prepare("SELECT id,state FROM runs WHERE requested_by_id=? AND generation=? ORDER BY rowid DESC LIMIT 1").get(record.userId,pending.payload.generation);
      if(run && TERMINAL.has(run.state)) {
        record.runId=run.id; record.generation=pending.payload.generation; record.pending=null;
        this.save(record,"waiting");
        return true;
      }
    }
    return false;
  }
  async release(record, state) {
    if(state.lease?.holderId!==record.userId || state.lease.generation!==record.generation)return this.block(record,"control_changed");
    const run=this.db.raw.prepare("SELECT id,state FROM runs WHERE requested_by_id=? AND generation=? ORDER BY rowid DESC LIMIT 1").get(record.userId,record.generation);
    if(state.run && (state.run.id!==run?.id || state.run.generation!==record.generation))return this.block(record,"run_changed");
    const result=await this.action(record,"release",{generation:record.generation,expectedRunId:run?.id || null});
    if(result==="done") {record.generation=null;record.runId=null;record.notBefore=this.now()+60_000;this.save(record,"waiting");}
    if(result==="rejected")return this.block(record,"handback_rejected");
    return result;
  }
  async tick() {
    const locked=this.db.raw.prepare("UPDATE _seestar_nightly SET lock_owner=?,lock_until=? WHERE id='primary' AND (lock_owner IS NULL OR lock_until<=?)")
      .run(this.owner,this.now()+LOCK_MS,this.now());
    if(locked.changes!==1)return "another_worker";
    let record;
    try {
      const row=this.row(); record=JSON.parse(row.record);
      if(!record.cookie || this.now()-(record.loginAt||0)>4*3600_000) {
        if(!row.enabled && !record.generation && !record.pending){this.save(record,"paused");return "paused";}
        await this.login(record);
      }
      if(record.pending) {
        // State GET reconciles the server/gateway journal; it cannot start work.
        if(record.cookie) {try {await this.state(record);}catch{}}
        if(!this.reconcile(record))return this.block(record,"command_outcome_unknown");
      } else if(row.blocked_reason) {
        if(row.blocked_reason!=="run_outcome_unknown") {this.save(record,"needs_attention",row.blocked_reason);return row.blocked_reason;}
        const observed=await this.state(record);
        const owned=this.db.raw.prepare("SELECT state FROM runs WHERE id=? AND requested_by_id=? AND generation=?").get(record.runId,record.userId,record.generation);
        if(observed.run?.id===record.runId && observed.run.state!=="unknown" || owned && TERMINAL.has(owned.state))this.save(record,"waiting");
        else return this.block(record,"run_outcome_unknown");
      }
      const physical=this.unfinished();
      const control=this.db.raw.prepare("SELECT holder_id,generation,lease_expires,active_run_id FROM observatory WHERE id='primary'").get();
      if(!control)return "portal_not_ready";
      const state=await this.state(record);
      const mine=state.lease?.holderId===record.userId;
      if(mine) {
        record.generation=state.lease.generation;
        const current=this.row();
        if(!current.enabled || this.db.raw.prepare("SELECT revision FROM _seestar_autoplan WHERE id='primary'").get().revision!==(record.planRevision||0) || state.queue.length || current.human_activity_at>(record.acquiredAt||0) || !this.safe(state) || record.notBefore>this.now())return await this.release(record,state);
        if(state.run && !TERMINAL.has(state.run.state)) {
          if(state.run.generation!==record.generation)return this.block(record,"run_changed");
          record.runId=state.run.id;
          if(state.run.state==="unknown")return this.block(record,"run_outcome_unknown");
          this.save(record,"observing");return "observing";
        }
        const previous=this.db.raw.prepare("SELECT id,state,finished_at FROM runs WHERE requested_by_id=? AND generation=? ORDER BY rowid DESC LIMIT 1").get(record.userId,record.generation);
        if(previous) {
          if(!TERMINAL.has(previous.state))return this.block(record,"run_outcome_unknown");
          if(this.config.mode==="live" && !state.captures?.some(capture=>capture.id===previous.id) && previous.finished_at && this.now()-previous.finished_at<120_000) {
            this.save(record,"saving_capture");return "saving_capture";
          }
          return await this.release(record,state);
        }
        if(state.connection?.status!=="connected" || this.config.mode==="live" && !state.liveControlEnabled) {
          if(this.now()-(record.acquiredAt||0)>120_000)return await this.release(record,state);
          this.save(record,"connecting");return "connecting";
        }
        const selected=await this.selection(record,state);
        if(!selected || Date.parse(state.lease.expiresAt)<this.now()+(selected.durationMinutes+1)*60_000)return await this.release(record,state);
        const {target,durationMinutes}=selected;
        record.targetId=target.id; record.counts??={}; record.counts[target.id]=(record.counts[target.id]||0)+1; record.started=(record.started||0)+1;
        const result=await this.action(record,"start",{generation:record.generation,targetId:target.id,durationMinutes});
        if(result==="done") this.save(record,"observing");
        return result;
      }
      if(state.lease || state.queue.length) {record.notBefore=this.now()+NIGHTLY_IDLE_MS;this.save(record,"waiting_for_people");return "human_priority";}
      if(physical) {
        if(control.holder_id===record.userId)return this.block(record,"lease_expired_with_unresolved_run");
        record.notBefore=this.now()+NIGHTLY_IDLE_MS;this.save(record,"waiting_for_people");return "unresolved_observation";
      }
      if(record.generation) {
        // Release may have completed during another process's status poll.
        record.generation=null; record.runId=null; record.notBefore=this.now()+NIGHTLY_IDLE_MS;
      }
      const night=observingNight(this.now());
      if(record.night!==night){record.night=night;record.counts={};record.started=0;}
      const current=this.row();
      if(!current.enabled){this.save(record,"paused");return "paused";}
      if((record.started||0)>=MAX_CAPTURES){this.save(record,"night_complete");return "night_complete";}
      if(state.lease || state.queue.length || control.holder_id && control.lease_expires>this.now()) {this.save(record,"waiting_for_people");return "human_priority";}
      if(current.human_activity_at>this.now()-NIGHTLY_IDLE_MS || (record.notBefore||0)>this.now()){this.save(record,"waiting");return "idle_grace";}
      if(!this.safe(state) || !await this.selection(record,state)){this.save(record,"waiting_for_night");return "no_safe_target";}
      const result=await this.action(record,"acquire");
      if(result==="done"){record.acquiredAt=this.now();this.save(record,"connecting");}
      return result;
    } catch {
      if(record?.pending)return this.block(record,"command_outcome_unknown");
      if(record) {this.save(record,"paused");return "state_unavailable";}
      return "worker_unavailable";
    } finally {
      this.db.raw.prepare("UPDATE _seestar_nightly SET lock_owner=NULL,lock_until=0 WHERE id='primary' AND lock_owner=?").run(this.owner);
    }
  }

}

export async function runNightlyObserver(environment=process.env) {
  const config=nightlyConfig(environment);
  if(!config)return;
  let db;
  // A stopped worker leaves every device plan finite and its journal intact.
  // This process never guesses that shutdown confirmed a physical stop.
  let closing=false;
  const close=()=>{closing=true;};
  process.once("SIGTERM",close);process.once("SIGINT",close);
  try {
    for(let i=0;i<60&&!closing;i++) {
      try {db=new SqliteDatabase(config.filename,{existingOnly:true});if(db.raw.prepare("SELECT id FROM observatory WHERE id='primary'").get())break;db.close();db=null;}catch{db?.close();db=null;}
      await new Promise(resolve=>setTimeout(resolve,2000));
    }
    if(!db)code("portal_not_ready");
    db.raw.exec("PRAGMA synchronous=FULL");
    const observer=new NightlyObserver({db,config});await observer.initialize();
    let last="";
    while(!closing) {
      const outcome=await observer.tick();
      if(outcome!==last){console.log(JSON.stringify({event:"nightly_observing",outcome}));last=outcome;}
      await new Promise(resolve=>setTimeout(resolve,POLL_MS));
    }
  } finally {db?.close();process.removeListener("SIGTERM",close);process.removeListener("SIGINT",close);}
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  runNightlyObserver().catch(()=>{console.error(JSON.stringify({event:"nightly_observing",outcome:"worker_unavailable"}));process.exitCode=1;});
}
