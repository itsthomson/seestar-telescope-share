import type { Lease, ObservatoryAction, ObservatoryUser, Roof, Target } from "./types.ts";
import { loadDeepSkyCatalog } from "./catalog-data.ts";
import { CATALOG_PHOTOS } from "./catalog-photos.ts";
import { PLANET_IDS, planetCatalog } from "./solar-system.ts";
import { FRESH_MS } from "./constants.ts";
import { NIGHTLY_CAPTURE_MINUTES } from "./nightly.ts";
export { FRESH_MS } from "./constants.ts";

export class ObservatoryError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 400) { super(message); this.code = code; this.status = status; }
}
export const LEASE_MS = 30 * 60_000;
export const DURATIONS = [5, 10, 15, NIGHTLY_CAPTURE_MINUTES, 30] as const;
export const MIN_ALTITUDE_DEGREES = 30;
export const MIN_SUN_SEPARATION_DEGREES = 45;
export const FEATURED_IDS = ["m31", "m42", "m45", "m33", "ngc7000", "m81"] as const;
const LEGACY_TARGETS: Target[] = [
  { id: "m31", name: "Andromeda Galaxy", catalog: "M31", type: "Galaxy", description: "Our nearest large galactic neighbor, 2.5 million light-years away.", raHours: 0.712, decDegrees: 41.269, imageUrl: "/api/observatory/preview?target=m31", minimumMinutes: 15 },
  { id: "m42", name: "Orion Nebula", catalog: "M42", type: "Nebula", description: "A luminous stellar nursery beneath Orion’s belt.", raHours: 5.588, decDegrees: -5.391, imageUrl: "/api/observatory/preview?target=m42", minimumMinutes: 5 },
  { id: "m45", name: "Pleiades", catalog: "M45", type: "Star cluster", description: "Young blue stars wrapped in delicate reflection nebulosity.", raHours: 3.79, decDegrees: 24.117, imageUrl: "/api/observatory/preview?target=m45", minimumMinutes: 10 },
  { id: "m33", name: "Triangulum Galaxy", catalog: "M33", type: "Galaxy", description: "A face-on spiral galaxy in our Local Group.", raHours: 1.564, decDegrees: 30.66, imageUrl: "/api/observatory/preview?target=m33", minimumMinutes: 15 },
  { id: "ngc7000", name: "North America Nebula", catalog: "NGC 7000", type: "Nebula", description: "A vast cloud of glowing hydrogen in Cygnus.", raHours: 20.988, decDegrees: 44.33, imageUrl: "/api/observatory/preview?target=ngc7000", minimumMinutes: 15 },
  { id: "m81", name: "Bode’s Galaxy", catalog: "M81", type: "Galaxy", description: "A graceful spiral in Ursa Major, 12 million light-years away.", raHours: 9.926, decDegrees: 69.065, imageUrl: "/api/observatory/preview?target=m81", minimumMinutes: 15 },
].map(target => ({ ...target, referenceImage: CATALOG_PHOTOS[target.id] }));
const deepSky = loadDeepSkyCatalog().map((row):Target => ({
  ...row, name:row.name.slice(0,100), imageUrl:"", minimumMinutes:row.type === "Star cluster" ? 10 : 15,
  description:`${row.type}${row.constellation ? ` in ${row.constellation}` : ""}. Catalog position; brightness and field size affect imaging results.`,
  majorAxisArcminutes:row.majorAxisArcmin, minorAxisArcminutes:row.minorAxisArcmin, captureSupported:true,
  referenceImage:CATALOG_PHOTOS[row.id],
}));
const deepSkyById = new Map(deepSky.map(target => [target.id,target]));
// Existing run IDs, coordinates, descriptions and licensed thumbnails stay stable.
export const CATALOG: Target[] = [
  ...LEGACY_TARGETS.map(target => ({ ...deepSkyById.get(target.id),...target,captureSupported:true })),
  ...deepSky.filter(target => !FEATURED_IDS.includes(target.id as typeof FEATURED_IDS[number])),
];
const catalogById = new Map(CATALOG.map(target => [target.id,target]));
export function targetFor(id:string,now=Date.now()):Target|undefined { return catalogById.get(id) || (PLANET_IDS.includes(id as typeof PLANET_IDS[number]) ? planetCatalog(now).find(target=>target.id===id) : undefined); }
export function featuredTargets():Target[] { return FEATURED_IDS.map(id=>catalogById.get(id)!); }
export function assertOperator(user: ObservatoryUser) {
  if (user.role !== "owner" && user.role !== "operator") throw new ObservatoryError("forbidden", "An operator invitation is required to control the telescope.", 403);
}
export function assertOwner(user: ObservatoryUser) {
  if (user.role !== "owner") throw new ObservatoryError("forbidden", "Only the owner can do that.", 403);
}
export function assertLease(user: ObservatoryUser, lease: Lease | null, generation: unknown, now: number) {
  assertOperator(user);
  if (!lease || lease.holderId !== user.id || Date.parse(lease.expiresAt) <= now) throw new ObservatoryError("lease_required", "Take control before sending telescope commands.", 409);
  if (generation !== lease.generation) throw new ObservatoryError("stale_lease", "Control changed. Refresh before trying again.", 409);
}
export function ownerStopRecovery(user: ObservatoryUser, mode: string, lease: Lease | null, generation: number, currentGeneration: number) {
  return mode === "live" && user.role === "owner" && !lease && generation === currentGeneration;
}
export function assertRoof(roof: Roof, now: number) {
  const observed = Date.parse(roof.updatedAt);
  if (roof.status !== "open" || !Number.isFinite(observed) || observed > now + 5_000 || now - observed > FRESH_MS) throw new ObservatoryError("roof_unsafe", "Observing is paused until fresh roof telemetry confirms the roof is open.", 409);
}
export function assertSameOrigin(request: Request) {
  const origin = request.headers.get("origin");
  const url = new URL(request.url);
  let expected = url.origin;
  if (process.env.APP_ORIGIN) {
    try {
      const configured = new URL(process.env.APP_ORIGIN);
      if (!["https:", "http:"].includes(configured.protocol) || configured.username || configured.password || configured.pathname !== "/" || configured.search || configured.hash) throw new Error("Invalid origin");
      expected = configured.origin;
    } catch { throw new ObservatoryError("origin_unconfigured", "The application origin is not configured correctly.", 503); }
  } else if (process.env.NODE_ENV === "production") {
    throw new ObservatoryError("origin_unconfigured", "The application origin has not been configured.", 503);
  }
  if (!origin || origin !== expected || request.headers.get("sec-fetch-site") === "cross-site") throw new ObservatoryError("origin_rejected", "This action must come from the observatory app.", 403);
  if (!request.headers.get("content-type")?.startsWith("application/json")) throw new ObservatoryError("content_type", "Send JSON for observatory actions.", 415);
}
export function parseAction(value: unknown): ObservatoryAction {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ObservatoryError("invalid_request", "A valid action is required.");
  const a = value as Record<string, unknown>;
  if (typeof a.idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(a.idempotencyKey)) throw new ObservatoryError("invalid_request", "A unique request ID is required.");
  const allowed = ["acquire", "release", "reconnect", "takeover", "join-queue", "leave-queue", "start", "stop", "roof", "invite", "revoke"];
  if (!allowed.includes(String(a.action))) throw new ObservatoryError("unknown_action", "This telescope action is not supported.");
  if (["start", "stop", "release", "reconnect"].includes(String(a.action)) && (!Number.isSafeInteger(a.generation) || Number(a.generation) < 1)) throw new ObservatoryError("invalid_generation", "A current control generation is required.");
  if (a.action === "reconnect" && Object.keys(a).some(key => !["action", "idempotencyKey", "generation"].includes(key))) throw new ObservatoryError("invalid_request", "Reconnect accepts only the current control generation and request ID.");
  if (Object.prototype.hasOwnProperty.call(a,"expectedRunId")) {
    const idleRelease = a.action === "release" && a.expectedRunId === null;
    const runId = typeof a.expectedRunId === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(a.expectedRunId);
    if ((a.action !== "stop" && a.action !== "release") || (!idleRelease && !runId)) throw new ObservatoryError("invalid_expected_run", "Expected capture must be a canonical UUID, or null for an idle release.");
  }
  if (a.action === "start" && (typeof a.targetId !== "string" || !targetFor(a.targetId) || !DURATIONS.includes(a.durationMinutes as 5))) throw new ObservatoryError("invalid_capture", "Choose a catalog target and a 5, 10, 15, or 30 minute capture.");
  if (a.action === "start" && targetFor(a.targetId as string)?.captureSupported === false) throw new ObservatoryError("unsupported_capture", "Planetary capture is not supported by this observing mode.",409);
  if (a.action === "roof" && a.status !== "open" && a.status !== "closed") throw new ObservatoryError("invalid_roof", "Choose open or closed.");
  if (a.action === "invite" || a.action === "revoke") {
    if (typeof a.email !== "string" || a.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a.email)) throw new ObservatoryError("invalid_email", "Enter a valid email address.");
    a.email = a.email.trim().toLowerCase();
    if (a.action === "invite" && a.role !== "operator" && a.role !== "viewer") throw new ObservatoryError("invalid_role", "Invite a viewer or operator.");
  }
  return a as unknown as ObservatoryAction;
}
export function fingerprint(action: ObservatoryAction): string {
  return JSON.stringify(Object.entries(action).filter(([key]) => key !== "idempotencyKey").sort(([a], [b]) => a.localeCompare(b)));
}
/** Rotate fixed J2000 catalog coordinates into the mean equator of date.
 * Keep this in step with the gateway's precess_j2000 used by native ViewPlan.
 */
