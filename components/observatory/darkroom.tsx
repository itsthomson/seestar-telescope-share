"use client";
import {useEffect,useMemo,useRef,useState} from "react";
import type {Capture} from "@/lib/observatory/types";
import {defaults,fieldOffset,type Settings,type SkyObject,type Notebook} from "@/lib/observatory/sky";
import {adjust,combine,cropBox,histogram,type Pixels} from "@/lib/observatory/darkroom";
import s from "./explore.module.css";

async function load(id:string,simulator:boolean,signal:AbortSignal):Promise<Pixels>{
  let res=await fetch("/api/observatory/export?id="+encodeURIComponent(id),{signal});
  if(!simulator&&res.headers.get("content-type")?.includes("fits")) {
    await res.body?.cancel();
    res=await fetch("/api/observatory/preview?runId="+encodeURIComponent(id),{signal});
  }
  if(!res.ok)throw new Error("This session’s image is unavailable. Choose another capture.");
  const blob=await res.blob();
  if(simulator!==(blob.type.includes("svg")))throw new Error("Unexpected image type. Reload the gallery.");
  const url=URL.createObjectURL(blob);
  try{
    const img=new Image();img.src=url;await img.decode();
    const canvas=document.createElement("canvas");
    const scale=Math.min(1,1600/Math.max(img.naturalWidth,img.naturalHeight));
    canvas.width=simulator?1000:Math.round(img.naturalWidth*scale);
    canvas.height=simulator?700:Math.round(img.naturalHeight*scale);
    const ctx=canvas.getContext("2d")!;
    ctx.drawImage(img,0,0,canvas.width,canvas.height);
    return ctx.getImageData(0,0,canvas.width,canvas.height);
  }finally{URL.revokeObjectURL(url)}
}
const sliders:[keyof Settings,string,number,number][]=[
  ["black","Black point",0,254],["white","White point",1,255],["stretch","Stretch",0,100],
  ["background","Background",0,100],["warmth","Warmth",-100,100],["saturation","Saturation",0,200],
  ["stars","Star reduction",0,100],["denoise","Denoise",0,100],["crop","Crop",0,75],["x","Horizontal",0,100],["y","Vertical",0,100]
];
const label=(c:Capture)=>c.requestedBy+" · "+new Date(c.capturedAt).toLocaleString("en-US",{timeZone:"America/Chicago",month:"short",day:"numeric",hour:"numeric",minute:"2-digit"})+" CT";
type Props={captures:Capture[];initial:string;objects:SkyObject[];book:Notebook;busy:boolean;simulator:boolean;update:(body:unknown)=>Promise<boolean>};
export function Darkroom({captures,initial,objects,book,busy,simulator,update}:Props){
  const [sources,setSources]=useState(()=>[initial||captures[0]?.id].filter(Boolean));
  const [settings,set]=useState(defaults),[compare,toggle]=useState(false),[message,notify]=useState("");
  const [result,show]=useState<{key:string;image:Pixels;matches:number[]}>(),[error,fail]=useState("");
  const [overlay,identify]=useState(false),[angle,rotate]=useState(0),[info,inspect]=useState<SkyObject>();
  const canvas=useRef<HTMLCanvasElement>(null);
  const cache=useRef(new Map<string,Pixels>());
  const key=sources.join(","),base=captures.find(c=>c.id===sources[0]);
  const center=objects.find(t=>t.id===(base?.targetId||book.recipes.find(r=>r.sources[0]===sources[0])?.target));
  const image=result?.key===key?result.image:undefined;
  useEffect(()=>{
    notify("");fail("");show(undefined);inspect(undefined);
    if(!key)return;
    const abort=new AbortController();
    const ids=key.split(",");
    for(const id of cache.current.keys())if(!ids.includes(id))cache.current.delete(id);
    async function build(){
      const frames:Pixels[]=[];
      for(const id of ids){
        const frame=cache.current.get(id)||await load(id,simulator,abort.signal);
        if(abort.signal.aborted)return;
        cache.current.set(id,frame);frames.push(frame);
      }
      show({key,...combine(frames)});
    }
    build().catch(e=>{if(!abort.signal.aborted)fail(e.message)});
    return ()=>abort.abort();
  },[key,simulator]);
  const bins=useMemo(()=>image?histogram(image):[],[image]);
  const options=compare?defaults:settings;
  useEffect(()=>{
    if(!image||!canvas.current)return;
    const out=canvas.current,ctx=out.getContext("2d")!;
    const frame=requestAnimationFrame(()=>{
      const adjusted=adjust(image,options);
      out.width=adjusted.width;out.height=adjusted.height;
      const pixels=ctx.createImageData(out.width,out.height);
      pixels.data.set(adjusted.data);ctx.putImageData(pixels,0,0);
      if(simulator){
        ctx.fillStyle="#07121c";ctx.fillRect(0,out.height-29,out.width,29);
        ctx.fillStyle="#fff";ctx.font="bold 12px system-ui";ctx.fillText("SIMULATED · ILLUSTRATION",10,out.height-10);
      }
    });
    return ()=>cancelAnimationFrame(frame);
  },[image,options,simulator]);
  const marks=useMemo(()=>{
    if(!overlay||!center||!image||simulator)return [];
    const {width,height,left,top}=cropBox(image,options),scale=Math.hypot(image.width,image.height)/4.6;
    const a=angle*Math.PI/180;
    return objects.flatMap(t=>{
      const p=fieldOffset(center,t);if(!p)return [];
      const x=(image.width/2-left+scale*(p.x*Math.cos(a)-p.y*Math.sin(a)))/width;
      const y=(image.height/2-top+scale*(p.y*Math.cos(a)+p.x*Math.sin(a)))/height;
      return x>.08&&x<.92&&y>.06&&y<.94?[{x,y,t}]:[];
    }).sort((a,b)=>Number(b.t===center)-Number(a.t===center)||(a.t.magnitude??15)-(b.t.magnitude??15)).slice(0,14);
  },[overlay,center,image,simulator,options,angle,objects]);
  function choose(ids:string[],recipe=defaults){setSources(ids);set(recipe);toggle(false);identify(false);notify("")}
  function download(){
    canvas.current?.toBlob(blob=>{
      if(!blob)return;
      const link=document.createElement("a");
      link.href=URL.createObjectURL(blob);link.download=(simulator?"simulated-":"")+(center?.id||"sky")+"-"+sources.length+"-edit.png";
      link.click();setTimeout(()=>URL.revokeObjectURL(link.href),10000);
    });
  }
  return <div className={s.grid}>
    <div className={s.stack}>
      <section className={s.card}>
        <h2>{center?.name||"Choose a capture"}</h2>
        <select value={sources[0]||""} aria-label="Capture to edit" onChange={e=>choose([e.target.value])}>
          {!base&&<option disabled value={sources[0]||""}>{key?"Shared edit":"Select a gallery image"}</option>}
          {captures.map(c=><option value={c.id} key={c.id}>{c.targetName} · {label(c)}</option>)}
        </select>
        {error?<p role="alert">{error}</p>:image?<><div className={s.stage}>
          <canvas ref={canvas} aria-label={simulator?"Simulated image":"Edited capture"}/>
          {marks.map(({x,y,t})=><button style={{left:x*100+"%",top:y*100+"%"}} key={t.id} onPointerEnter={()=>inspect(t)} onFocus={()=>inspect(t)} onClick={()=>inspect(t)}>{t.type==="Star"?t.name:t.catalog}</button>)}
        </div>
        <small>{simulator?"SIMULATED · ":""}{image.width} × {image.height} working image · {sources.length} session{sources.length===1?"":"s"} {result?.matches.length?"· matched stars per alignment "+result.matches.join(", "):""}</small>
        <div className={s.row}>
          <button aria-pressed={compare} onClick={()=>toggle(!compare)}>{compare?"Show edit":"Show unedited"}</button>
          {!simulator&&<button aria-pressed={overlay} onClick={()=>identify(!overlay)}>Identify field</button>}
          <button disabled={compare} onClick={download}>Save PNG</button>
        </div>
        {overlay&&<><p>Estimated catalog positions, assuming a centered 4.6° diagonal field. Verify orientation against the stars. No plate solution is available.</p>
          <label className={s.row}>Rotation<input type="range" min={-180} max={180} value={angle} onChange={e=>rotate(+e.target.value)}/>{angle}°</label>
          {info&&<p>{info.name} · {info.type} · {info.constellation} · {info.catalog} {info.magnitude!=null&&"· mag "+info.magnitude}</p>}</>}
        </>:<p>{key?"Loading and aligning…":"Open an image here after the first capture."}</p>}
        {center&&<details open={sources.length>1||undefined}><summary>Combine sessions · {sources.length} of 6</summary>
          <p>Pick more images of {center.name}. This browser aligns stars and averages overlapping display pixels. Originals stay unchanged.</p>
          {captures.filter(c=>c.targetId===center.id&&c.id!==sources[0]).map(c=><label className={s.row} key={c.id}>
            <input type="checkbox" checked={sources.includes(c.id)} disabled={!sources.includes(c.id)&&sources.length>=6} onChange={e=>setSources(e.target.checked?[...sources,c.id]:sources.filter(id=>id!==c.id))}/>{label(c)}
          </label>)}
          {sources.length===1&&!captures.some(c=>c.targetId===center.id&&c.id!==sources[0])&&<small>No other sessions in this gallery yet.</small>}
          {sources.length>1&&<button onClick={()=>setSources(sources.slice(0,1))}>Use first image only</button>}
        </details>}
      </section>
      <section className={s.card}><h3>Community edits</h3>
        {!book.recipes.length&&<p>Share the first edit. Anyone here can open your settings and make their own version.</p>}
        {book.recipes.map(r=><div className={s.row} key={r.id}>
          <button onClick={()=>choose(r.sources,r.settings)}>{r.target.toUpperCase()} · {r.author} · {r.sources.length}×</button>
          <button disabled={busy} aria-label={"Like edit by "+r.author} aria-pressed={!!r.liked} onClick={()=>update({kind:"like",id:r.id,on:!r.liked})}>♥ {r.likes}</button>
          {!!r.mine&&<button disabled={busy} onClick={()=>update({kind:"remove",id:r.id})}>Unshare</button>}
        </div>)}
      </section>
    </div>
    <section className={s.card}>
      <div className={s.row}><h3>Adjustments</h3><button onClick={()=>{set(defaults);toggle(false);notify("")}}>Reset</button></div>
      <div className={s.hist} aria-label="Input luminance histogram">{bins.map((v,i)=><i key={i} style={{height:100*Math.sqrt(v/Math.max(1,...bins))+"%"}}/>)}</div>
      {sliders.map(([name,title,min,max])=><label key={name} className={s.knob}>{title}<input type="range" disabled={!image||compare||(!settings.crop&&["x","y"].includes(name))} min={name==="white"?settings.black+1:min} max={name==="black"?settings.white-1:max} value={settings[name]} onChange={e=>{set({...settings,[name]:+e.target.value});notify("")}}/><output>{settings[name]}</output></label>)}
      <button className={s.cta} disabled={!image||!center||busy||compare} onClick={async()=>{if(await update({kind:"publish",sources,settings,target:center?.id}))notify("Shared with the observatory.")}}>Share edit</button>
      <small role="status">{message||"Sharing replaces your previous edit of this base image. Others need access to the source sessions to reopen it."}</small>
    </section>
  </div>
}
