import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fixtures from "./fixtures.json";
import { Satellite, orbitFacts } from "../../src/orbit/satellite";
import { compass, lookAngle, predictPasses, sunElevation } from "../../src/orbit/passes";
import { geodeticToScene, gmstAt, MU_KM3_S2, temeToScene, EARTH_RADIUS_KM } from "../../src/orbit/frames";
import { setEarthOrientation, type EopRow } from "../../src/orbit/eop";
import type { OmmRecord } from "../../src/types";

// Both sides use measured Earth orientation: Skyfield from the IERS
// finals2000A file, Nexus from CelesTrak's copy of the same series.
beforeAll(() => setEarthOrientation(fixtures.eop as EopRow[]));
afterAll(() => setEarthOrientation(null));

function angleDiff(a: number, b: number): number {
  return Math.abs(((a - b + 540) % 360) - 180);
}

function itrfError(s: { ecf: { x: number; y: number; z: number } }, ref: { itrfKm: number[] }): number {
  const [x, y, z] = ref.itrfKm;
  return Math.hypot(s.ecf.x - x, s.ecf.y - y, s.ecf.z - z);
}

describe("position against Skyfield", () => {
  for (const { omm, positions } of fixtures.satellites) {
    const sat = new Satellite(omm as OmmRecord);
    for (const ref of positions) {
      it(`${omm.OBJECT_NAME} at +${(ref.ms - positions[0].ms) / 3.6e6} h`, () => {
        const s = sat.stateAt(ref.ms)!;
        expect(s).not.toBeNull();
        // Earth-fixed position within a metre: UT1 alone is worth ~50 m here, polar motion ~10 m.
        expect(itrfError(s, ref)).toBeLessThan(0.001);
        expect(Math.abs(s.latitude - ref.latitude)).toBeLessThan(1e-5);
        expect(angleDiff(s.longitude, ref.longitude)).toBeLessThan(1e-5);
        expect(Math.abs(s.altitudeKm - ref.altitudeKm)).toBeLessThan(0.001);
      });
    }
  }

  it("without Earth orientation data, falls back to UTC and a fixed pole (hundreds of metres)", () => {
    setEarthOrientation(null);
    try {
      let worst = 0;
      for (const { omm, positions } of fixtures.satellites) {
        const sat = new Satellite(omm as OmmRecord);
        for (const ref of positions) worst = Math.max(worst, itrfError(sat.stateAt(ref.ms)!, ref));
      }
      expect(worst).toBeGreaterThan(0.01);
      expect(worst).toBeLessThan(0.5);
    } finally {
      setEarthOrientation(fixtures.eop as EopRow[]);
    }
  });
});

