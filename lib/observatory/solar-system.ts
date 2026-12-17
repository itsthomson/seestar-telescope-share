import * as Astronomy from "../vendor/astronomy-engine/astronomy.min.cjs";
import type { Target } from "./types.ts";

// Model inputs for the configured Starfront site, never browser geolocation or
// fabricated device telemetry. Height is a zero-elevation ephemeris assumption.
export const PLANET_OBSERVER = Object.freeze(new Astronomy.Observer(31.5475, -99.3817, 0));
export const PLANET_IDS = ["mercury", "venus", "mars", "jupiter", "saturn", "uranus", "neptune"] as const;
export type PlanetId = typeof PLANET_IDS[number];
export const PLANET_CAPTURE_REASON = "Planetary capture is not supported by this observing mode.";

const PLANETS: Readonly<Record<PlanetId, { body: Astronomy.Body; name: string; description: string }>> = {
  mercury: { body: Astronomy.Body.Mercury, name: "Mercury", description: "The innermost planet, usually seen close to the Sun near dawn or dusk." },
  venus: { body: Astronomy.Body.Venus, name: "Venus", description: "A bright inner planet whose apparent phase changes as it orbits the Sun." },
  mars: { body: Astronomy.Body.Mars, name: "Mars", description: "Our rocky outer neighbor; its apparent size changes greatly with distance." },
  jupiter: { body: Astronomy.Body.Jupiter, name: "Jupiter", description: "A bright gas giant accompanied by its four large Galilean moons." },
  saturn: { body: Astronomy.Body.Saturn, name: "Saturn", description: "A ringed gas giant whose ring angle changes over its long orbit." },
  uranus: { body: Astronomy.Body.Uranus, name: "Uranus", description: "A distant ice giant that appears small through a compact telescope." },
  neptune: { body: Astronomy.Body.Neptune, name: "Neptune", description: "The most distant planet, appearing small and faint in Earth's sky." },
};

export type PlanetPosition = {
  raHours: number; decDegrees: number; altitudeDegrees: number;
  magnitude: number; sunSeparationDegrees: number; calculatedAt: string;
};

/** Topocentric apparent J2000 coordinates, geometric altitude and visual magnitude.
 * Coordinates are recalculated for the requested UTC instant. Altitude uses
 * true-equator-of-date coordinates as required by Astronomy Engine's Horizon;
 * applying J2000 RA directly to that function would introduce precession error.
 * This is computed catalog data, not a claim that a telescope has observed it.
 */
export function planetPosition(id: string, now: number): PlanetPosition | null {
  if (!Object.prototype.hasOwnProperty.call(PLANETS, id)) return null;
  const date = new Date(now);
  if (!Number.isFinite(now) || !Number.isFinite(date.getTime())) throw new RangeError("A valid planet calculation time is required.");
  const planet = PLANETS[id as PlanetId];
  const j2000 = Astronomy.Equator(planet.body, date, PLANET_OBSERVER, false, true);
  const ofDate = Astronomy.Equator(planet.body, date, PLANET_OBSERVER, true, true);
  return {
    raHours: j2000.ra, decDegrees: j2000.dec,
    altitudeDegrees: Astronomy.Horizon(date, PLANET_OBSERVER, ofDate.ra, ofDate.dec).altitude,
    magnitude: Astronomy.Illumination(planet.body, date).mag,
    sunSeparationDegrees: Astronomy.AngleFromSun(planet.body, date),
    calculatedAt: date.toISOString(),
  };
}

/** All seven non-Earth planets are listed; finite planetary capture is separate
 * from the currently qualified deep-sky ViewPlan stack and remains unavailable.
 */
export function planetCatalog(now: number): Target[] {
  return PLANET_IDS.map(id => {
    const { name, description } = PLANETS[id];
    const position = planetPosition(id, now)!;
    return {
      id, name, catalog: name, type: "Planet", description,
      raHours: position.raHours, decDegrees: position.decDegrees,
      altitudeDegrees: position.altitudeDegrees, magnitude: position.magnitude, magnitudeBand: "V",
      positionUpdatedAt: position.calculatedAt,
      imageUrl: "", minimumMinutes: 0,
      captureSupported: false, captureReason: PLANET_CAPTURE_REASON,
    };
  });
}
