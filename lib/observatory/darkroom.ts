import type {Settings} from "./sky.ts";

export type Pixels={width:number;height:number;data:Uint8ClampedArray};
export type Point={x:number;y:number};
export type Alignment={a:number;b:number;x:number;y:number;matches:number};
const luminance=(data:Uint8ClampedArray,i:number)=>(data[i]+2*data[i+1]+data[i+2])/4;
export function histogram({data}:Pixels){
  const bins=Array<number>(64).fill(0);
  for(let i=0;i<data.length;i+=4)bins[Math.floor(luminance(data,i)/4)]++;
  return bins;
}

export function cropBox(image:Pixels,s:Settings){
  const width=Math.round(image.width*(1-s.crop/100)),height=Math.round(image.height*(1-s.crop/100));
  return {width,height,left:Math.round((image.width-width)*s.x/100),top:Math.round((image.height-height)*s.y/100)};
}

// Independent, non-destructive adjustments on the decoded display image.
export function adjust(image:Pixels,s:Settings){
  const {width,height,left,top}=cropBox(image,s),data=new Uint8ClampedArray(width*height*4);
  const src=image.data,stride=image.width*4,amount=s.stretch*.35;
  const map=Array.from({length:256},(_,i)=>{
    const value=Math.max(0,Math.min(1,(i-s.black)/(s.white-s.black)));
    return 255*(amount?Math.asinh(amount*value)/Math.asinh(amount):value);
  });
  const balance=[1+s.warmth*.003,1,1-s.warmth*.003];
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
    const i=(y+top)*stride+(x+left)*4,j=(y*width+x)*4;
    const light=luminance(src,i);
    const inner=(y+top)>0&&(y+top)<image.height-1&&(x+left)>0&&(x+left)<image.width-1;
    for(let c=0;c<3;c++){
      const k=i+c;
      let v=src[k];
      if(inner&&(s.denoise||s.stars)){
        const mean=(src[k-4]+src[k+4]+src[k-stride]+src[k+stride])/4;
        const smooth=Math.max(0,1-Math.abs(v-mean)/42)*s.denoise/100;
        const shrink=Math.max(0,Math.min(1,(light-90)/90))*s.stars/100;
        v+=(mean-v)*Math.max(smooth,v>mean?shrink:0);
      }
      v=(light+(v-light)*s.saturation/100)*balance[c]-s.background*.45*(1-light/255);
      data[j+c]=map[Math.max(0,Math.min(255,Math.round(v)))];
    }
    data[j+3]=255;
  }
  return {data,width,height};
}

// Select isolated compact peaks in each tile so a bright core cannot dominate the fit.
export function peaks({width:w,height:h,data}:Pixels){
  const tiles=new Map<number,Point&{score:number}>();
  for(let y=5;y<h-5;y++)for(let x=5;x<w-5;x++){
    const i=(y*w+x)*4,v=luminance(data,i);
    if(v<45||v<luminance(data,i-4)||v<luminance(data,i+4)||v<luminance(data,i-4*w)||v<luminance(data,i+4*w))continue;
    const score=v-Math.max(luminance(data,i-16),luminance(data,i+16),luminance(data,i-w*16),luminance(data,i+w*16));
    const tile=Math.floor(x*12/w)+12*Math.floor(y*12/h);
    if(score<30||score<=(tiles.get(tile)?.score??0))continue;
    tiles.set(tile,{x,y,score});
  }
  return [...tiles.values()].sort((a,b)=>b.score-a.score).slice(0,40);
}

export function transform(t:Alignment,p:Point){
  return {x:t.a*p.x-t.b*p.y+t.x,y:t.b*p.x+t.a*p.y+t.y};
}

// Hypothesize a similarity from two stars, then require independent one-to-one matches.
export function register(base:Point[],other:Point[]):Alignment|null{
  if(base.length<7||other.length<7)return null;
  const pairs=(points:Point[])=>points.slice(0,16).flatMap(p=>points.slice(0,16).flatMap(q=>{
    const dx=q.x-p.x,dy=q.y-p.y,len=dx*dx+dy*dy;
    return len<3600?[]:[{p,dx,dy,len}];
  }));
  const candidates=pairs(other);
  let best:Alignment|null=null,runner=0,bestError=Infinity;
  for(const p of pairs(base))for(const q of candidates){
    if(Math.abs(q.len/p.len-1)>.12)continue;
    const a=(q.dx*p.dx+q.dy*p.dy)/p.len,b=(q.dy*p.dx-q.dx*p.dy)/p.len;
    const t={a,b,x:q.p.x-a*p.p.x+b*p.p.y,y:q.p.y-b*p.p.x-a*p.p.y,matches:0};
    const used=new Set<number>();
    let error=0;
    for(const star of base){
      const point=transform(t,star);
      let dist=6.25,hit=-1;
      for(let j=0;j<other.length;j++){
        const d=(point.x-other[j].x)**2+(point.y-other[j].y)**2;
        if(d<dist&&!used.has(j)){dist=d;hit=j}
      }
      if(hit>=0){used.add(hit);error+=dist;t.matches++}
    }
    if(t.matches<5)continue;
    const distinct=best&&(Math.hypot(t.x-best.x,t.y-best.y)>8||Math.hypot(t.a-best.a,t.b-best.b)>.015);
    if(!best||t.matches>best.matches||t.matches===best.matches&&error<bestError){
      if(best&&distinct)runner=Math.max(runner,best.matches);
      best=t;bestError=error;
    }else if(distinct)runner=Math.max(runner,t.matches);
  }
  return best&&best.matches>=Math.max(7,.25*Math.min(base.length,other.length),runner+2)?best:null;
}

export function combine(frames:Pixels[]){
  const [first,...others]=frames;
  if(!others.length)return {image:first,matches:[]};
  const points=peaks(first),{width,height}=first;
  const transforms=others.map(frame=>{
    const t=register(points,peaks(frame));
    if(!t)throw new Error("No unique star alignment. Try a different session with more overlapping stars.");
    return t;
  });
  const data=new Uint8ClampedArray(first.data.length);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
    const i=(y*width+x)*4;
    let r=first.data[i],g=first.data[i+1],b=first.data[i+2],n=1;
    for(let j=0;j<others.length;j++){
      const frame=others[j],p=transform(transforms[j],{x,y});
      const u=Math.round(p.x),v=Math.round(p.y);
      if(u<0||v<0||u>=frame.width||v>=frame.height)continue;
      const k=(v*frame.width+u)*4;
      r+=frame.data[k];g+=frame.data[k+1];b+=frame.data[k+2];n++;
    }
    data[i]=r/n;data[i+1]=g/n;data[i+2]=b/n;data[i+3]=255;
  }
  return {image:{data,width,height},matches:transforms.map(t=>t.matches)};
}
