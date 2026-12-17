import stars from "./bright-stars.json" with {type:"json"};
import { z } from "zod";
import type { SqlDatabase,SqlStatement } from "../../db/sqlite.ts";
import type { PortalConfig } from "../auth/config.ts";
import { identity } from "../chat/service.ts";
import { assertSameOrigin,CATALOG,ObservatoryError,precessJ2000 } from "./domain.ts";
import { stateCatalogTargets } from "./catalog.ts";
import { pendingVotes,voteSchema } from "./nightly.ts";
import { planNight } from "./autoplan-schedule.ts";
import { boundedJson,errorResponse,noStore } from "./http.ts";

const catalog = new Set(CATALOG.map(t=>t.id));
const target = z.string().refine(id=>catalog.has(id));
const range=(max=100,min=0)=>z.number().int().min(min).max(max);
const settings=z.object({
  black:range(254),white:range(255,1),stretch:range(),background:range(),warmth:range(100,-100),
  saturation:range(200),stars:range(),denoise:range(),crop:range(75),x:range(),y:range()
}).strict().refine(s=>s.white>s.black);
const uuid=z.string().uuid();
const action=z.discriminatedUnion("kind",[
  z.object({kind:z.literal("save"),target,on:z.boolean()}).strict(),
  z.object({kind:z.literal("vote"),target,on:z.boolean()}).strict(),
  z.object({kind:z.literal("like"),id:uuid,on:z.boolean()}).strict(),
  z.object({kind:z.literal("publish"),target,settings,sources:z.array(uuid).min(1).max(6).refine(a=>new Set(a).size===a.length)}).strict(),
  z.object({kind:z.literal("remove"),id:uuid}).strict()
]);
const schema=[
  voteSchema,
  "CREATE TABLE IF NOT EXISTS sky_saved(mode TEXT,user_id TEXT,target TEXT,PRIMARY KEY(mode,user_id,target))",
  `CREATE TABLE IF NOT EXISTS sky_edits(id TEXT PRIMARY KEY,mode TEXT,user_id TEXT,author TEXT,target TEXT,
    base TEXT,sources TEXT,settings TEXT,created INTEGER, UNIQUE(mode,user_id,base))`,
  "CREATE TABLE IF NOT EXISTS sky_likes(edit TEXT REFERENCES sky_edits(id) ON DELETE CASCADE,user_id TEXT,PRIMARY KEY(edit,user_id))"
];
const response=(data:unknown)=>Response.json(data,{headers:noStore});
const invalid=()=>new ObservatoryError("invalid_explore","Check the selected target, images and adjustments.");