describe("pass prediction against Skyfield", () => {
  for (const { observer, passes: refPasses } of fixtures.passes) {
    it(`ISS over ${observer.name}`, () => {
      const iss = fixtures.satellites.find((s) => s.omm.NORAD_CAT_ID === 25544)!;
      const sat = new Satellite(iss.omm as OmmRecord);
      const start = Date.parse(fixtures.start);
      const forecast = predictPasses(sat.satrec, observer, start, {
        hours: 48,
        limit: 100,
        minPeak: 0,
        periodMin: sat.facts.periodMin,
      });
      expect(forecast.kind).toBe("passes");
      if (forecast.kind !== "passes") return;
      // Skyfield only reports passes that both rise and set inside the window.
      const ours = forecast.passes.filter((p) => !p.inProgress);
      expect(ours.length).toBe(refPasses.length);
      ours.forEach((p, i) => {
        const ref = refPasses[i];
        // Skyfield's find_events places events to 0.5 s (ours to 0.1 s), so
        // times are checked to that; the look angles below check the geometry.
        expect(Math.abs(p.rise - ref.rise)).toBeLessThan(600);
        expect(Math.abs(p.set - ref.set)).toBeLessThan(600);
        expect(Math.abs(p.peak - ref.peak)).toBeLessThan(1000);
        expect(Math.abs(p.peakElevation - ref.peakElevation)).toBeLessThan(0.001);
        expect(angleDiff(p.peakAzimuth, ref.peakAzimuth)).toBeLessThan(0.5);
        // When it can be seen: our shadow edge is the middle of the penumbra,
        // Skyfield's a point Sun, which differ by about a second for the ISS.
        expect(p.visible).toBe(ref.visibleFrom !== null);
        if (ref.visibleFrom !== null) {
          expect(Math.abs(p.visibleFrom! - ref.visibleFrom)).toBeLessThan(3000);
          expect(Math.abs(p.visibleUntil! - ref.visibleUntil!)).toBeLessThan(3000);
          const inWindow = p.peak >= p.visibleFrom! && p.peak <= p.visibleUntil!;
          if (inWindow) expect(p.visiblePeakElevation).toBeCloseTo(p.peakElevation, 6);
          else expect(p.visiblePeakElevation!).toBeLessThan(p.peakElevation);
        }
      });
    });
  }

  for (const { observer, looks } of fixtures.passes) {
    it(`ISS look angles over ${observer.name} at the same instants`, () => {
      const iss = fixtures.satellites.find((s) => s.omm.NORAD_CAT_ID === 25544)!;
      const sat = new Satellite(iss.omm as OmmRecord);
      for (const ref of looks) {
        const la = lookAngle(sat.satrec, observer, ref.ms)!;
        // 1e-4° is ~3 m across at 1,700 km, the sort of range these samples are at.
        expect(Math.abs(la.trueElevation - ref.trueElevation)).toBeLessThan(1e-4);
        expect(Math.abs(la.elevation - ref.elevation)).toBeLessThan(1e-4); // refracted
        expect(angleDiff(la.azimuth, ref.azimuth) * Math.cos((ref.elevation * Math.PI) / 180)).toBeLessThan(1e-4);
        expect(Math.abs(la.rangeKm - ref.rangeKm)).toBeLessThan(0.005);
      }
    });
  }

  it("reports a geostationary satellite as always up or never up", () => {
    const geo = fixtures.satellites.find((s) => s.omm.CATEGORY === "geo")!;
    const sat = new Satellite(geo.omm as OmmRecord);
    const forecast = predictPasses(sat.satrec, fixtures.passes[0].observer, Date.parse(fixtures.start), {
      hours: 24,
      periodMin: sat.facts.periodMin,
    });
    expect(["always-up", "never-up"]).toContain(forecast.kind);
  });
});

describe("sun elevation against Skyfield", () => {
  for (const ref of fixtures.sun) {
    it(`${ref.observer.name} at ${new Date(ref.ms).toISOString()}`, () => {
      // satellite.js uses a low-precision solar ephemeris (~0.01°); allow
      // for that plus aberration, which Skyfield's apparent position includes.
      expect(Math.abs(sunElevation(ref.observer, ref.ms) - ref.elevation)).toBeLessThan(0.05);
    });
  }
});

describe("orbit facts", () => {
  it("derives ISS period and altitudes from the mean motion", () => {
    const f = orbitFacts({ MEAN_MOTION: 15.5, ECCENTRICITY: 0.0007, INCLINATION: 51.6 });
    expect(f.periodMin).toBeCloseTo(92.9, 1);
    expect(f.apogeeKm).toBeGreaterThan(400);
    expect(f.perigeeKm).toBeLessThan(f.apogeeKm);
    expect(f.regime).toBe("LEO");
  });

  it("the altitude range contains the live altitude over a whole orbit", () => {
    const iss = fixtures.satellites[0];
    const sat = new Satellite(iss.omm as OmmRecord);
    const t0 = iss.positions[0].ms;
    const range = sat.altitudeRange(t0)!;
    for (let k = 0; k < 50; k++) {
      const alt = sat.stateAt(t0 + k * 111_000)!.altitudeKm;
      expect(alt).toBeGreaterThanOrEqual(range.min - 0.5);
      expect(alt).toBeLessThanOrEqual(range.max + 0.5);
    }
  });

  it("estimates position and timing error from the measured drift rate", () => {
    const omm = fixtures.satellites[0].omm as OmmRecord;
    const plain = new Satellite(omm);
    expect(plain.uncertaintyKm(plain.epochMs)).toBeNull();
    const sat = new Satellite({ ...omm, ERROR_KM_PER_DAY: 2 });
    expect(sat.uncertaintyKm(sat.epochMs)).toBe(1);
    expect(sat.uncertaintyKm(sat.epochMs + 3 * 86_400_000)).toBeCloseTo(7, 9);
    expect(sat.uncertaintyKm(sat.epochMs - 86_400_000)).toBeCloseTo(3, 9); // either side of the epoch
    // ISS: ~7.66 km/s, so 7 km is about 0.9 s.
    expect(sat.timingUncertaintyS(sat.epochMs + 3 * 86_400_000)).toBeCloseTo(7 / 7.66, 1);
  });

  it("classifies regimes", () => {
    expect(orbitFacts({ MEAN_MOTION: 2.0056, ECCENTRICITY: 0.01, INCLINATION: 55 }).regime).toBe("MEO");
    expect(orbitFacts({ MEAN_MOTION: 1.0027, ECCENTRICITY: 0.0002, INCLINATION: 0.05 }).regime).toBe("GEO");
    expect(orbitFacts({ MEAN_MOTION: 2.006, ECCENTRICITY: 0.72, INCLINATION: 63.4 }).regime).toBe("HEO");
  });
});

