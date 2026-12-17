"use client";
import { useEffect, useState } from "react";
import styles from "./autoplan.module.css";

type Plan={id:string;name:string;night:string;repeat:boolean;previewNight:string;items:{targetId:string;catalog:string;name:string;durationMinutes:number}[];windows:{startsAt:string|null;endsAt:string|null}[]};
type Settings={revision:number;active:Plan|null;draft:Plan|null};
const time=(value:string)=>new Intl.DateTimeFormat("en-US",{timeZone:"America/Chicago",hour:"numeric",minute:"2-digit"}).format(new Date(value));
function Windows({plan}:{plan:Plan}) {
  return <div className={styles.tableWrap}><table className={styles.table}><caption>{plan.previewNight} · Starfront CT</caption><thead><tr><th>Object</th><th>Capture window</th></tr></thead><tbody>{plan.items.map((item,index)=>{
    const window=plan.windows[index];
    return <tr key={`${item.targetId}-${index}`}><td><strong>{item.catalog}</strong><span>{item.name}</span></td><td>{window?.startsAt && window.endsAt?`${time(window.startsAt)} – ${time(window.endsAt)}`:"Skipped: daylight saving clock change"}<span>{item.durationMinutes} min scheduled</span></td></tr>;
  })}</tbody></table></div>;
}
export default function AutoPlanSettings() {
  const [state,setState]=useState<Settings|null>(null),[link,setLink]=useState(""),[repeat,setRepeat]=useState(true),[busy,setBusy]=useState(false),[error,setError]=useState("");
  async function load(body?:Record<string,unknown>) {
    setBusy(true);setError("");
    try {
      const response=await fetch("/api/observatory/autoplan",{credentials:"same-origin",cache:"no-store",signal:AbortSignal.timeout(20000),...(body?{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)}:{})});
      const value:unknown=await response.json();
      if(!response.ok || !value || typeof value!=="object" || !("revision" in value) || typeof value.revision!=="number")throw new Error(value && typeof value==="object" && "error" in value && typeof value.error==="string"?value.error:"AutoPlan settings are unavailable.");
      setState(value as Settings);
    }catch(failure){setError(failure instanceof Error?failure.message:"AutoPlan settings are unavailable.");}
    finally{setBusy(false);}
  }
  useEffect(()=>{void load();},[]);
  const draft=state?.draft,active=state?.active;
  const alreadyActive=Boolean(draft && active?.id===draft.id && active.repeat===repeat);
  return <div className={styles.settings}>
    <h3>Seestar AutoPlan</h3>
    <p className="settings-description">Generate a plan in the Seestar app, share it, then paste the plan link here.</p>
    <form className={styles.importForm} onSubmit={event=>{event.preventDefault();void load({action:"import",link});}}>
      <label htmlFor="seestar-plan-link">Plan share link</label>
      <div className={styles.inputRow}><input id="seestar-plan-link" type="text" value={link} onChange={event=>setLink(event.target.value)} placeholder="https://app.zwoastro.com/Seestar/plan?id=…" maxLength={2048} autoComplete="off" spellCheck={false}/><button className="button button-outline" disabled={busy||!link.trim()}>Preview plan</button></div>
    </form>
    {error && <p role="alert">{error}</p>}
    {draft && <div className={styles.preview}>
      <h4>{draft.name}</h4>
      <p className="settings-description">Times are interpreted in Starfront Central Time. Imports targets and schedule; uses this app’s standard capture settings. Exposure, filter, autofocus and parking settings from Seestar are not imported. Captures run in separate 5–15 minute blocks within each window.</p>
      <Windows plan={draft}/>
      <label className={styles.repeat}><input type="checkbox" checked={repeat} onChange={event=>setRepeat(event.target.checked)}/>Repeat these clock times nightly</label>
      <p className="settings-description">Visibility and roof safety are checked each time. Missed or unsafe windows are skipped. People keep priority.</p>
      <button className="button button-primary" disabled={busy||!state||alreadyActive} onClick={()=>void load({action:"activate",draftId:draft.id,revision:state!.revision,repeat})}>{alreadyActive?"Plan is active":`Use this plan ${repeat?"nightly":"for one night"}`}</button>
    </div>}
    {state && <div className={styles.active} role="status"><strong>{active?`Active: ${active.name}`:"Automatic target selection"}</strong><p className="settings-description">{active?`${active.repeat?"Repeats nightly":"One observing night"} · ${active.items.length} targets · CT. Nightly observing must be enabled above. No captures run outside this schedule.`:"The autopilot chooses from featured and recently captured targets when their observing windows are open."}</p></div>}
    {active && <><details><summary>View active schedule</summary><Windows plan={active}/></details><button className="button button-outline" disabled={busy} onClick={()=>void load({action:"automatic",revision:state!.revision})}>Use automatic target selection</button></>}
  </div>;
}
