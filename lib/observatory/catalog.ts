import { altitude, CATALOG, featuredTargets, MIN_ALTITUDE_DEGREES, MIN_SUN_SEPARATION_DEGREES, ObservatoryError, precessJ2000, sunPosition, targetAltitude, targetFor, targetSunSeparation } from "./domain.ts";
import { planetCatalog } from "./solar-system.ts";
import type { ObservingWindow, Target } from "./types.ts";

export const CATALOG_SITE = { name:"Starfront Observatory, Texas",latitudeDegrees:31.5475,longitudeDegrees:-99.3817,minAltitudeDegrees:MIN_ALTITUDE_DEGREES };
type Category = "all"|"galaxy"|"nebula"|"planet"|"cluster";
type Visibility = "all"|"now"|"tonight";
export type CatalogQuery = { q:string;type:Category;visibility:Visibility;page:number;pageSize:number };
const typeFor:Record<Exclude<Category,"all">,string> = {galaxy:"Galaxy",nebula:"Nebula",planet:"Planet",cluster:"Star cluster"};
const normalize = (text:string) => text.normalize("NFKD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]/g,"");
const searchIndex = new Map(CATALOG.map(target=>[target.id,normalize([target.id,target.catalog,target.name,...(target.aliases||[])].join(" "))]));
export function parseCatalogQuery(params:URLSearchParams):CatalogQuery {
  const allowed=["q","type","visibility","page","pageSize"];
  for(const key of params.keys()) if(!allowed.includes(key)||params.getAll(key).length!==1) throw new ObservatoryError("invalid_catalog_query","Choose valid catalog filters.");
  const q=(params.get("q")||"").trim(),type=params.get("type")||"all",visibility=params.get("visibility")||"all";
  const page=params.get("page")||"1",pageSize=params.get("pageSize")||"24";
  if(q.length>120||/[\u0000-\u001f\u007f]/.test(q)||!["all","galaxy","nebula","planet","cluster"].includes(type)||!["all","now","tonight"].includes(visibility)||!/^\d{1,6}$/.test(page)||Number(page)<1||!/^\d{1,2}$/.test(pageSize)||Number(pageSize)<1||Number(pageSize)>48) throw new ObservatoryError("invalid_catalog_query","Choose valid catalog filters.");
  return {q,type:type as Category,visibility:visibility as Visibility,page:Number(page),pageSize:Number(pageSize)};
}
export function catalogVisibility(target:Target,now:number):Target {
  const height=target.type==="Planet" && Number.isFinite(target.altitudeDegrees) ? target.altitudeDegrees! : targetAltitude(target,now);
  const visible=height>=MIN_ALTITUDE_DEGREES,sun=sunPosition(now);
  const reason=!visible ? "Below Starfront’s 30° observing horizon" : altitude(sun,now)>-12 ? "Above horizon; observing requires night" : targetSunSeparation(target,now)<MIN_SUN_SEPARATION_DEGREES ? "Too close to the Sun for shared observing" : "Above horizon; roof and full capture-window checks still apply";
  return {...target,altitudeDegrees:Math.round(height*10)/10,visible,visibilityReason:reason,maximumAltitudeDegrees:Math.round((90-Math.abs(CATALOG_SITE.latitudeDegrees-precessJ2000(target,now).decDegrees))*10)/10};
}
/** Find the current nautical night, or the next one, using the telescope site. */
export function observingNight(now:number):{start:number;end:number} {
  const step=15*60_000,start=Math.floor(now/step)*step-86_400_000;
  const dark=(at:number)=>altitude(sunPosition(at),at)<=-12;
  const crossing=(a:number,b:number,bState:boolean)=>{for(let i=0;i<18;i++){const mid=(a+b)/2;if(dark(mid)===bState)b=mid;else a=mid;}return bState?Math.ceil(b):Math.floor(a);};
  let previous=dark(start),nightStart=previous?start:null;
  for(let at=start+step;at<=now+48*60*60_000;at+=step){const current=dark(at);if(current!==previous){const edge=crossing(at-step,at,current);if(current)nightStart=edge;else if(nightStart!==null&&edge>now)return {start:Math.max(nightStart,now),end:edge};previous=current;}}
  throw new ObservatoryError("catalog_unavailable","Night visibility could not be calculated.",503);
}
const PLANNING_STEP=300_000;
type NightPlan = { key:number; validFrom:number; end:number; samples:number[]; planets:Map<number,Map<string,Target>>; windows:Map<string,{start:number;end:number}[]> };
let nightCache:NightPlan|undefined;
function nightPlan(now:number):NightPlan {
  const key=Math.floor(now/PLANNING_STEP);
  if(nightCache?.key===key&&now>=nightCache.validFrom&&now<nightCache.end)return nightCache;
  let validFrom=key*PLANNING_STEP,window=observingNight(validFrom);
  // Dawn can fall inside a cache bucket. Switch to the upcoming night as soon
  // as the current one ends, even before the next five-minute cache refresh.
  if(window.end<=now){validFrom=now;window=observingNight(now);}
  const samples:number[]=[];
  for(let at=window.start;at<window.end;at+=PLANNING_STEP)samples.push(at);
  samples.push(window.end);
  nightCache={key,validFrom,end:window.end,samples,planets:new Map(),windows:new Map()};
  return nightCache;
}
function observingWindows(target:Target,now:number):ObservingWindow[] {
  const plan=nightPlan(now);
  const cacheKey=target.type==="Planet"?target.id:`${target.id}:${target.raHours}:${target.decDegrees}`;
  let windows=plan.windows.get(cacheKey);
  if(!windows){
    windows=[];
    let start:number|null=null,previous=false;
    // Conservative five-minute planning samples. The authoritative capture
    // guard still checks the entire requested duration at one-minute intervals.
    for(let i=0;i<plan.samples.length;i++){
      const at=plan.samples[i];
      let position=target;
      if(target.type==="Planet"){
        let planets=plan.planets.get(at);
        if(!planets){planets=new Map(planetCatalog(at).map(planet=>[planet.id,planet]));plan.planets.set(at,planets);}
        position=planets.get(target.id)!;
      }
      const height=position.type==="Planet"?position.altitudeDegrees!:targetAltitude(position,at);
      const current=height>=MIN_ALTITUDE_DEGREES&&targetSunSeparation(position,at)>=MIN_SUN_SEPARATION_DEGREES;
      if(current&&previous&&start===null)start=plan.samples[i-1];
      if(start!==null&&(!current||i===plan.samples.length-1)){
        windows.push({start,end:current?at:plan.samples[i-1]});start=null;
      }
      previous=current;
    }
    plan.windows.set(cacheKey,windows);
  }
  // Cached windows must retain five minutes after this request's actual time.
  return windows.map(window=>({start:Math.max(window.start,now),end:window.end}))
    .filter(window=>window.end-window.start>=PLANNING_STEP)
    .map(window=>({startsAt:new Date(window.start).toISOString(),endsAt:new Date(window.end).toISOString()}));
}
function plannedTarget(target:Target,now:number):Target {
  const windows=observingWindows(target,now);
  return {...catalogVisibility(target,now),observableTonight:windows.length>0,observingWindows:windows};
}
export function queryCatalog(query:CatalogQuery,now=Date.now()) {
  const needle=normalize(query.q);
  let targets=[...CATALOG,...planetCatalog(now)].filter(target=>(query.type==="all"||target.type===typeFor[query.type])&&(!needle||(searchIndex.get(target.id)||normalize([target.name,target.catalog,...(target.aliases||[])].join(" "))).includes(needle)));
  // A designation such as NGC 1 should appear ahead of incidental prefix
  // matches such as NGC 1976, while partial names still search the whole catalog.
  const exact=(target:Target)=>Boolean(needle)&&[target.id,target.catalog,target.name,...(target.aliases||[])].some(name=>normalize(name)===needle);
  // Show photographed objects first without hiding the rest of the catalog or
  // allowing a partial photographed match to displace an exact designation.
  targets.sort((a,b)=>Number(exact(b))-Number(exact(a))||Number(Boolean(b.referenceImage))-Number(Boolean(a.referenceImage)));
  if(query.visibility==="tonight")targets=targets.filter(target=>observingWindows(target,now).length>0);
  if(query.visibility==="now")targets=targets.filter(target=>target.type==="Planet"?target.altitudeDegrees!>=MIN_ALTITUDE_DEGREES:targetAltitude(target,now)>=MIN_ALTITUDE_DEGREES);
  const total=targets.length,page=Math.min(query.page,Math.max(1,Math.ceil(total/query.pageSize)));
  return {targets:targets.slice((page-1)*query.pageSize,page*query.pageSize).map(target=>plannedTarget(target,now)),total,page,pageSize:query.pageSize,site:CATALOG_SITE,serverTime:new Date(now).toISOString()};
}
/** Keep frequent observatory telemetry bounded; catalog pages are fetched separately. */
export function stateCatalogTargets(ids:string[],now:number):Target[] {
  const targets=new Map(featuredTargets().map(target=>[target.id,target]));
  for(const id of ids){const target=targetFor(id,now);if(target)targets.set(id,target);}
  return [...targets.values()].map(target=>plannedTarget(target,now));
}
