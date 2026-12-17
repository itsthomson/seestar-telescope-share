import type { Target } from "../../lib/observatory/types.ts";

const timeFormat=new Intl.DateTimeFormat("en-US",{hour:"numeric",minute:"2-digit",timeZone:"America/Chicago"});
const dateFormat=new Intl.DateTimeFormat("en-US",{month:"short",day:"numeric",timeZone:"America/Chicago"});

/** Sky planning only; this never certifies roof safety or hardware readiness. */
export function targetAvailability(target:Target,now:number) {
  const windows=target.observableTonight===true?(target.observingWindows||[])
    .filter(window=>Date.parse(window.endsAt)-Math.max(Date.parse(window.startsAt),now)>=300_000):[];
  const window=windows[0];
  if(!window)return {selectable:false,availableNow:false,label:target.observableTonight===undefined?"Observing times unavailable":"Not visible tonight",times:target.observableTonight===undefined?"Refresh to load observing times":"No observing window tonight"};
  const start=Date.parse(window.startsAt),end=Date.parse(window.endsAt),availableNow=start<=now;
  const day=dateFormat.format(start),today=dateFormat.format(now),endDay=dateFormat.format(end);
  const startLabel=`${day!==today?`${day}, `:""}${timeFormat.format(start)}`;
  const endLabel=`${endDay!==day?`${endDay}, `:""}${timeFormat.format(end)}`;
  const visibleInMinutes=Math.ceil((start-now)/60_000);
  const label=availableNow?"Available now":`Available later (visible in ${visibleInMinutes} ${visibleInMinutes===1?"minute":"minutes"})`;
  return {selectable:availableNow,availableNow,label,times:`${startLabel} – ${endLabel} CT`};
}
