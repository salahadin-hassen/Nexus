/**
 * Pass prediction: when a satellite is above an observer's horizon.
 *
 * Elevations are apparent (refracted, see refraction.ts): a pass rises when
 * the satellite can first be seen at the horizon, about 0.5° below the
 * geometric horizon. Sun elevation stays geometric, as twilight is defined.
 *
 * Elevation is sampled on a coarse grid, horizon crossings are refined by
 * bisection and the highest point by golden-section search, both to 0.1 s.
 */
import { ecfToLookAngles, eciToEcf, propagate, shadowFraction, sunPos, jday, type SatRec } from "satellite.js";
import type { Observer } from "../types";
import { gmstAt, temeToItrf } from "./frames";
import { apparentAltitude } from "./refraction";

const DEG = 180 / Math.PI;
const AU_KM = 149_597_870.7;

export interface LookAngle {
  azimuth: number; // degrees, clockwise from north
  /** Apparent elevation, degrees: where it is seen, raised by refraction. */
  elevation: number;
  /** Geometric elevation, degrees, without refraction. */
  trueElevation: number;
  rangeKm: number;
}

export interface Pass {
  rise: number; // ms
  set: number; // ms
  peak: number; // ms
  peakElevation: number; // degrees
  riseAzimuth: number;
  peakAzimuth: number;
  setAzimuth: number;
  /** Sunlit satellite against a dark sky (Sun below −6°) at some point. */
  visible: boolean;
  /** When it can first and last be seen (within about a second), if visible. */
  visibleFrom: number | null;
  visibleUntil: number | null;
  /** Direction where it first becomes visible (not where it rises, if it leaves Earth's shadow later). */
  visibleFromAzimuth: number | null;
  /** Highest point while it can be seen: lower than the peak if that is in shadow or daylight. */
  visiblePeakElevation: number | null;
  visiblePeakAzimuth: number | null;
  /** True if the pass was already under way at the search start. */
  inProgress: boolean;
}

export type PassForecast =
  | { kind: "passes"; passes: Pass[] }
  | { kind: "always-up"; look: LookAngle }
  | { kind: "never-up"; maxElevation: number };

function observerRad(o: Observer) {
  return { latitude: o.latitude / DEG, longitude: o.longitude / DEG, height: o.height };
}

export function lookAngle(satrec: SatRec, observer: Observer, ms: number): LookAngle | null {
  const pv = propagate(satrec, new Date(ms));
  if (!pv || typeof pv.position !== "object") return null;
  const la = ecfToLookAngles(observerRad(observer), temeToItrf(pv.position, ms));
  const trueElevation = la.elevation * DEG;
  return {
    azimuth: la.azimuth * DEG,
    elevation: apparentAltitude(trueElevation, observer.height),
    trueElevation,
    rangeKm: la.rangeSat,
  };
}

function elevation(satrec: SatRec, observer: Observer, ms: number): number {
  return lookAngle(satrec, observer, ms)?.elevation ?? -90;
}

export function sunElevation(observer: Observer, ms: number): number {
  const sun = sunPos(jday(new Date(ms))).rsun;
  const ecf = eciToEcf({ x: sun.x * AU_KM, y: sun.y * AU_KM, z: sun.z * AU_KM }, gmstAt(ms));
  return ecfToLookAngles(observerRad(observer), ecf).elevation * DEG;
}

export function isSunlit(satrec: SatRec, ms: number): boolean {
  const pv = propagate(satrec, new Date(ms));
  if (!pv || typeof pv.position !== "object") return false;
  return shadowFraction(sunPos(jday(new Date(ms))).rsun, pv.position) < 0.5;
}

