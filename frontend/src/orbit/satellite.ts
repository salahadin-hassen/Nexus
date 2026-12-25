import { eciToGeodetic, json2satrec, propagate, type SatRec } from "satellite.js";
import type { OmmRecord } from "../types";
import { EARTH_RADIUS_KM, MU_KM3_S2, temeToItrf } from "./frames";

const DEG = 180 / Math.PI;

export interface OrbitFacts {
  periodMin: number;
  inclinationDeg: number;
  eccentricity: number;
  apogeeKm: number; // altitude above the equatorial radius
  perigeeKm: number;
  /** Circular-orbit speed at the semi-major axis, km/s. */
  meanSpeedKmS: number;
  regime: "LEO" | "MEO" | "GEO" | "HEO";
}

export interface LiveState {
  latitude: number; // degrees
  longitude: number; // degrees
  altitudeKm: number; // above the WGS-84 ellipsoid
  speedKmS: number; // inertial speed
  eci: { x: number; y: number; z: number };
  ecf: { x: number; y: number; z: number };
}

export class Satellite {
  readonly satrec: SatRec;
  readonly facts: OrbitFacts;
  readonly epochMs: number;
  readonly searchName: string;

  constructor(readonly omm: OmmRecord) {
    this.satrec = json2satrec(omm);
    this.epochMs = Date.parse(omm.EPOCH.endsWith("Z") ? omm.EPOCH : `${omm.EPOCH}Z`);
    this.facts = orbitFacts(omm);
    this.searchName = omm.OBJECT_NAME.toLowerCase();
  }

  get norad(): number {
    return this.omm.NORAD_CAT_ID;
  }

  get name(): string {
    return this.omm.OBJECT_NAME;
  }

  /** Exact SGP4 state, or null if SGP4 reports an error (e.g. decayed). */
  stateAt(ms: number): LiveState | null {
    const pv = propagate(this.satrec, new Date(ms));
    if (!pv || typeof pv.position !== "object") return null;
    const ecf = temeToItrf(pv.position, ms);
    // eciToGeodetic with a zero sidereal angle reads an Earth-fixed vector (WGS-84).
    const geo = eciToGeodetic(ecf, 0);
    const v = pv.velocity;
    return {
      latitude: geo.latitude * DEG,
      longitude: geo.longitude * DEG,
      altitudeKm: geo.height,
      speedKmS: Math.hypot(v.x, v.y, v.z),
      eci: pv.position,
      ecf,
    };
  }

  /**
   * Lowest and highest altitude above the ellipsoid over one revolution
   * starting at `ms`, the same measure as the live altitude.
   */
  altitudeRange(ms: number): { min: number; max: number } | null {
    const period = this.facts.periodMin * 60_000;
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < 240; i++) {
      const s = this.stateAt(ms + (period * i) / 240);
      if (!s) continue;
      min = Math.min(min, s.altitudeKm);
      max = Math.max(max, s.altitudeKm);
    }
    return Number.isFinite(min) ? { min, max } : null;
  }

  /** Days between the element epoch and `ms`; SGP4 error grows with it. */
  elementAgeDays(ms: number): number {
    return (ms - this.epochMs) / 86_400_000;
  }

  /**
   * Likely position error (km) at `ms`: about 1 km at the epoch for SGP4
   * elements, growing at this satellite's measured rate. Null when the rate
   * hasn't been measured yet.
   */
  uncertaintyKm(ms: number): number | null {
    const rate = this.omm.ERROR_KM_PER_DAY;
    if (rate === undefined || !Number.isFinite(rate)) return null;
    return EPOCH_ERROR_KM + rate * Math.abs(this.elementAgeDays(ms));
  }

  /** The same error as a timing error (s): it lies mostly along the track. */
  timingUncertaintyS(ms: number): number | null {
    const km = this.uncertaintyKm(ms);
    return km === null ? null : km / this.facts.meanSpeedKmS;
  }
}

/** Typical SGP4 position error at the element epoch (Kelso, "Validation of SGP4", 2007). */
const EPOCH_ERROR_KM = 1;

export function orbitFacts(omm: Pick<OmmRecord, "MEAN_MOTION" | "ECCENTRICITY" | "INCLINATION">): OrbitFacts {
  const n = (omm.MEAN_MOTION * 2 * Math.PI) / 86400; // rad/s
  const a = Math.cbrt(MU_KM3_S2 / (n * n));
  const e = omm.ECCENTRICITY;
  const apogeeKm = a * (1 + e) - EARTH_RADIUS_KM;
  const perigeeKm = a * (1 - e) - EARTH_RADIUS_KM;
  const periodMin = 1440 / omm.MEAN_MOTION;
  let regime: OrbitFacts["regime"];
  if (e > 0.25) regime = "HEO";
  else if (periodMin < 225) regime = "LEO";
  else if (Math.abs(periodMin - 1436) < 30 && e < 0.05) regime = "GEO";
  else regime = "MEO";
  const meanSpeedKmS = Math.sqrt(MU_KM3_S2 / a);
  return { periodMin, inclinationDeg: omm.INCLINATION, eccentricity: e, apogeeKm, perigeeKm, meanSpeedKmS, regime };
}
