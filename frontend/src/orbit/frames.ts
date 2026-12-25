/**
 * Reference frames.
 *
 * SGP4 gives positions in TEME, a quasi-inertial frame. Earth-fixed (ITRF)
 * coordinates come from rotating TEME about its z axis by Greenwich mean
 * sidereal time (IAU 1982, the theory TEME is defined with), evaluated at
 * UT1, then correcting for polar motion. UT1 and the pole come from the IERS
 * (see eop.ts). This is the TEME → ITRF chain of Vallado et al. (2006),
 * "Revisiting Spacetrack Report #3", which Skyfield also follows.
 *
 * The globe drawing skips polar motion (~10 m, far below a pixel) for speed;
 * positions, look angles and passes include it.
 *
 * The 3D scene is Earth-fixed, one unit = one equatorial radius, with three.js
 * axes chosen so that +y is the north pole:
 *   scene.x =  ECEF.x   (0° longitude on the equator)
 *   scene.y =  ECEF.z   (north)
 *   scene.z = -ECEF.y   (so +90° E lands at -z, matching three's sphere UVs)
 */

import { orientationAt } from "./eop";

export const EARTH_RADIUS_KM = 6378.137; // WGS-84 equatorial radius
export const MU_KM3_S2 = 398600.4418; // Earth's gravitational parameter
export const SIDEREAL_DAY_S = 86164.0905;

const UNIX_TO_J2000_DAYS = 10957.5; // 2000-01-01T12:00 (J2000.0) − 1970-01-01T00:00

/**
 * Greenwich mean sidereal time (IAU 1982, radians) from UT1 days since J2000.0.
 * The same polynomial as satellite.js's gstime, which takes a whole Julian
 * date: at ~2.46 million days a double resolves only ~40 µs (2 cm at the
 * equator); days since J2000 resolve ~0.2 µs.
 */
export function gmst82(ut1DaysSinceJ2000: number): number {
  const t = ut1DaysSinceJ2000 / 36525;
  const seconds = -6.2e-6 * t ** 3 + 0.093104 * t ** 2 + (876600 * 3600 + 8640184.812866) * t + 67310.54841;
  const rad = ((seconds * Math.PI) / 43200) % (2 * Math.PI);
  return rad < 0 ? rad + 2 * Math.PI : rad;
}

/** Greenwich mean sidereal time (IAU 1982) at UTC time `ms`, using UT1. */
export function gmstAt(ms: number): number {
  return gmst82((ms + orientationAt(ms).dut1 * 1000) / 86_400_000 - UNIX_TO_J2000_DAYS);
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

/** TEME position (km) at UTC time `ms` → ITRF (km): Earth rotation at UT1, then polar motion. */
export function temeToItrf(r: Vec3, ms: number): Vec3 {
  const { xp, yp } = orientationAt(ms);
  const g = gmstAt(ms);
  const c = Math.cos(g);
  const s = Math.sin(g);
  // Pseudo-Earth-fixed: TEME turned by sidereal time.
  const px = r.x * c + r.y * s;
  const py = -r.x * s + r.y * c;
  const pz = r.z;
  // ITRF = Rx(yp) · Ry(xp) · PEF (Vallado's [W]ᵀ; the TIO locator s′ < 0.1 mm is left out).
  const cx = Math.cos(xp);
  const sx = Math.sin(xp);
  const cy = Math.cos(yp);
  const sy = Math.sin(yp);
  const qx = cx * px + sx * pz;
  const qz = -sx * px + cx * pz;
  return { x: qx, y: cy * py - sy * qz, z: sy * py + cy * qz };
}

/** TEME (km) at a given sidereal angle → scene coordinates (Earth radii). */
export function temeToScene(x: number, y: number, z: number, gmst: number, out: Float32Array, i: number): void {
  const c = Math.cos(gmst);
  const s = Math.sin(gmst);
  const ex = x * c + y * s;
  const ey = -x * s + y * c;
  out[i] = ex / EARTH_RADIUS_KM;
  out[i + 1] = z / EARTH_RADIUS_KM;
  out[i + 2] = -ey / EARTH_RADIUS_KM;
}

/** Geodetic degrees on the ellipsoid → scene vector (Earth radii). */
export function geodeticToScene(latDeg: number, lonDeg: number, heightKm = 0): [number, number, number] {
  const f = 1 / 298.257223563;
  const e2 = f * (2 - f);
  const lat = (latDeg * Math.PI) / 180;
  const lon = (lonDeg * Math.PI) / 180;
  const n = EARTH_RADIUS_KM / Math.sqrt(1 - e2 * Math.sin(lat) ** 2);
  const x = (n + heightKm) * Math.cos(lat) * Math.cos(lon);
  const y = (n + heightKm) * Math.cos(lat) * Math.sin(lon);
  const z = (n * (1 - e2) + heightKm) * Math.sin(lat);
  return [x / EARTH_RADIUS_KM, z / EARTH_RADIUS_KM, -y / EARTH_RADIUS_KM];
}
