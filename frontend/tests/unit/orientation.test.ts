import { describe, expect, it } from "vitest";
import { aimFromOrientation, guide } from "../../src/orientation";

function close(a: number, b: number, tol = 1e-6) {
  expect(Math.abs(((a - b + 540) % 360) - 180)).toBeLessThan(tol);
}

describe("where the back camera points", () => {
  it("held upright facing north, it looks north at the horizon", () => {
    const aim = aimFromOrientation(0, 90, 0);
    close(aim.azimuth, 0);
    expect(aim.elevation).toBeCloseTo(0, 6);
  });

  it("turning the phone left (alpha up) turns the view west", () => {
    const aim = aimFromOrientation(90, 90, 0);
    close(aim.azimuth, 270);
  });

  it("tilting the top back raises the view", () => {
    const aim = aimFromOrientation(0, 135, 0);
    close(aim.azimuth, 0);
    expect(aim.elevation).toBeCloseTo(45, 6);
  });

  it("lying flat, screen up, it looks straight down", () => {
    expect(aimFromOrientation(123, 0, 0).elevation).toBeCloseTo(-90, 6);
  });

  it("upright facing east", () => {
    close(aimFromOrientation(270, 90, 0).azimuth, 90);
  });

  it("in landscape, held upright with the camera facing east", () => {
    // Device x up, y north, z (screen) west: alpha 0, beta 0, gamma −90.
    const aim = aimFromOrientation(0, 0, -90);
    close(aim.azimuth, 90);
    expect(aim.elevation).toBeCloseTo(0, 6);
  });
});

describe("guidance", () => {
  it("turns the short way round", () => {
    const g = guide({ azimuth: 350, elevation: 20 }, { azimuth: 30, elevation: 20 });
    expect(g.turn).toBeCloseTo(40);
    expect(g.text).toBe("Turn right 40°.");
  });

  it("combines turning and tilting", () => {
    const g = guide({ azimuth: 100, elevation: 10 }, { azimuth: 60, elevation: 40 });
    expect(g.text).toBe("Turn left 40° and tilt up 30°.");
  });

  it("is on target within a few degrees", () => {
    expect(guide({ azimuth: 200, elevation: 30 }, { azimuth: 203, elevation: 34 }).onTarget).toBe(true);
  });

  it("near the zenith, azimuth barely matters", () => {
    expect(guide({ azimuth: 0, elevation: 86 }, { azimuth: 90, elevation: 88 }).onTarget).toBe(true);
  });
});
