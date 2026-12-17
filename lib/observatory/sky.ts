import type {Target} from "./types.ts";

export type SkyObject = Pick<Target,"id"|"catalog"|"name"|"type"|"raHours"|"decDegrees"|"magnitude"|"constellation">;
export type Observation = {id:string; total:number; personal:number; first:number; last:number; discoverer:string};
export type Settings = typeof defaults;
export const defaults={black:0,white:255,stretch:0,background:0,warmth:0,saturation:100,stars:0,denoise:0,crop:0,x:50,y:50};
export type Recipe = {id:string; author:string; sources:string[]; target:string; settings:Settings; likes:number; liked:number; mine:number};
export type Notebook = {history:Observation[]; saved:string[]; votes:{id:string;votes:number;mine:number}[]; recipes:Recipe[]};
const rad=Math.PI/180;

// Equator of date to azimuthal equidistant projection. Looking up puts east on the left.
export function horizon(t:SkyObject,ms:number){
  const hour=(280.46061837+360.98564736629*(ms/86400000-10957.5)-99.3817-15*t.raHours)*rad;
  const lat=31.5475*rad,dec=t.decDegrees*rad;
  const east=-Math.cos(dec)*Math.sin(hour);
  const north=Math.cos(lat)*Math.sin(dec)-Math.sin(lat)*Math.cos(dec)*Math.cos(hour);
  const up=Math.sin(lat)*Math.sin(dec)+Math.cos(lat)*Math.cos(dec)*Math.cos(hour);
  const altitude=Math.atan2(up,Math.hypot(east,north))/rad;
  const a=Math.atan2(east,north),r=1-altitude/90;
  return {x:-r*Math.sin(a),y:-r*Math.cos(a),altitude,azimuth:(a/rad+360)%360};
}

// Tangent-plane offsets in degrees for a north-up, east-left finder.
export function fieldOffset(center:SkyObject,t:SkyObject){
  const d=(t.raHours-center.raHours)*15*rad,b=t.decDegrees*rad,a=center.decDegrees*rad;
  const z=Math.sin(a)*Math.sin(b)+Math.cos(a)*Math.cos(b)*Math.cos(d);
  if(z<0.99)return null;
  return {x:-Math.cos(b)*Math.sin(d)/z/rad,y:(Math.sin(a)*Math.cos(b)*Math.cos(d)-Math.cos(a)*Math.sin(b))/z/rad};
}
