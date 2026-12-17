"use client";
import {useEffect,useMemo,useState} from "react";
import type {Capture,ObservatoryState,Target} from "@/lib/observatory/types";
import {horizon,type Notebook,type SkyObject} from "@/lib/observatory/sky";
import {targetAvailability} from "./target-availability";
import {SkyMap} from "./sky-map";
import {Darkroom} from "./darkroom";
import {Guide} from "./guide";
import s from "./explore.module.css";

async function read<T>(query="",body?:unknown):Promise<T>{
  const result=await fetch("/api/observatory/explore"+query,body?{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}:{});
  if(!result.ok)throw new Error((await result.json() as {error?:string}).error||"Explore is unavailable.");
  return result.json();
}
const date=(ms:number|string)=>new Date(ms).toLocaleDateString("en-US",{timeZone:"America/Chicago",month:"short",day:"numeric",year:"numeric"});
function Collections({objects,book,pick,photos}:{objects:SkyObject[];book:Notebook;pick:(id:string)=>void;photos:Set<string>}){
  const [mine,personal]=useState(false),[filter,setFilter]=useState("Messier");
  const log=new Map(book.history.filter(h=>!mine||h.personal).map(h=>[h.id,h]));
  const ids=new Map(objects.map(t=>[t.id,t]));
  const messiers=objects.filter(t=>/^m\d+$/.test(t.id)).sort((a,b)=>+a.id.slice(1)-+b.id.slice(1));
  const done=messiers.filter(t=>log.has(t.id)).length;
  const list=filter==="Messier"?messiers:filter==="Shortlist"?book.saved.map(id=>ids.get(id)!):[...log.keys()].map(id=>ids.get(id)!);
  return <section className={s.card}>
    <div className={s.row}><button aria-pressed={!mine} onClick={()=>personal(false)}>Everyone</button><button aria-pressed={mine} onClick={()=>personal(true)}>My observations</button></div>
    <h2>{done} of {messiers.length} Messier objects</h2>
    <progress value={done} max={messiers.length}/>
    <p>{log.size} distinct targets · {Array.from(log.values()).reduce((n,r)=>n+(mine?r.personal:r.total),0)} completed sessions. Personal history follows this sign-in. Gold dots mark available gallery photos.</p>
    <div className={s.row}>{["Messier","History","Shortlist"].map(f=><button key={f} onClick={()=>setFilter(f)} aria-pressed={filter===f}>{f}</button>)}</div>
    <div className={filter==="Messier"?s.tiles:s.stack}>{list.filter(Boolean).map(t=>{
      const h=log.get(t.id);
      return <button key={t.id} aria-pressed={!!h} title={t.name} onClick={()=>pick(t.id)}>{t.catalog}{photos.has(t.id)&&<span className={s.gold}> ●</span>}{filter!=="Messier"&&<> · {t.name} {h&&<> · {mine?h.personal:h.total} sessions · first here by {h.discoverer}</>}</>}</button>
    })}</div>{!list.length&&<p>{filter==="Shortlist"?"Save a target on the map to revisit it here.":"Completed observations will appear here."}</p>}
  </section>
}