export async function exploreRequest(request:Request,db:SqlDatabase,config:PortalConfig|null,at?:number){
  try{
    const clock=()=>at??Date.now(),write=request.method==="POST";
    if(write)assertSameOrigin(request);
    const auth=await identity(db,config,request,clock());
    const mode=process.env.OBSERVATORY_MODE==="live"?"live":"simulator",uid=auth.user.userId;
    const params=new URL(request.url).searchParams;
    if(params.size){
      if(write||params.size!==1)throw invalid();
      if(params.get("sky")==="1"){
        const now=clock();
        const objects=CATALOG.map(t=>({id:t.id,name:t.name,type:t.type,catalog:t.catalog,
          ...precessJ2000(t,now),constellation:t.constellation,magnitude:t.magnitude}));
        return response([...objects,...stars.map(([hip,name,group,ra,dec,mag])=>({
          id:"hip"+hip,name:name||"HIP "+hip,catalog:"HIP "+hip,type:"Star",constellation:group,magnitude:mag,
          ...precessJ2000({raHours:Number(ra)/15,decDegrees:Number(dec)},now)
        }))]);
      }
      const ids=params.get("targets")?.split(",")||[];
      if(!ids.length||ids.length>8||ids.some(id=>!catalog.has(id)))throw invalid();
      return response(stateCatalogTargets(ids,clock()).filter(t=>ids.includes(t.id)));
    }
    const parsed=write?action.safeParse(await boundedJson(request,4096)):null;
    if(parsed&&!parsed.success)throw invalid();
    await db.batch(schema.map(sql=>db.prepare(sql)));
    const now=clock(),night=planNight(now);
    auth.values[6]=now;
    const check=db.prepare(`SELECT ${auth.sql} AS allowed`).bind(...auth.values);
    const a=parsed?.data;
    let change:SqlStatement|undefined;
    if(a?.kind==="save")change=a.on?
      db.prepare(`INSERT OR IGNORE INTO sky_saved SELECT ?,?,? WHERE ${auth.sql}`).bind(mode,uid,a.target,...auth.values):
      db.prepare(`DELETE FROM sky_saved WHERE mode=? AND user_id=? AND target=? AND ${auth.sql}`).bind(mode,uid,a.target,...auth.values);
    if(a?.kind==="vote")change=a.on?
      db.prepare(`INSERT INTO sky_votes SELECT ?,?,?,?,? WHERE ${auth.sql}
        ON CONFLICT(mode,user_id) DO UPDATE SET night=excluded.night,target_id=excluded.target_id,created_at=excluded.created_at`)
        .bind(mode,uid,night,a.target,now,...auth.values):
      db.prepare(`DELETE FROM sky_votes WHERE mode=? AND user_id=? AND target_id=? AND ${auth.sql}`).bind(mode,uid,a.target,...auth.values);
    if(a?.kind==="publish"){
      const sources=JSON.stringify(a.sources);
      change=db.prepare(`INSERT INTO sky_edits SELECT ?,?,?,?,?,?,?,?,? WHERE ${auth.sql} AND
        (SELECT count(*) FROM runs WHERE mode=? AND target_id=? AND state IN ('completed','stopped')
          AND id IN (SELECT value FROM json_each(?)))=?
        ON CONFLICT(mode,user_id,base) DO UPDATE SET settings=excluded.settings,sources=excluded.sources,created=excluded.created`)
        .bind(crypto.randomUUID(),mode,uid,auth.user.displayName,a.target,a.sources[0],sources,JSON.stringify(a.settings),now,...auth.values,mode,a.target,sources,a.sources.length);
    }
    if(a?.kind==="remove")change=db.prepare(`DELETE FROM sky_edits WHERE id=? AND mode=? AND user_id=? AND ${auth.sql}`).bind(a.id,mode,uid,...auth.values);
    if(a?.kind==="like")change=a.on?
      db.prepare(`INSERT OR IGNORE INTO sky_likes SELECT id,? FROM sky_edits WHERE id=? AND mode=? AND ${auth.sql}`).bind(uid,a.id,mode,...auth.values):
      db.prepare(`DELETE FROM sky_likes WHERE edit=? AND user_id=? AND edit IN (SELECT id FROM sky_edits WHERE mode=?) AND ${auth.sql}`).bind(a.id,uid,mode,...auth.values);
    const [allowed,result]=await db.batch([check,...(change?[change]:[])]);
    if(!allowed.results[0]?.allowed)throw new ObservatoryError("unauthenticated","Sign in again.",401);
    if((a?.kind==="publish"||a?.kind==="remove")&&!result.meta.changes)throw invalid();
    const [saved,votes,history,edits]=await Promise.all([
      db.prepare("SELECT target FROM sky_saved WHERE mode=? AND user_id=?").bind(mode,uid).all(),
      pendingVotes(db,mode,night,uid).all(),
      db.prepare(`SELECT target_id AS id,count(*) AS total,sum(requested_by_id=?) AS personal,
        min(started_at) AS first,max(started_at) AS last,max(CASE WHEN n=1 THEN requested_by END) AS discoverer
        FROM (SELECT *,row_number() OVER(PARTITION BY target_id ORDER BY started_at,id) AS n
        FROM runs WHERE mode=? AND state='completed') GROUP BY target_id ORDER BY last DESC`).bind(uid,mode).all(),
      db.prepare(`SELECT e.id,e.author,e.target,e.sources,e.settings,e.user_id=? AS mine,count(l.edit) AS likes,
        coalesce(max(l.user_id=?),0) AS liked FROM sky_edits e LEFT JOIN sky_likes l ON e.id=l.edit
        WHERE e.mode=? GROUP BY e.id ORDER BY e.created DESC LIMIT 60`).bind(uid,uid,mode).all()
    ]);
    return response({saved:saved.results.map(r=>r.target),votes:votes.results,history:history.results,
      recipes:edits.results.map(r=>({...r,settings:JSON.parse(String(r.settings)),sources:JSON.parse(String(r.sources))}))});
  }catch(error){return errorResponse(error);}
}
