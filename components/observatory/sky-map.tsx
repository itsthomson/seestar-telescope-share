"use client";
import {useEffect,useMemo,useRef,useState} from "react";
import {fieldOffset,horizon,type SkyObject} from "@/lib/observatory/sky";
import s from "./explore.module.css";

const clock=new Intl.DateTimeFormat("en-US",{timeZone:"America/Chicago",weekday:"short",hour:"numeric",minute:"2-digit"});
const messier=(id:string)=>/^m\d+$/.test(id);
const clean=(q:string)=>q.toLowerCase().replace(/[^a-z0-9]/g,"");
type Point={t:SkyObject;x:number;y:number;major:boolean};
export function SkyMap({objects,current,active,photos,saved,now,pick}:{
  objects:SkyObject[];current:SkyObject;active?:string;photos:Set<string>;saved:string[];now:number;pick:(id:string)=>void
}){
  const [offset,setOffset]=useState(0),[field,setField]=useState(false);
  const [query,search]=useState(""),[group,filter]=useState("All"),[hover,setHover]=useState<SkyObject>();
  const ref=useRef<HTMLCanvasElement>(null);
  const ms=Math.floor(now/30000)*30000+offset*60000;
  const height=horizon(current,ms).altitude;
  const matches=useMemo(()=>{
    const q=clean(query);
    return objects.filter(t=>(group==="All"||t.type===group||group==="Saved"&&saved.includes(t.id)||group==="Messier"&&messier(t.id))&&
      (!q||clean(t.catalog+" "+t.name+" "+(t.constellation||"")).includes(q)))
      .sort((a,b)=>Number(b.id===q)-Number(a.id===q)||Number(messier(b.id))-Number(messier(a.id))||(a.magnitude??16)-(b.magnitude??16));
  },[group,query,objects,saved]);
  const points=useMemo(()=>{
    const all:Point[]=[];
    for(const t of new Set([...matches,current,...objects.filter(t=>t.id===active)])){
      const pos=field?fieldOffset(current,t):horizon(t,ms);
      if(!pos)continue;
      const scale=field?95:283,x=320+pos.x*scale,y=320+pos.y*scale;
      if(field?x<8||x>632||y<8||y>632:Math.hypot(pos.x,pos.y)>1)continue;
      all.push({t,x,y,major:t.id===current.id||t.id===active||photos.has(t.id)||saved.includes(t.id)});
    }
    return all;
  },[matches,field,current,objects,active,ms,photos,saved]);
  useEffect(()=>{
    const ctx=ref.current?.getContext("2d");
    if(!ctx)return;
    ctx.setTransform(2,0,0,2,0,0);
    const bg=ctx.createRadialGradient(320,320,10,320,320,365);
    bg.addColorStop(0,"#142637");bg.addColorStop(1,"#070f18");ctx.fillStyle=bg;ctx.fillRect(0,0,640,640);
    const circle=(x:number,y:number,r:number)=>{ctx.beginPath();ctx.arc(x,y,r,0,Math.PI*2)};
    ctx.lineWidth=1;ctx.strokeStyle="#8ab4c52e";ctx.fillStyle="#bed9de";ctx.font="13px system-ui";
    if(!field){
      for(const i of [1,2,3]){circle(320,320,i*283/3);ctx.stroke()}
      for(let i=0;i<12;i++){const a=i*Math.PI/6;ctx.beginPath();ctx.moveTo(320,320);ctx.lineTo(320+283*Math.sin(a),320+283*Math.cos(a));ctx.stroke()}
      ctx.fillText("N",315,24);ctx.fillText("S",316,627);ctx.fillText("E",16,325);ctx.fillText("W",612,325);
      ctx.fillStyle="#849cad";ctx.fillText("30°",325,128);ctx.fillText("60°",325,222);
    }else{
      ctx.strokeStyle="#a7dbc5a8";ctx.setLineDash([6,5]);ctx.strokeRect(213,130,214,380);ctx.setLineDash([]);
      ctx.fillText("N ↑    E ←",18,28);
    }
    for(const {x,y,t,major} of points){
      const star=t.type==="Star";
      ctx.fillStyle=photos.has(t.id)?"#f0c787":saved.includes(t.id)?"#b8a5ee":star?"#f2f6ff":t.type==="Galaxy"?"#90bce3":"#92d6be";
      ctx.globalAlpha=major||field||matches.length<100?1:star?.8:messier(t.id)?.93:.32;
      circle(x,y,major?3.6:star?Math.max(.65,2.55-(t.magnitude??6)*.31):messier(t.id)||field?2.1:1);
      ctx.fill();
    }
    ctx.globalAlpha=1;
    const placed:{x:number;y:number}[]=[];
    for(const {t,x,y,major} of [...points].sort((a,b)=>Number(b.major)-Number(a.major))){
      if(t===current||t.id===active){
        ctx.strokeStyle=t.id===active?"#9bf3cc":"#fff";circle(x,y,10);ctx.stroke();
        if(t.id===active){ctx.strokeRect(x-15,y,30,.5);ctx.strokeRect(x,y-15,.5,30)}
      }
      if(!major&&!field&&matches.length>100&&!messier(t.id)&&(t.magnitude??9)>1.5)continue;
      if(placed.some(p=>Math.abs(x-p.x)<100&&Math.abs(y-p.y)<23))continue;
      placed.push({x,y});
      const label=t.type==="Star"?t.name:t.catalog;
      ctx.fillStyle=major?"#ffedc8":"#b1c8d9";ctx.font="13px system-ui";
      ctx.shadowColor="#000";ctx.shadowBlur=4;ctx.fillText(label,Math.min(630-ctx.measureText(label).width,x+10),Math.max(18,y-8));ctx.shadowBlur=0;
    }
  },[points,current,active,field,matches.length]);
  function nearest(e:React.PointerEvent<HTMLCanvasElement>|React.MouseEvent<HTMLCanvasElement>){
    const b=e.currentTarget.getBoundingClientRect(),x=(e.clientX-b.left)*640/b.width,y=(e.clientY-b.top)*640/b.height;
    let score=14,hit:SkyObject|undefined;
    for(const p of points){
      const d=Math.hypot(x-p.x,y-p.y)-(p.major||messier(p.t.id)?3:0);
      if(d<score){score=d;hit=p.t}
    }
    return hit;
  }
  return <section className={s.card}>
    <div className={s.row}><input type="search" placeholder="Find M31, Sirius, a constellation…" aria-label="Search sky" value={query} onChange={e=>search(e.target.value)}/>
      <select aria-label="Filter map" value={group} onChange={e=>filter(e.target.value)}>{["All","Saved","Messier","Galaxy","Nebula","Star cluster","Star"].map(g=><option key={g}>{g}</option>)}</select>
    </div>
    <div className={s.strip}>{matches.slice(0,24).map(t=><button key={t.id} aria-pressed={current.id===t.id} onClick={()=>pick(t.id)}>{t.type==="Star"?t.name:t.catalog}</button>)}{!matches.length&&"No matching objects"}</div>
    <div className={s.row}><button aria-pressed={!field} onClick={()=>setField(false)}>All sky</button><button aria-pressed={field} onClick={()=>setField(true)}>Finder</button><small>{clock.format(ms)} CT · {height.toFixed(1)}° altitude</small></div>
    <canvas className={s.map} ref={ref} width={1280} height={1280} aria-label="Sky chart, north up. Use search and the object list to select by keyboard." onPointerMove={e=>setHover(nearest(e))} onPointerLeave={()=>setHover(undefined)} onClick={e=>{const t=nearest(e);if(t)pick(t.id)}}/>
    <div className={s.legend}>{hover?`${hover.catalog} · ${hover.name} · ${hover.type}`:field?"Approximate 4.6° diagonal frame · orientation may differ":<><span>● Gallery</span> · <b>● Saved</b> · ⊕ Run target · ○ Selected</>}</div>
    <div className={s.row}><button onClick={()=>setOffset(0)} aria-pressed={!offset}>Now</button><input aria-label="Minutes from now" type="range" min="0" step="15" max="1440" value={offset} onChange={e=>setOffset(+e.target.value)}/><small>+24h</small></div>
    <small>Starfront · {field?"Target-centered field":"Horizon to zenith, rings every 30°"}. Positions are calculated. The crosshair marks the run target, not measured pointing. <a href="/sky-credits.txt" target="_blank" rel="noreferrer">Star credits</a></small>
  </section>
}
