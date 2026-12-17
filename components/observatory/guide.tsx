"use client";
import {useState} from "react";
import {horizon,type SkyObject} from "@/lib/observatory/sky";
import type {ObservatoryState,Target} from "@/lib/observatory/types";
import {targetAvailability} from "./target-availability";
import s from "./explore.module.css";

type LocalAI={
  availability:()=>Promise<string>;
  create:()=>Promise<{prompt:(text:string)=>Promise<string>;destroy:()=>void}>;
};
export function Guide({current,target,state,stale,objects,pick}:{current:SkyObject;target?:Target;state:ObservatoryState;stale:boolean;objects:SkyObject[];pick:(id:string)=>void}){
  const [query,ask]=useState(""),[answer,say]=useState(""),[busy,wait]=useState(false);
  const now=Date.parse(state.serverTime);
  const candidates=state.targets.filter(t=>t.captureSupported!==false&&targetAvailability(t,now).availableNow&&t.id!==state.run?.targetId)
    .sort((a,b)=>(b.altitudeDegrees??0)-(a.altitudeDegrees??0)).slice(0,3);
  const live=stale?"Status is out of date.":state.run?`${state.mode==="simulator"?"Simulated":"Current"} run · ${state.run.targetName} · ${state.run.state}. ${state.run.frames} reported frames.`:"No session is running.";
  const next=stale?"Refresh status first.":candidates.length?"Highest available in this session’s target list · "+candidates.map(t=>t.name+" ("+t.altitudeDegrees+"°)").join(", ")+". Check roof and controls in Observe.":"No current observing window in this list.";
  async function answerQuestion(q:string){
    const words=q.toLowerCase().replace(/[^a-z0-9]/g,"");
    const code=q.toLowerCase().match(/\b(m|ngc|ic|hip)\s*(\d+)\b/);
    const obj=(code?objects.find(t=>t.id===code[1]+code[2]):objects.find(t=>t.name.length>=5&&t.name!==t.catalog&&words.includes(t.name.toLowerCase().replace(/[^a-z0-9]/g,""))))||current;
    const details=`${obj.name} (${obj.catalog}) · ${obj.type} ${obj.constellation||""}. Altitude ${horizon(obj,now).altitude.toFixed(1)}°. ${obj.magnitude==null?"":"Magnitude "+obj.magnitude+"."} ${target?.id===obj.id?target.description+" "+targetAvailability(target,now).times:""}`;
    const fallback=/next|recommend|tonight/i.test(q)?next:/live|now observing|current run|watching/i.test(q)?live:details;
    wait(true);say("");
    try{
      const model=(globalThis as typeof globalThis & {LanguageModel?:LocalAI}).LanguageModel;
      if(!model||await model.availability()!=="available")throw Error();
      const session=await model.create();
      try{
        const reply=await session.prompt(`You are a read-only astronomy guide. Answer briefly using only this snapshot for telescope facts. Never issue commands, claim to see pixels, or advise on safety. If uncertain say so. Mode ${state.mode}. ${live} ${details} ${next}\nQuestion: ${q}`);
        say("On-device AI · "+reply.slice(0,1200));
      }finally{session.destroy()}
    }catch{say("Catalog answer · "+fallback+" On-device AI unavailable.")}
    finally{wait(false)}
  }
  return <section className={s.card}>
    <h3>Ask the astronomer</h3>
    <div className={s.row}><button onClick={()=>say(live)}>Current run</button><button onClick={()=>say(next)}>What’s next?</button></div>
    <form className={s.row} onSubmit={e=>{e.preventDefault();if(query.trim()&&!busy)void answerQuestion(query)}}>
      <input aria-label="Ask the astronomer" placeholder={"Ask about "+current.catalog+"…"} value={query} maxLength={240} onChange={e=>ask(e.target.value)}/>
      <button disabled={busy||!query.trim()}>Ask</button>
    </form>
    <p role="status">{busy?"Thinking…":answer||"Uses your browser’s local AI when available, with a catalog lookup as backup."}</p>
    {answer===next&&<div className={s.row}>{candidates.map(t=><button key={t.id} onClick={()=>pick(t.id)}>{t.catalog}</button>)}</div>}
  </section>
}