export function precessJ2000(target: Pick<Target,"raHours"|"decDegrees">,now:number) {
  const r=Math.PI/180,t=(now/86400000+2440587.5-2451545)/36525;
  const zeta=(2306.2181*t+.30188*t*t+.017998*t*t*t)/3600*r;
  const z=(2306.2181*t+1.09468*t*t+.018203*t*t*t)/3600*r;
  const theta=(2004.3109*t-.42665*t*t-.041833*t*t*t)/3600*r;
  const ra=target.raHours*15*r,dec=target.decDegrees*r;
  const a=Math.cos(dec)*Math.sin(ra+zeta);
  const b=Math.cos(theta)*Math.cos(dec)*Math.cos(ra+zeta)-Math.sin(theta)*Math.sin(dec);
  const c=Math.sin(theta)*Math.cos(dec)*Math.cos(ra+zeta)+Math.cos(theta)*Math.sin(dec);
  return {raHours:((Math.atan2(a,b)+z)/r+360)%360/15,decDegrees:Math.asin(Math.max(-1,Math.min(1,c)))/r};
}
/** Geometric altitude for coordinates already in the equator of date.
 * sunPosition returns this frame; fixed catalog coordinates need targetAltitude.
 */
export function altitude(target: Pick<Target, "raHours" | "decDegrees">, now: number): number {
  const rad = Math.PI / 180;
  const jd = now / 86400000 + 2440587.5;
  const lst = ((280.46061837 + 360.98564736629 * (jd - 2451545) - 99.3817) % 360 + 360) % 360;
  const hourAngle = (lst - target.raHours * 15) * rad;
  const lat = 31.5475 * rad; const dec = target.decDegrees * rad;
  return Math.asin(Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos(hourAngle)) / rad;
}
export function targetAltitude(target: Pick<Target,"raHours"|"decDegrees">,now:number) { return altitude(precessJ2000(target,now),now); }
export function isAboveObservingHorizon(target: Pick<Target,"raHours"|"decDegrees">,now:number) { return targetAltitude(target,now) >= MIN_ALTITUDE_DEGREES; }
export function targetSunSeparation(target:Pick<Target,"raHours"|"decDegrees">,now:number) {
  const ofDate=precessJ2000(target,now),sun=sunPosition(now),r=Math.PI/180;
  return Math.acos(Math.max(-1,Math.min(1,Math.sin(ofDate.decDegrees*r)*Math.sin(sun.decDegrees*r)+Math.cos(ofDate.decDegrees*r)*Math.cos(sun.decDegrees*r)*Math.cos((ofDate.raHours-sun.raHours)*15*r))))/r;
}
export function assertTargetVisible(target: Target, start: number, end: number) {
  for (let at = start; at <= end; at += 60_000) assertSky(target,at);
  assertSky(target,end);
}
/** Low-precision solar position (well under the margins used by this night-only guard). */
export function sunPosition(now: number) {
  const radians = Math.PI / 180;
  const days = now / 86400000 + 2440587.5 - 2451545;
  const meanLongitude = (280.46 + .9856474 * days) * radians;
  const meanAnomaly = (357.528 + .9856003 * days) * radians;
  const longitude = meanLongitude + (1.915 * Math.sin(meanAnomaly) + .02 * Math.sin(2 * meanAnomaly)) * radians;
  const obliquity = (23.439 - .0000004 * days) * radians;
  const ra = Math.atan2(Math.cos(obliquity)*Math.sin(longitude),Math.cos(longitude)) / radians;
  return { raHours: ((ra + 360) % 360) / 15,decDegrees: Math.asin(Math.sin(obliquity)*Math.sin(longitude)) / radians };
}
function assertSky(target: Target, now: number) {
  const sun = sunPosition(now);
  if (altitude(sun,now) > -12) throw new ObservatoryError("outside_observing_window","Live observing is available after nautical twilight at Starfront.",409);
  if (targetSunSeparation(target,now) < MIN_SUN_SEPARATION_DEGREES) throw new ObservatoryError("target_near_sun","Live targets must stay at least 45 degrees from the Sun.",409);
  if (!isAboveObservingHorizon(target,now)) throw new ObservatoryError("target_below_horizon","This target must stay above Starfront's 30 degree observing horizon throughout the capture.",409);
}
export function simulatedProgress(start: number, end: number, now: number, storedState: string) {
  const elapsed = Math.max(0, Math.min(now, end) - start) / 1000;
  const state = storedState === "unknown" || storedState === "stopped" || storedState === "completed" ? storedState : now >= end ? "completed" : elapsed < 8 ? "slewing" : elapsed < 18 ? "focusing" : "stacking";
  return { state, elapsedSeconds: Math.floor(elapsed), remainingSeconds: Math.max(0, Math.ceil((end - now) / 1000)), frames: Math.max(0, Math.floor((elapsed - 18) / 10)) };
}
