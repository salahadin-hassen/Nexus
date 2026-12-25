import { afterEach, describe, expect, it } from "vitest";
import { orientationAt, orientationQuality, setEarthOrientation, type EopRow } from "../../src/orbit/eop";
import { gstime } from "satellite.js";
import { gmst82, gmstAt } from "../../src/orbit/frames";

const ARCSEC = Math.PI / (180 * 3600);
const dayMs = (mjd: number) => (mjd - 40587) * 86_400_000;

afterEach(() => setEarthOrientation(null));

describe("Earth orientation", () => {
  it("is zero with no table, the plain SGP4 convention", () => {
    expect(orientationAt(Date.UTC(2026, 11, 16))).toEqual({ dut1: 0, xp: 0, yp: 0 });
    expect(orientationQuality(0)).toBe("none");
  });

  it("interpolates between days", () => {
    setEarthOrientation([
      [61390, 0.1, 0.3, -0.1, 37, "O"],
      [61391, 0.2, 0.5, -0.2, 37, "O"],
    ]);
    const o = orientationAt(dayMs(61390.25));
    expect(o.dut1).toBeCloseTo(-0.125, 12);
    expect(o.xp).toBeCloseTo(0.125 * ARCSEC, 15);
    expect(o.yp).toBeCloseTo(0.35 * ARCSEC, 15);
    expect(orientationQuality(dayMs(61390.25))).toBe("measured");
  });

  it("steps UT1−UTC by exactly a second at a leap second, without smearing it over the day", () => {
    // UT1−UTC jumps from −0.6 to +0.4 s when TAI−UTC goes from 37 to 38 s; UT1 itself is smooth.
    setEarthOrientation([
      [61000, 0, 0, -0.6, 37, "O"],
      [61001, 0, 0, 0.4 - 0.002, 38, "O"],
    ]);
    expect(orientationAt(dayMs(61000.5)).dut1).toBeCloseTo(-0.601, 9);
    expect(orientationAt(dayMs(61001)).dut1).toBeCloseTo(0.398, 9);
  });

  it("holds the ends outside the table and says so", () => {
    setEarthOrientation([
      [61390, 0.1, 0.3, -0.1, 37, "O"],
      [61391, 0.2, 0.5, -0.2, 37, "P"],
    ]);
    expect(orientationAt(dayMs(61380)).dut1).toBe(-0.1);
    expect(orientationAt(dayMs(61500)).dut1).toBe(-0.2);
    expect(orientationQuality(dayMs(61500))).toBe("held");
    expect(orientationQuality(dayMs(61390.5))).toBe("predicted");
  });

  it("ignores malformed rows", () => {
    setEarthOrientation([[61390, 0.1, 0.3, Number.NaN, 37, "O"] as EopRow, [61391, 0.2, 0.5, -0.2, 37, "O"]]);
    expect(orientationAt(dayMs(61390)).dut1).toBe(-0.2);
  });

  it("turns sidereal time by UT1: −0.1 s of UT1−UTC is 1.5 arcseconds of rotation", () => {
    const t = Date.UTC(2026, 11, 16, 12);
    const utc = gmstAt(t);
    setEarthOrientation([
      [61389, 0, 0, -0.1, 37, "O"],
      [61392, 0, 0, -0.1, 37, "O"],
    ]);
    const radPerS = (2 * Math.PI) / 86164.0905; // one turn per sidereal day
    expect((gmstAt(t) - utc) / (-0.1 * radPerS)).toBeCloseTo(1, 5);
  });

  it("computes the same sidereal time as satellite.js, more finely", () => {
    // satellite.js takes a whole Julian date, which resolves ~40 µs: ~3e-9 rad.
    for (const days of [-3000.25, 0, 9845.123456, 12000.9]) {
      expect(gmst82(days)).toBeCloseTo(gstime(2451545 + days), 8);
    }
  });
});
