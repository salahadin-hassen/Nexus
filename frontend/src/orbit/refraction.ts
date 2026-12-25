/**
 * Atmospheric refraction: the air bends light so things look higher than
 * they are, by about 0.5° at the horizon and almost nothing overhead. It
 * moves a pass's rise and set by several seconds.
 *
 * Bennett's formula (1982) for refraction at an observed altitude, scaled
 * for pressure and temperature, inverted by iteration, with a standard
 * atmosphere of 10 °C and 1010 mbar at sea level, thinner with height.
 * This is the model Skyfield uses, which the tests compare against. It's
 * an average: real refraction near the horizon varies with the weather by
 * a tenth of a degree or more.
 */

const DEG = Math.PI / 180;
const TEMPERATURE_C = 10;

/** Standard pressure (mbar) at a height above sea level (km). */
export function standardPressure(heightKm: number): number {
  return 1010 * Math.exp((-heightKm * 1000) / 9100);
}

/** Refraction (degrees) for an object seen at apparent altitude `apparentDeg`. */
function bennett(apparentDeg: number, pressureMbar: number): number {
  if (apparentDeg < -1 || apparentDeg > 89.9) return 0;
  const r = 0.016667 / Math.tan((apparentDeg + 7.31 / (apparentDeg + 4.4)) * DEG);
  return r * ((0.28 * pressureMbar) / (TEMPERATURE_C + 273));
}

/** Where an object at geometric altitude `trueDeg` appears, seen from `heightKm` above sea level. */
export function apparentAltitude(trueDeg: number, heightKm: number): number {
  const p = standardPressure(heightKm);
  let alt = trueDeg;
  for (let i = 0; i < 20; i++) {
    const next = trueDeg + bennett(alt, p);
    if (Math.abs(next - alt) <= 3e-5) return next;
    alt = next;
  }
  return alt;
}
