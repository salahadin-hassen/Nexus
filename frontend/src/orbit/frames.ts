/**
 * Reference frames.
 *
 * SGP4 gives positions in TEME, a quasi-inertial frame. Rotating TEME about
 * its z axis by Greenwich mean sidereal time gives Earth-fixed (ECEF)
 * coordinates; polar motion (a few metres) is ignored, as is usual for SGP4.
 *
 * The 3D scene is Earth-fixed, one unit = one equatorial radius, with three.js
 * axes chosen so that +y is the north pole:
 *   scene.x =  ECEF.x   (0° longitude on the equator)
 *   scene.y =  ECEF.z   (north)
 *   scene.z = -ECEF.y   (so +90° E lands at -z, matching three's sphere UVs)
 */

import { gstime, jday } from "satellite.js";

export const EARTH_RADIUS_KM = 6378.137; // WGS-84 equatorial radius
export const MU_KM3_S2 = 398600.4418; // Earth's gravitational parameter
export const SIDEREAL_DAY_S = 86164.0905;

export function gmstAt(ms: number): number {
  return gstime(jday(new Date(ms)));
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
