import { CATALOG, ObservatoryError } from "./domain.ts";
import type { Target } from "./types.ts";
import { previewNight, type AutoPlan, type AutoPlanItem } from "./autoplan-schedule.ts";

const fail=(message:string):never=>{throw new ObservatoryError("invalid_autoplan",message);};
const object=(value:unknown):Record<string,unknown>=>value && typeof value==="object" && !Array.isArray(value)?value as Record<string,unknown>:fail("This Seestar plan has an invalid format.");
function json(value:unknown) {try{return typeof value==="string"?JSON.parse(value):value;}catch{return fail("Seestar returned an unreadable plan.");}}
const normalize=(name:string)=>name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g,"");
const names=new Map<string,Set<Target>>();
for(const target of CATALOG)for(const alias of [target.id,target.catalog,target.name,...(target.aliases||[])]) {
  const key=normalize(alias);if(!key)continue;
  if(!names.has(key))names.set(key,new Set());names.get(key)!.add(target);
}
export function seestarShareId(input:unknown):string {
  if(typeof input!=="string" || input.length>2048)return fail("Paste a Seestar plan share link or share ID.");
  const value=input.trim(),valid=/^[a-zA-Z0-9_-]{6,64}$/;
  if(valid.test(value))return value;
  let url:URL;try{url=new URL(value);}catch{return fail("Paste a Seestar plan share link or share ID.");}
  if(!((url.protocol==="https:" && url.hostname==="app.zwoastro.com") || (url.protocol==="seestar:" && url.hostname==="zwo.biz")) ||
    url.username || url.password || url.port || url.pathname!=="/Seestar/plan" || url.hash ||
    [...url.searchParams.keys()].length!==1 || !valid.test(url.searchParams.get("id")||""))return fail("Use the plan share link from the Seestar app.");
  return url.searchParams.get("id")!;
}
function catalogTarget(row:Record<string,unknown>,index:number):Target {
  const labels=[row.target_name,row.alias_name].filter((value):value is string=>typeof value==="string" && value.length>0 && value.length<=160);
  const candidates=new Set<Target>();
  for(const label of labels)for(const match of names.get(normalize(label))||[])candidates.add(match);
  if(candidates.size!==1)return fail(`Target ${index+1} (${labels[0]||"unnamed"}) needs an unambiguous deep-sky catalog name, such as M42 or NGC 884.`);
  const target=[...candidates][0];
  if(row.target_ra_dec!==undefined && row.target_ra_dec!==null) {
    const coords=row.target_ra_dec;
    if(!Array.isArray(coords)||coords.length!==2||!coords.every(value=>typeof value==="number" && Number.isFinite(value))||coords[0]<0||coords[0]>=24||coords[1]<-90||coords[1]>90)return fail(`Invalid coordinates for ${target.catalog}.`);
    const rad=Math.PI/180,dec=coords[1]*rad,canonical=target.decDegrees*rad;
    const separation=Math.acos(Math.min(1,Math.max(-1,Math.sin(dec)*Math.sin(canonical)+Math.cos(dec)*Math.cos(canonical)*Math.cos((coords[0]-target.raHours)*15*rad))))/rad;
    if(separation>1)return fail(`${target.catalog}'s shared coordinates do not match the catalog. Import a plan for the object itself.`);
  }
  return target;
}
/** Convert only target identity and clock windows. Never accept native commands. */
export function parseSeestarPlan(value:unknown,sourceId:string,now:number):AutoPlan {
  let record=object(json(value));
  if("code" in record) {
    if(record.code!==200)throw new ObservatoryError("share_unavailable","Seestar could not find that shared plan.",502);
    record=object(json(object(record.data).payload));
  }
  const list=json(record.payload ?? record.list);
  if(!Array.isArray(list)||list.length<1||list.length>50)return fail("Import a plan with between 1 and 50 targets.");
  const items:AutoPlanItem[]=[];
  for(const [index,value] of list.entries()) {
    const row=object(value);
    if(row.skip===true)continue;
    if(row.skip!==undefined && row.skip!==false && row.skip!==null)return fail("This plan has an invalid skip setting.");
    if(row.camera_mode!=null && row.camera_mode!=="tele")return fail("Only telephoto deep-sky plans can be imported. Wide and dual-camera plans are not supported.");
    if(row.mosaic!=null && (typeof row.mosaic!=="object" || Object.keys(row.mosaic as object).length>0))return fail("Mosaic plans are not supported. Share a plan with individual deep-sky targets.");
    const target=catalogTarget(row,index);
    if(!Number.isSafeInteger(row.start_min)||Number(row.start_min)<0||Number(row.start_min)>=2160 ||
      !Number.isSafeInteger(row.duration_min)||Number(row.duration_min)<7||Number(row.duration_min)>720)return fail(`${target.catalog} needs a valid start time and a 7–720 minute slot.`);
    const raw=Number(row.start_min),startMinute=raw<720?raw+1440:raw,durationMinutes=Number(row.duration_min);
    if(startMinute+durationMinutes>2160)return fail("Plan windows must fit between noon and the following noon at Starfront.");
    items.push({targetId:target.id,catalog:target.catalog,name:target.name,startMinute,durationMinutes});
  }
  if(!items.length)return fail("All targets in this plan are skipped.");
  items.sort((a,b)=>a.startMinute-b.startMinute);
  if(items.some((item,index)=>index>0 && items[index-1].startMinute+items[index-1].durationMinutes>item.startMinute))return fail("Plan targets overlap. Choose non-overlapping capture windows in Seestar.");
  const label=record.name ?? record.plan_name;
  return {id:crypto.randomUUID(),name:typeof label==="string"&&label.trim()?label.trim().slice(0,100):"Seestar AutoPlan",sourceId,importedAt:new Date(now).toISOString(),night:previewNight(items,now),repeat:false,items};
}
export async function downloadSeestarPlan(input:unknown,now:number,fetcher:typeof fetch=fetch):Promise<AutoPlan> {
  const id=seestarShareId(input);
  try {
    const response=await fetcher(`https://api.seestar.com/v1/share/plan/${id}`,{method:"GET",redirect:"error",cache:"no-store",signal:AbortSignal.timeout(10000),headers:{accept:"application/json"}});
    if(!response.ok)throw new ObservatoryError("share_unavailable","Seestar's plan service is unavailable. Try the share link again later.",502);
    if(Number(response.headers.get("content-length"))>131072){await response.body?.cancel();return fail("The shared plan is too large.");}
    const reader=response.body?.getReader();if(!reader)return fail("The shared plan is empty.");
    const chunks:Uint8Array[]= [];let length=0;
    try {for(;;){const {value,done}=await reader.read();if(done)break;length+=value.byteLength;if(length>131072){await reader.cancel();return fail("The shared plan is too large.");}chunks.push(value);}}finally{reader.releaseLock();}
    const bytes=new Uint8Array(length);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
    return parseSeestarPlan(json(new TextDecoder("utf-8",{fatal:true}).decode(bytes)),id,now);
  } catch(error) {
    if(error instanceof ObservatoryError)throw error;
    throw new ObservatoryError("share_unavailable","Could not read the shared Seestar plan. Check the link and try again.",502);
  }
}
