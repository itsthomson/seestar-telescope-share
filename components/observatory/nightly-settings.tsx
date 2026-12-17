"use client";
import { useEffect, useState } from "react";
import { Moon, RefreshCw } from "lucide-react";
import AutoPlanSettings from "./autoplan-settings";
type Status={configured:boolean;enabled:boolean;status:string;blockedReason:string;checkedAt:string|null};
export default function NightlySettings() {
  const [state,setState]=useState<Status|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState("");
  async function load(enabled?:boolean) {
    setBusy(true);setError("");
    try {
      const response=await fetch("/api/observatory/nightly",{credentials:"same-origin",cache:"no-store",signal:AbortSignal.timeout(15000),
        ...(enabled===undefined?{}:{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({enabled})})});
      const value:unknown=await response.json();
      if(!response.ok || !value || typeof value!=="object" || !("configured" in value))throw new Error(value && typeof value==="object" && "error" in value && typeof value.error==="string"?value.error:"Nightly observing status is unavailable.");
      setState(value as Status);
    }catch(failure){setError(failure instanceof Error?failure.message:"Nightly observing status is unavailable.");}
    finally{setBusy(false);}
  }
  useEffect(()=>{void load();const timer=setInterval(()=>void load(),30000);return ()=>clearInterval(timer);},[]);
  const stale=state?.checkedAt && Date.now()-Date.parse(state.checkedAt)>120_000;
  return <section className="panel access-panel" aria-labelledby="nightly-title">
    <div className="panel-heading"><h2 id="nightly-title">Nightly observing</h2><Moon size={18}/></div>
    <p className="settings-description">Photograph the night sky at Starfront using automatic target selection or an imported Seestar AutoPlan. Starts after 10 minutes without human control or a waiting observer.</p>
    <p className="settings-description">Join the queue to get priority. The autopilot confirms a stop and releases control before your turn. Roof safety and full observing windows are checked for every capture.</p>
    <p role="status">{!state?"Checking…":state.blockedReason?"Paused — an observation or command needs confirmation.":stale?"Worker status is stale. New captures need verification.":!state.configured?"Awaiting server activation":state.enabled?`Enabled · ${state.status.replaceAll("_"," ")}`:"Paused"}</p>
    {error && <p role="alert">{error}</p>}
    <div style={{display:"flex",flexWrap:"wrap",gap:8,marginTop:16}}>
      <button className="button button-primary" disabled={busy || !state?.configured} onClick={()=>void load(!state?.enabled)}>{busy?"Updating…":state?.enabled?"Pause nightly observing":"Enable nightly observing"}</button>
      {state?.blockedReason && state.enabled && <button className="button button-outline" disabled={busy} onClick={()=>void load(true)}>Resume after confirmation</button>}
      <button className="button button-outline" disabled={busy} onClick={()=>void load()} aria-label="Refresh nightly observing status"><RefreshCw size={14}/></button>
    </div>
    <AutoPlanSettings/>
  </section>;
}
