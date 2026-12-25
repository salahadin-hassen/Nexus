import { describe, expect, it } from "vitest";
import fixtures from "./fixtures.json";
import { apparentAltitude, standardPressure } from "../../src/orbit/refraction";

describe("refraction", () => {
  it("lifts the horizon by about half a degree at sea level, less up a mountain", () => {
    expect(apparentAltitude(0, 0)).toBeCloseTo(0.48, 2);
    expect(apparentAltitude(0, 2.355)).toBeLessThan(apparentAltitude(0, 0) * 0.8);
  });

  it("is negligible overhead and absent well below the horizon", () => {
    expect(apparentAltitude(89.95, 0)).toBe(89.95);
    expect(apparentAltitude(45, 0) - 45).toBeLessThan(0.02);
    expect(apparentAltitude(-3, 0)).toBe(-3);
  });

  it("puts the apparent horizon where Skyfield does for each observer", () => {
    for (const { observer, horizon } of fixtures.passes) {
      expect(Math.abs(apparentAltitude(horizon, observer.height))).toBeLessThan(1e-4);
    }
  });

  it("uses a standard atmosphere of 1010 mbar at sea level", () => {
    expect(standardPressure(0)).toBe(1010);
    expect(standardPressure(9.1)).toBeCloseTo(1010 / Math.E, 6);
  });
});
