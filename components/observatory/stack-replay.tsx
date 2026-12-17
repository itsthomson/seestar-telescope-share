"use client";
import {useEffect,useState} from "react";
import type {DisplayedPreview} from "./live-preview";
import type {ObservingRun} from "@/lib/observatory/types";
import s from "./explore.module.css";

type Frame={src:string;revision:string;time:string;label:string;runId:string};
export default function StackReplay({image,run}:{image:DisplayedPreview|null;run?:ObservingRun|null}){
  const [frames,setFrames]=useState<Frame[]>([]),[index,seek]=useState(0),[playing,play]=useState(false);
  const runId=run?.id,title=run?.targetName;
  useEffect(()=>{
    if(runId){setFrames([]);seek(0);play(false)}
  },[runId]);
  useEffect(()=>{
    if(!image||!runId||image.runId!==runId)return;
    const img=new Image();
    img.onload=()=>{
      const canvas=document.createElement("canvas"),ratio=Math.min(1,720/Math.max(img.width,img.height));
      canvas.width=Math.round(img.width*ratio);canvas.height=Math.round(img.height*ratio);
      const ctx=canvas.getContext("2d");if(!ctx)return;
      ctx.drawImage(img,0,0,canvas.width,canvas.height);
      const frame={runId,src:canvas.toDataURL("image/jpeg",.8),revision:image.revision,time:image.observedAt,label:`${title} · frames ${image.frameStart}–${image.frameEnd}`};
      setFrames(old=>{
        if(old.some(f=>f.revision===frame.revision))return old;
        const next=[...old,frame];
        // Keep the first and latest frames, thinning the densest interval.
        if(next.length>40){
          const gap=(i:number)=>Date.parse(next[i+1].time)-Date.parse(next[i-1].time);
          let drop=1;
          for(let i=2;i<next.length-1;i++)if(gap(i)<gap(drop))drop=i;
          next.splice(drop,1);
        }
        return next;
      });
    };
    img.src=image.src;
    return ()=>{img.onload=null};
  },[image,runId,title]);
  useEffect(()=>{
    if(!playing||frames.length<2)return;
    const timer=setInterval(()=>seek(i=>(i+1)%frames.length),700);
    return ()=>clearInterval(timer);
  },[playing,frames.length]);
  const frame=frames[index];
  if(frames.length<2||!frame||runId&&frame.runId!==runId)return null;
  return <details className={s.root+" "+s.card} onToggle={e=>{if(!e.currentTarget.open)play(false)}}>
    <summary>Stack replay · {frames.length} verified previews</summary>
    <img className={s.replay} src={frame.src} alt={frame.label}/>
    <div className={s.row}><button onClick={()=>play(!playing)}>{playing?"Pause":"Play"}</button>
      <input type="range" aria-label="Replay frame" min={0} max={frames.length-1} value={index} onChange={e=>{play(false);seek(+e.target.value)}}/>
      <small>{index+1} / {frames.length}</small>
    </div>
    <small>{frame.label} · {new Date(frame.time).toLocaleTimeString("en-US",{timeZone:"America/Chicago"})} CT · sampled while Observe was open on this device</small>
  </details>
}
