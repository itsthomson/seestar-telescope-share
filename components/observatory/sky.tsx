"use client";

import { useId } from "react";

export function Sky({ target = "M31", className = "", compact = false }: { target?: string; className?: string; compact?: boolean }) {
  const id = useId().replace(/:/g, "");
  const hue = (target.includes("42") || target.includes("7000")) ? "orion" : target.includes("45") ? "pleiades" : target.includes("13") ? "cluster" : "andromeda";
  const stars = Array.from({ length: compact ? 65 : 290 }, (_, i) => {
    const s = Math.sin(i * 147.73 + 9.87) * 43758.5453;
    const t = Math.sin(i * 76.13 + 18.2) * 17654.7351;
    return { x: (s - Math.floor(s)) * 1200, y: (t - Math.floor(t)) * 740, r: i % 31 === 0 ? 1.9 : i % 9 === 0 ? 1.1 : 0.55, o: 0.22 + (i % 8) * 0.085 };
  });
  return <svg className={`sky-art ${className}`} viewBox="0 0 1200 740" role="img" aria-label={`Illustrative ${target} starfield. Simulated preview, not telescope output.`} preserveAspectRatio="xMidYMid slice">
    <defs>
      <radialGradient id={`${id}bg`}><stop stopColor="#13202d"/><stop offset="1" stopColor="#03080e"/></radialGradient>
      <radialGradient id={`${id}halo`}><stop stopColor={hue === "orion" ? "#b47b96" : "#8d8c9d"} stopOpacity=".58"/><stop offset=".35" stopColor={hue === "pleiades" ? "#6086b6" : "#78889e"} stopOpacity=".31"/><stop offset=".7" stopColor="#647e97" stopOpacity=".14"/><stop offset="1" stopColor="#697b9d" stopOpacity="0"/></radialGradient>
      <radialGradient id={`${id}core`}><stop stopColor="#ffedc4" stopOpacity=".95"/><stop offset=".14" stopColor="#f8d9ab" stopOpacity=".85"/><stop offset=".35" stopColor="#cfb999" stopOpacity=".62"/><stop offset="1" stopColor="#b3a4a4" stopOpacity="0"/></radialGradient>
      <filter id={`${id}blur`} x="-60%" y="-80%" width="220%" height="260%"><feGaussianBlur stdDeviation="17"/></filter>
      <filter id={`${id}soft`} x="-100%" y="-100%" width="300%" height="300%"><feGaussianBlur stdDeviation="4"/></filter>
      <filter id={`${id}cloud`} x="-30%" y="-80%" width="160%" height="260%"><feTurbulence type="fractalNoise" baseFrequency=".017 .034" numOctaves="3" seed="11"/><feColorMatrix type="saturate" values="0"/><feComponentTransfer><feFuncA type="linear" slope=".25"/></feComponentTransfer><feComposite in2="SourceGraphic" operator="in"/></filter>
      <radialGradient id={`${id}vignette`}><stop offset=".35" stopColor="#000" stopOpacity="0"/><stop offset="1" stopColor="#000" stopOpacity=".48"/></radialGradient>
    </defs>
    <rect width="1200" height="740" fill={`url(#${id}bg)`}/>
    <ellipse cx="620" cy="383" rx="390" ry="220" fill="#31435e" opacity=".12" filter={`url(#${id}blur)`}/>
    {hue === "andromeda" && <g transform="translate(610 370) rotate(-29)">
      <ellipse rx="445" ry="153" fill={`url(#${id}halo)`}/>
      <ellipse rx="342" ry="83" fill="#acacb7" opacity=".22" filter={`url(#${id}blur)`}/>
      <ellipse rx="310" ry="92" fill="#bec0cb" opacity=".32" filter={`url(#${id}cloud)`}/>
      <path d="M-340 27C-215-53-127-46 0-7S221 61 340-27" fill="none" stroke="#080f18" strokeWidth="17" opacity=".55" filter={`url(#${id}soft)`}/>
      <path d="M-318 3C-188-87-74-70 54-26S223 31 310-12" fill="none" stroke="#202a39" strokeWidth="13" opacity=".58" filter={`url(#${id}soft)`}/>
      <path d="M-300 55C-160-8-44 4 45 33S230 60 304 5" fill="none" stroke="#ccbdac" strokeWidth="7" opacity=".17" filter={`url(#${id}soft)`}/>
      <ellipse rx="164" ry="61" fill={`url(#${id}core)`}/>
      <ellipse rx="57" ry="24" fill="#fbe3b4" opacity=".54" filter={`url(#${id}blur)`}/>
      <ellipse rx="17" ry="10" fill="#ffebc5" opacity=".5" filter={`url(#${id}soft)`}/>
      <ellipse cx="-150" cy="-103" rx="35" ry="17" fill={`url(#${id}core)`} opacity=".65"/>
      <ellipse cx="199" cy="116" rx="22" ry="18" fill={`url(#${id}core)`} opacity=".6"/>
    </g>}
    {hue === "orion" && <g transform="translate(610 365)">
      <ellipse rx="275" ry="210" fill={`url(#${id}halo)`} opacity=".7"/>
      <path d="M-290-102C-199-185-162-69-63-102S50-154 113-62S234-112 292-23C235 26 157 74 92 46S-15 135-84 111S-156 52-227 73C-197 11-263-5-290-102Z" fill="#aa6f90" opacity=".33" filter={`url(#${id}blur)`}/>
      <path d="M-192-13C-113-63-66-67-7-19S98 33 197-13M-124 87C-70 27-59 18 3 0S74-66 157-68" fill="none" stroke="#c58b9f" strokeWidth="18" opacity=".31" filter={`url(#${id}soft)`}/>
      <path d="M-29-126C-45-75-15-42 13-3S27 47 65 100" fill="none" stroke="#10172b" strokeWidth="19" opacity=".7" filter={`url(#${id}soft)`}/>
      <ellipse rx="91" ry="65" fill="#a6c8da" opacity=".29" filter={`url(#${id}blur)`}/>
      {[[-9, -8], [8, -3], [-4, 7], [12, 12]].map(([x, y], i) => <g key={i}><circle cx={x} cy={y} r="2" fill="#fff4dc"/><circle cx={x} cy={y} r="9" fill="#c7e5ed" opacity=".3" filter={`url(#${id}soft)`}/></g>)}
    </g>}
    {hue === "pleiades" && <g transform="translate(600 370)">
      {[[-181, -63], [-75, -108], [10, 15], [139, -75], [177, 74], [-103, 99], [66, -123]].map(([x, y], i) => <g key={i}>
        <ellipse cx={x - 15} cy={y + 15} rx="90" ry="75" fill="#537ca9" opacity=".18" filter={`url(#${id}blur)`}/>
        <path d={`M${x - 16} ${y}h32M${x} ${y - 16}v32`} stroke="#b6d4f4" strokeWidth=".8" opacity=".75"/>
        <circle cx={x} cy={y} r="4" fill="#d8ebfc"/><circle cx={x} cy={y} r="15" fill="#9cc8f1" opacity=".37" filter={`url(#${id}soft)`}/>
      </g>)}
    </g>}
    {hue === "cluster" && <g transform="translate(600 370)">
      <ellipse rx="155" ry="155" fill={`url(#${id}core)`} opacity=".35"/>
      {Array.from({length: compact ? 110 : 420}, (_, i) => {
        const angle = i * 2.399963, radius = Math.pow((i + 1) / 420, 1.5) * 240;
        return <circle key={i} cx={Math.cos(angle) * radius} cy={Math.sin(angle) * radius * .92} r={i % 9 === 0 ? 1.9 : 1} fill={i % 5 === 0 ? "#efdab9" : "#d9e2ed"} opacity={.45 + (i % 4) * .12}/>;
      })}
    </g>}
    {stars.map((s, i) => <g key={i} opacity={s.o}><circle cx={s.x} cy={s.y} r={s.r} fill={i % 7 === 0 ? "#c5d8f0" : i % 13 === 0 ? "#ead8ba" : "#e3e8ed"}/>{s.r > 1.8 && <><circle cx={s.x} cy={s.y} r="5" fill="#b9d4f3" opacity=".17" filter={`url(#${id}soft)`}/><path d={`M${s.x - 5} ${s.y}h10M${s.x} ${s.y - 5}v10`} stroke="#deeafa" strokeWidth=".5" opacity=".6"/></>}</g>)}
    <rect width="1200" height="740" fill={`url(#${id}vignette)`}/>
  </svg>;
}
