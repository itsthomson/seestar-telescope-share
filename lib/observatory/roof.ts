import { FRESH_MS } from "./constants.ts";
import type { Roof, RoofReason } from "./types.ts";

export const STARFRONT_ROOF_ANNOUNCEMENTS = "https://discord.com/channels/1249909998952382515/1258622700214030410";
const REASONS = new Set<RoofReason>(["safe","roof_unsafe","roof_feed_unavailable","roof_feed_stale"]);
export function normalizeRoofReason(value: unknown): RoofReason | undefined {
  if (value === "missing_roof_assignment") return "roof_feed_unavailable";
  return typeof value === "string" && REASONS.has(value as RoofReason) ? value as RoofReason : undefined;
}
type RoofObservation = { state: string; observedAt: string | null; reason?: string; checkedAt?: string | null; sensorUpdatedAt?: string | null };
const stamp = (value: string | null | undefined) => value ? Date.parse(value) : NaN;
const reportedTime = (value: string | null | undefined,now:number) => { const at=stamp(value); return Number.isFinite(at) && at>0 && at<=now+5000 ? new Date(at).toISOString() : null; };
export function roofObservationFresh(roof: Pick<Roof,"updatedAt">,now:number) {
  const at=stamp(roof.updatedAt);
  return Number.isFinite(at) && at>0 && at<=now+5000 && now-at<=FRESH_MS;
}

/** observedAt is a successful safety observation, never an invented sensor heartbeat. */
export function normalizeRoof(observation: RoofObservation | undefined,now:number): Roof {
  const at=stamp(observation?.observedAt),fresh=Number.isFinite(at) && at>0 && at<=now+5000 && now-at<=FRESH_MS;
  const failure=normalizeRoofReason(observation?.reason);
  const rejected=failure === "roof_feed_unavailable" || failure === "roof_feed_stale";
  const status = !rejected && fresh && observation?.state === "open" ? "open" : !rejected && fresh && observation?.state === "closed" ? "closed" : "unknown";
  const reason: RoofReason = rejected && failure ? failure : status === "open" ? "safe" : status === "closed" ? "roof_unsafe" : observation && ["open","closed"].includes(observation.state) && !fresh ? "roof_feed_stale" : "roof_feed_unavailable";
  return {status,reason,source:"Starfront roofs",updatedAt:Number.isFinite(at) && at>0 ? new Date(at).toISOString() : new Date(0).toISOString(),ageSeconds:Number.isFinite(at) && at>0 ? Math.max(0,Math.floor((now-at)/1000)) : Math.floor(now/1000),checkedAt:reportedTime(observation?.checkedAt,now),
    ...(observation?.sensorUpdatedAt ? {sensorUpdatedAt:reportedTime(observation.sensorUpdatedAt,now)} : {})};
}

/** Recompute from the browser clock on each tick; server ageSeconds is only a snapshot. */
export function roofDiagnostic(roof: Roof | undefined,now:number,simulator=false) {
  const fresh=!!roof && roofObservationFresh(roof,now);
  const safe=!!roof && roof.status === "open" && fresh;
  let reason: RoofReason=normalizeRoofReason(roof?.reason) ?? (roof?.status === "open" ? "safe" : roof?.status === "closed" ? "roof_unsafe" : "roof_feed_unavailable");
  if (roof && !fresh && (roof.status === "open" || roof.status === "closed" || reason === "safe" || reason === "roof_unsafe")) reason="roof_feed_stale";
  if (simulator) return {safe,reason,title:safe ? "Simulated roof open" : "Simulated roof closed",feedLabel:"Simulated",message:"These are simulated roof conditions. The simulator does not operate a real roof."};
  if (reason === "roof_feed_unavailable" || reason === "roof_feed_stale") return {safe:false,reason,title:"Roof status unavailable",feedLabel:"Unavailable",message:"Roof status is unavailable. Observing is paused."};
  if (reason === "roof_unsafe") return {safe:false,reason,title:"Roofs closed / unsafe",feedLabel:"Closed / unsafe",message:"Starfront reports closed or unsafe roof conditions. Observing is paused."};
  return {safe,reason,title:safe ? "Roofs open" : "Roof status unavailable",feedLabel:safe ? "Open" : "Unavailable",message:safe ? "Starfront reports the roofs open and safe." : "Roof status is unavailable. Observing is paused."};
}
