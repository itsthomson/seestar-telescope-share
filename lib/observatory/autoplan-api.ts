import type { SqlDatabase, SqlValue } from "../../db/sqlite.ts";
import type { PortalConfig } from "../auth/config.ts";
import { assertSameOrigin, ObservatoryError } from "./domain.ts";
import { boundedJson, errorResponse, noStore } from "./http.ts";
import { nightlyOwner } from "./nightly-api.ts";
import { ensureNightlyState } from "./nightly.ts";
import { downloadSeestarPlan } from "./autoplan.ts";
import { PLAN_ZONE, planSlots, previewNight, type AutoPlan } from "./autoplan-schedule.ts";

type PlanRow={revision:number;active:string|null;draft:string|null};
function present(value:string|null,now:number) {
  if(!value)return null;
  const plan=JSON.parse(value) as AutoPlan,night=plan.repeat?previewNight(plan.items,now):plan.night;
  return {...plan,previewNight:night,windows:plan.items.map((item,index)=>{
    const slot=planSlots(plan,night).find(slot=>slot.key===`${plan.id}:${night}:${index}`);
    return {targetId:item.targetId,startsAt:slot?new Date(slot.startsAt).toISOString():null,endsAt:slot?new Date(slot.endsAt).toISOString():null};
  })};
}
export async function autoplanRequest(request:Request,db:SqlDatabase,config:PortalConfig|null,now=Date.now(),fetcher:typeof fetch=fetch) {
  const startedAt=Date.now();
  try {
    if(!["GET","POST"].includes(request.method))return new Response(null,{status:405,headers:{...noStore,allow:"GET, POST"}});
    if(request.method==="POST")assertSameOrigin(request);
    const {user,proof}=await nightlyOwner(request,db,config,now);
    if(new URL(request.url).search)throw new ObservatoryError("invalid_request","Use the AutoPlan settings address.");
    await ensureNightlyState(db);
    if(request.method==="POST") {
      const value=await boundedJson(request,4096);
      if(!value || typeof value!=="object" || Array.isArray(value))throw new ObservatoryError("invalid_request","Choose an AutoPlan action.");
      const body=value as Record<string,unknown>,action=body.action;
      const keys=action==="import"?["action","link"]:action==="activate"?["action","draftId","revision","repeat"]:action==="automatic"?["action","revision"]:[];
      if(!keys.length || Object.keys(body).length!==keys.length || Object.keys(body).some(key=>!keys.includes(key)) ||
        (action!=="import" && (!Number.isSafeInteger(body.revision)||Number(body.revision)<0)) ||
        (action==="activate" && (typeof body.draftId!=="string"||!/^[a-f0-9-]{36}$/.test(body.draftId)||typeof body.repeat!=="boolean")))throw new ObservatoryError("invalid_request","Use the current AutoPlan preview to change the schedule.");
      let assignment:string,values:SqlValue[],guard="",guardValues:SqlValue[]=[],detail:string;
      if(action==="import") {
        const plan=await downloadSeestarPlan(body.link,now,fetcher);
        assignment="draft=?";values=[JSON.stringify(plan)];detail=`Previewed Seestar plan: ${plan.name} (${plan.items.length} targets)`;
      } else if(action==="activate") {
        const row=await db.prepare("SELECT draft FROM _seestar_autoplan WHERE id='primary'").first<PlanRow>();
        const plan=row?.draft?JSON.parse(row.draft) as AutoPlan:null;
        if(!plan || plan.id!==body.draftId)throw new ObservatoryError("plan_changed","The preview changed. Import the plan again.",409);
        plan.repeat=body.repeat as boolean;
        if(!plan.repeat && !planSlots(plan,plan.night).some(slot=>slot.endsAt>now))throw new ObservatoryError("plan_expired","This plan's capture windows have passed. Import it again or choose repeat nightly.",409);
        assignment="active=?,revision=revision+1";values=[JSON.stringify(plan)];
        guard=" AND revision=? AND json_extract(draft,'$.id')=?";guardValues=[Number(body.revision),plan.id];
        detail=`Using Seestar plan: ${plan.name}; ${plan.repeat?"repeats nightly":"one observing night"}; Starfront Central Time`;
      } else {
        assignment="active=NULL,revision=revision+1";values=[];guard=" AND revision=?";guardValues=[Number(body.revision)];detail="Returned to automatic target selection";
      }
      // Downloading a share may take seconds. Do not extend session validity
      // by checking expiry against the timestamp from before that download.
      proof.values[proof.values.length-1]=now+Math.max(0,Date.now()-startedAt);
      const authorized=`(${proof.sql}) AND EXISTS(SELECT 1 FROM observatory WHERE id='primary' AND owner_id=?)`;
      const results=await db.batch([
        db.prepare(`SELECT ${authorized} AS allowed`).bind(...proof.values,user.userId),
        db.prepare(`UPDATE _seestar_autoplan SET ${assignment} WHERE id='primary' AND ${authorized}${guard}`).bind(...values,...proof.values,user.userId,...guardValues),
        db.prepare("INSERT INTO audit(id,actor_id,actor,action,detail,created_at) SELECT ?,?,?,'autoplan',?,? WHERE changes()=1").bind(crypto.randomUUID(),user.userId,user.fullName||"Owner",detail,now),
      ]);
      if(results[0].results[0]?.allowed!==1)throw new ObservatoryError("unauthenticated","Sign in again to change AutoPlan settings.",401);
      if(results[1].meta.changes!==1)throw new ObservatoryError("plan_changed","The active schedule changed. Refresh and try again.",409);
    }
    const row=await db.prepare("SELECT revision,active,draft FROM _seestar_autoplan WHERE id='primary'").first<PlanRow>();
    return Response.json({revision:row!.revision,timeZone:PLAN_ZONE,active:present(row!.active,now),draft:present(row!.draft,now)},{headers:noStore});
  } catch(error) {return errorResponse(error);}
}