export default function Explore({state,initial,select,stale}:{state:ObservatoryState;initial:string;select:(t:Target)=>void;stale:boolean}){
  const [page,setPage]=useState(initial?"Darkroom":"Sky map");
  const [base,setBase]=useState(initial);
  const [objects,setObjects]=useState<SkyObject[]>([]),[book,setBook]=useState<Notebook>();
  const [id,setId]=useState(state.captures.find(c=>c.id===initial)?.targetId||state.run?.targetId||"m31");
  const [target,setTarget]=useState<Target>(),[error,setError]=useState(""),[busy,setBusy]=useState(false);
  const [reload,retry]=useState(0);
  const now=Date.parse(state.serverTime),minute=Math.floor(now/60000);
  const index=useMemo(()=>new Map(objects.map(t=>[t.id,t])),[objects]);
  const current=index.get(id)||index.get("m31");
  const deep=current?.type!=="Star";
  const photos=useMemo(()=>new Set(state.captures.map(c=>c.targetId)),[state.captures]);
  useEffect(()=>{
    let ok=true;
    read<SkyObject[]>("?sky=1").then(v=>{if(ok)setObjects(v)}).catch(e=>{if(ok)setError(e.message)});
    return ()=>{ok=false};
  },[reload]);
  useEffect(()=>{
    if(busy)return;
    let ok=true;
    read<Notebook>().then(v=>{if(ok)setBook(v)}).catch(e=>{if(ok)setError(e.message)});
    return ()=>{ok=false};
  },[minute,busy,reload,state.run?.id]);
  useEffect(()=>{
    if(!deep||!current)return;
    let ok=true;
    read<Target[]>("?targets="+encodeURIComponent(current.id)).then(v=>{if(ok)setTarget(v[0])}).catch(e=>{if(ok)setError(e.message)});
    return ()=>{ok=false};
  },[current,minute,deep,reload]);
  async function update(body:unknown){
    if(busy)return false;
    setBusy(true);setError("");
    try{setBook(await read<Notebook>("",body));return true}
    catch(e){setError(e instanceof Error?e.message:"Could not save changes.");return false}
    finally{setBusy(false)}
  }
  const selected=target?.id===id?target:undefined;
  const availability=selected&&targetAvailability(selected,now);
  const history=book?.history.find(h=>h.id===id),saved=book?.saved.includes(id),voted=book?.votes.find(v=>v.mine);
  const pick=(next:string)=>{setId(next);setPage("Sky map")};
  function open(c:Capture){setBase(c.id);setPage("Darkroom")}
  return <div className={s.root}>
    <div className={s.row}>{["Sky map","Collections","Darkroom"].map(p=><button key={p} aria-pressed={p===page} onClick={()=>setPage(p)}>{p}</button>)}
      <small>{state.mode==="simulator"?"Simulator · ":""}{stale?"Status out of date":state.lease?.holderId===state.user.id?"You have control":state.queue.some(q=>q.userId===state.user.id)?"In line · #"+(1+state.queue.findIndex(q=>q.userId===state.user.id)):state.run?.targetName||"No active run"}</small>
    </div>
    {error&&<p role="alert">{error} <button onClick={()=>{setError("");retry(n=>n+1)}}>Retry</button></p>}
    {(!current||!book)&&!error&&<p role="status">Loading the sky over Starfront…</p>}
    {current&&book&&(page==="Darkroom"?<Darkroom captures={state.captures} initial={base} book={book} busy={busy} update={update} objects={objects} simulator={state.mode==="simulator"}/>:
      <div className={s.grid}>
        {page==="Collections"?<Collections objects={objects} book={book} photos={photos} pick={pick}/>:<SkyMap objects={objects} current={current} photos={photos} active={stale?undefined:state.run?.targetId} saved={book.saved} now={now} pick={pick}/>}
        <div className={s.stack}>
          <section className={s.card}>
            <small>{current.catalog} · {current.type} · {current.constellation} {current.magnitude!=null&&"· mag "+current.magnitude}</small>
            <h2>{current.name}</h2>
            <p>{selected?.description}</p>
            <p>Now · {horizon(current,now).altitude.toFixed(1)}° altitude · {horizon(current,now).azimuth.toFixed(1)}° azimuth</p>
            {deep?<><p>{availability?.times||"Checking visibility…"}</p>
              <div className={s.row}><button disabled={busy} aria-pressed={saved} onClick={()=>update({kind:"save",target:id,on:!saved})}>{saved?"Saved ✓":"Shortlist"}</button>
              <button disabled={busy} aria-pressed={id===voted?.id} onClick={()=>update({kind:"vote",target:id,on:id!==voted?.id})}>{id===voted?.id?"Withdraw vote":voted?"Move my vote":"Vote for tonight"}</button></div>
              <button className={s.cta} disabled={!availability?.selectable||!!state.run||stale} onClick={()=>selected&&select(selected)}>Select in Observe →</button>
              {history&&<p>First observed here by {history.discoverer} on {date(history.first)}. {history.total} completed sessions, {history.personal} yours.</p>}
              {state.captures.filter(c=>c.targetId===id).slice(0,3).map(c=><button key={c.id} onClick={()=>open(c)}>Edit · {date(c.capturedAt)} · {c.requestedBy}</button>)}
            </>:<p>Guide star · for identification only</p>}
          </section>
          <Guide key={current.id} current={current} target={selected} state={state} stale={stale} objects={objects} pick={pick}/>
          <section className={s.card}>
            <h3>Tonight’s votes</h3><p>One vote per sign-in. Automatic observing favors eligible picks until they get a turn or noon CT. People in line and scheduled plans take priority.</p>
            {book.votes.length?book.votes.map(v=><button key={v.id} onClick={()=>pick(v.id)} aria-pressed={!!v.mine}>{index.get(v.id)?.name} · {v.votes}{v.mine?" · yours":""}</button>):<small>No votes yet</small>}
          </section>
        </div>
      </div>)}
  </div>
}
