// Shared by the server and the standalone worker. No network or device commands.
export const PLAN_ZONE = "America/Chicago";
export type AutoPlanItem = { targetId:string; catalog:string; name:string; startMinute:number; durationMinutes:number };
export type AutoPlan = { id:string; name:string; sourceId:string; importedAt:string; night:string; repeat:boolean; items:AutoPlanItem[] };
export type PlanSlot = AutoPlanItem & { key:string; startsAt:number; endsAt:number };
const clock = new Intl.DateTimeFormat("en-CA",{timeZone:PLAN_ZONE,year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
function parts(time:number) {return Object.fromEntries(clock.formatToParts(new Date(time)).map(p=>[p.type,p.value]));}
export function nextPlanNight(night:string,days=1) {return new Date(Date.parse(`${night}T12:00:00Z`)+days*86400_000).toISOString().slice(0,10);}
export function planNight(now:number) {
  const p=parts(now),date=`${p.year}-${p.month}-${p.day}`;
  return Number(p.hour)<12?nextPlanNight(date,-1):date;
}
// Match local wall times against both possible site offsets. A missing spring
// clock time has no instant; a repeated autumn time is used only once (earliest).
export function planInstant(night:string,minute:number):number|null {
  const date=nextPlanNight(night,Math.floor(minute/1440)),m=minute%1440;
  const wall=Date.parse(`${date}T00:00:00Z`)+m*60_000;
  const candidates=[5,6].map(offset=>wall+offset*3600_000).filter(time=>{
    const p=parts(time);return `${p.year}-${p.month}-${p.day}`===date && Number(p.hour)*60+Number(p.minute)===m;
  });
  return candidates.length?Math.min(...candidates):null;
}
export function planSlots(plan:AutoPlan,night:string):PlanSlot[] {
  if(!plan.repeat && plan.night!==night)return [];
  return plan.items.flatMap((item,index)=>{
    const start=planInstant(night,item.startMinute),wallEnd=planInstant(night,item.startMinute+item.durationMinutes);
    if(start===null || wallEnd===null)return [];
    // An autumn clock fold must never extend an imported exposure budget.
    const end=Math.min(wallEnd,start+item.durationMinutes*60_000);
    return end>start?[{...item,key:`${plan.id}:${night}:${index}`,startsAt:start,endsAt:end}]:[];
  });
}
export function currentPlanSlot(plan:AutoPlan,now:number) {return planSlots(plan,planNight(now)).find(slot=>slot.startsAt<=now && slot.endsAt>now) || null;}
export function previewNight(items:AutoPlanItem[],now:number) {
  const night=planNight(now),sample={id:"preview",name:"",sourceId:"",importedAt:"",night,repeat:true,items};
  return planSlots(sample,night).some(slot=>slot.endsAt>now)?night:nextPlanNight(night);
}
export function planCaptureMinutes(slot:PlanSlot,target:{captureSupported?:boolean;type:string;altitudeDegrees?:number;observingWindows?:{startsAt:string;endsAt:string}[]},now:number,leaseEnd=Infinity) {
  if(target.captureSupported===false || target.type==="Planet" || !Number.isFinite(target.altitudeDegrees) || (target.altitudeDegrees ?? -90)<35 || now<slot.startsAt)return null;
  return [15,10,5].find(minutes=>now+(minutes+2)*60_000<=Math.min(slot.endsAt,leaseEnd) && target.observingWindows?.some(window=>Date.parse(window.startsAt)<=now && Date.parse(window.endsAt)>=now+(minutes+2)*60_000)) || null;
}
