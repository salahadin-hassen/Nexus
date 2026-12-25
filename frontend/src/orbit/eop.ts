/**
 * Earth orientation parameters (IERS, served by /api/eop).
 *
 * Earth's rotation angle follows UT1, which drifts from UTC by up to 0.9 s
 * (≈400 m at the equator), and the pole wanders by ~10 m (polar motion).
 * Daily values are interpolated linearly. UT1 is interpolated as UT1−TAI,
 * which is smooth, so a leap second (a 1 s step in UT1−UTC) doesn't smear
 * over a day. Past the end of the table the last prediction is held; with no
 * table at all, UT1 = UTC and the pole is fixed, the usual SGP4 shortcut.
 */

/** [MJD, x″, y″, UT1−UTC s, TAI−UTC s, "O" observed | "P" predicted] */
export type EopRow = [number, number, number, number, number, string];

export interface Orientation {
  /** UT1 − UTC, seconds */
  dut1: number;
  /** Pole position, radians */
  xp: number;
  yp: number;
}

export type OrientationQuality = "measured" | "predicted" | "held" | "none";

const ARCSEC = Math.PI / (180 * 3600);
const ZERO: Orientation = { dut1: 0, xp: 0, yp: 0 };

let rows: EopRow[] = [];

export function setEarthOrientation(table: EopRow[] | null | undefined): void {
  rows = (table ?? []).filter((r) => Array.isArray(r) && r.length >= 5 && r.slice(0, 5).every(Number.isFinite));
  rows.sort((a, b) => a[0] - b[0]);
}

/** The table in use, to hand to a worker. */
export function earthOrientationTable(): EopRow[] {
  return rows;
}

function mjdOf(ms: number): number {
  return ms / 86_400_000 + 40587;
}

/** Index of the last row at or before `mjd`, or −1. */
function rowBefore(mjd: number): number {
  let lo = 0;
  let hi = rows.length - 1;
  if (hi < 0 || mjd < rows[0][0]) return -1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (rows[mid][0] <= mjd) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export function orientationAt(ms: number): Orientation {
  if (rows.length === 0) return ZERO;
  const mjd = mjdOf(ms);
  const i = rowBefore(mjd);
  if (i < 0) return fromRow(rows[0]);
  if (i === rows.length - 1) return fromRow(rows[i]);
  const a = rows[i];
  const b = rows[i + 1];
  const f = (mjd - a[0]) / (b[0] - a[0]);
  const lerp = (u: number, v: number) => u + (v - u) * f;
  // TAI−UTC in force on this UTC day is that of the row that starts it.
  const ut1MinusTai = lerp(a[3] - a[4], b[3] - b[4]);
  return { dut1: ut1MinusTai + a[4], xp: lerp(a[1], b[1]) * ARCSEC, yp: lerp(a[2], b[2]) * ARCSEC };
}

function fromRow(r: EopRow): Orientation {
  return { dut1: r[3], xp: r[1] * ARCSEC, yp: r[2] * ARCSEC };
}

/** How the values at `ms` were obtained, for the UI. */
export function orientationQuality(ms: number): OrientationQuality {
  if (rows.length === 0) return "none";
  const mjd = mjdOf(ms);
  const i = rowBefore(mjd);
  if (i < 0 || i === rows.length - 1) return "held";
  return rows[i][5] === "O" && rows[i + 1][5] === "O" ? "measured" : "predicted";
}