function bisect(f: (t: number) => number, lo: number, hi: number): number {
  // f(lo) and f(hi) have opposite signs.
  const loSign = f(lo) > 0;
  while (hi - lo > 100) {
    const mid = (lo + hi) / 2;
    if (f(mid) > 0 === loSign) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

function goldenMax(f: (t: number) => number, lo: number, hi: number): number {
  const g = (Math.sqrt(5) - 1) / 2;
  let a = lo;
  let b = hi;
  let c = b - g * (b - a);
  let d = a + g * (b - a);
  let fc = f(c);
  let fd = f(d);
  while (b - a > 100) {
    if (fc > fd) {
      b = d;
      d = c;
      fd = fc;
      c = b - g * (b - a);
      fc = f(c);
    } else {
      a = c;
      c = d;
      fc = fd;
      d = a + g * (b - a);
      fd = f(d);
    }
  }
  return (a + b) / 2;
}

export interface PassOptions {
  /** How far ahead to search, in hours. */
  hours?: number;
  /** Stop after this many passes. */
  limit?: number;
  /** Only report passes that climb at least this high, in degrees. */
  minPeak?: number;
  /** Orbital period in minutes, used to pick the sampling step. */
  periodMin: number;
}

export function predictPasses(satrec: SatRec, observer: Observer, startMs: number, opts: PassOptions): PassForecast {
  const hours = opts.hours ?? 48;
  const limit = opts.limit ?? 6;
  const minPeak = opts.minPeak ?? 10;
  const endMs = startMs + hours * 3_600_000;
  // Fine enough that no pass of interest falls between two samples.
  const step = Math.min(60_000, Math.max(10_000, (opts.periodMin * 60_000) / 200));
  const f = (t: number) => elevation(satrec, observer, t);

  const passes: Pass[] = [];
  let maxSeen = -90;
  let everDown = false;
  let prevT = startMs;
  let prevE = f(startMs);
  let riseT: number | null = prevE > 0 ? startMs : null;
  const startedUp = prevE > 0;

  for (let t = startMs + step; t <= endMs + step && passes.length < limit; t += step) {
    const e = f(t);
    maxSeen = Math.max(maxSeen, e);
    if (e <= 0) everDown = true;
    if (prevE <= 0 && e > 0) {
      riseT = bisect(f, prevT, t);
    } else if (prevE > 0 && e <= 0 && riseT !== null) {
      const setT = bisect(f, prevT, t);
      const pass = buildPass(satrec, observer, riseT, setT, riseT === startMs && startedUp);
      if (pass.peakElevation >= minPeak) passes.push(pass);
      riseT = null;
    }
    prevT = t;
    prevE = e;
  }

  if (!everDown) {
    const look = lookAngle(satrec, observer, startMs);
    if (look) return { kind: "always-up", look };
  }
  if (passes.length === 0 && maxSeen <= 0) return { kind: "never-up", maxElevation: maxSeen };
  return { kind: "passes", passes };
}

function buildPass(satrec: SatRec, observer: Observer, rise: number, set: number, inProgress: boolean): Pass {
  const peak = goldenMax((t) => elevation(satrec, observer, t), rise, set);
  const at = (t: number) => lookAngle(satrec, observer, t)!;
  const peakLook = at(peak);
  const span = visibleSpan(satrec, observer, rise, set);
  // Elevation only rises before the peak and only falls after it.
  const best = span.visibleFrom !== null ? at(Math.min(Math.max(peak, span.visibleFrom), span.visibleUntil!)) : null;
  return {
    rise,
    set,
    peak,
    peakElevation: peakLook.elevation,
    riseAzimuth: at(rise).azimuth,
    peakAzimuth: peakLook.azimuth,
    setAzimuth: at(set).azimuth,
    ...span,
    visibleFromAzimuth: span.visibleFrom !== null ? at(span.visibleFrom).azimuth : null,
    visiblePeakElevation: best?.elevation ?? null,
    visiblePeakAzimuth: best?.azimuth ?? null,
    inProgress,
  };
}

/**
 * The part of a pass when the satellite is sunlit against a dark sky: it
 * often comes out of, or goes into, Earth's shadow partway across.
 */
function visibleSpan(satrec: SatRec, observer: Observer, rise: number, set: number) {
  const ok = (t: number) => sunElevation(observer, t) < -6 && isSunlit(satrec, t);
  const step = Math.max(5_000, (set - rise) / 60);
  let from: number | null = null;
  let until: number | null = null;
  let prevT = rise;
  let prevOk = ok(rise);
  if (prevOk) from = rise;
  for (let t = Math.min(rise + step, set); ; t = Math.min(t + step, set)) {
    const now = ok(t);
    if (now && !prevOk) from ??= refineEdge(ok, prevT, t);
    if (!now && prevOk) until = refineEdge(ok, prevT, t);
    if (now) until = null;
    prevT = t;
    prevOk = now;
    if (t >= set) break;
  }
  if (prevOk) until = set;
  return { visible: from !== null, visibleFrom: from, visibleUntil: from !== null ? until ?? set : null };
}

/** Time at which a boolean condition flips between lo and hi, to 1 s. */
function refineEdge(f: (t: number) => boolean, lo: number, hi: number): number {
  const loVal = f(lo);
  while (hi - lo > 1000) {
    const mid = (lo + hi) / 2;
    if (f(mid) === loVal) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

const COMPASS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];

export function compass(azimuth: number): string {
  return COMPASS[Math.round((((azimuth % 360) + 360) % 360) / 22.5) % 16];
}