describe("frames", () => {
  it("puts 0° E on +x, 90° E on −z and the north pole on +y", () => {
    const [x0, , z0] = geodeticToScene(0, 0);
    const [x90, , z90] = geodeticToScene(0, 90);
    const [, yN] = geodeticToScene(90, 0);
    expect(x0).toBeCloseTo(1, 6);
    expect(z0).toBeCloseTo(0, 6);
    expect(x90).toBeCloseTo(0, 6);
    expect(z90).toBeCloseTo(-1, 6);
    expect(yN).toBeCloseTo(1 - 1 / 298.257223563, 6);
  });

  it("agrees with the exact state when rotating TEME to the scene", () => {
    const iss = fixtures.satellites[0];
    const sat = new Satellite(iss.omm as OmmRecord);
    const t = iss.positions[0].ms;
    const s = sat.stateAt(t)!;
    const out = new Float32Array(3);
    temeToScene(s.eci.x, s.eci.y, s.eci.z, gmstAt(t), out, 0);
    expect(out[0]).toBeCloseTo(s.ecf.x / EARTH_RADIUS_KM, 5);
    expect(out[1]).toBeCloseTo(s.ecf.z / EARTH_RADIUS_KM, 5);
    expect(out[2]).toBeCloseTo(-s.ecf.y / EARTH_RADIUS_KM, 5);
  });

  it("two-body extrapolation stays within 1 km of SGP4 over 60 s for the ISS", () => {
    const sat = new Satellite(fixtures.satellites[0].omm as OmmRecord);
    const t0 = fixtures.satellites[0].positions[0].ms;
    const a = sat.stateAt(t0)!;
    const pv = { r: a.eci, v: velocityAt(sat, t0) };
    const dt = 60;
    const r = Math.hypot(pv.r.x, pv.r.y, pv.r.z);
    const k = -MU_KM3_S2 / r ** 3;
    const guess = {
      x: pv.r.x + pv.v.x * dt + 0.5 * k * pv.r.x * dt * dt,
      y: pv.r.y + pv.v.y * dt + 0.5 * k * pv.r.y * dt * dt,
      z: pv.r.z + pv.v.z * dt + 0.5 * k * pv.r.z * dt * dt,
    };
    const exact = sat.stateAt(t0 + dt * 1000)!.eci;
    expect(Math.hypot(guess.x - exact.x, guess.y - exact.y, guess.z - exact.z)).toBeLessThan(1);
  });

  it("names compass points", () => {
    expect(compass(0)).toBe("N");
    expect(compass(359)).toBe("N");
    expect(compass(135)).toBe("SE");
    expect(compass(-90)).toBe("W");
  });
});

function velocityAt(sat: Satellite, ms: number) {
  const h = 0.5;
  const a = sat.stateAt(ms - h * 1000)!.eci;
  const b = sat.stateAt(ms + h * 1000)!.eci;
  return { x: (b.x - a.x) / (2 * h), y: (b.y - a.y) / (2 * h), z: (b.z - a.z) / (2 * h) };
}
