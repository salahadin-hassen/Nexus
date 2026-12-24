import { describe, expect, it } from "vitest";
import { alertText, passesToIcs } from "../../src/alerts";
import type { SatellitePass } from "../../src/orbit/passes.worker";

const rise = Date.UTC(2026, 11, 20, 2, 0, 0);
const pass = {
  norad: 25544,
  rise,
  riseAzimuth: 315,
  peak: rise + 300_000,
  peakElevation: 62.4,
  peakAzimuth: 45,
  set: rise + 600_000,
  setAzimuth: 135,
  inProgress: false,
  visible: true,
  visibleFrom: rise,
  visibleUntil: rise + 400_000,
  visibleFromAzimuth: 315,
  visiblePeakElevation: 62.4,
  visiblePeakAzimuth: 45,
} as SatellitePass;

describe("alert text", () => {
  it("says when, where and how high", () => {
    const t = alertText("ISS", pass, rise - 5 * 60_000);
    expect(t.title).toBe("ISS in 5 min");
    expect(t.body).toMatch(/^It rises at .* in the NW, gets 62° up in the NE/);
  });

  it("says so when the satellite appears out of Earth's shadow", () => {
    const late = { ...pass, visibleFrom: rise + 120_000, visibleFromAzimuth: 0 };
    expect(alertText("ISS", late, rise).body).toMatch(/^It comes out of Earth's shadow at .* in the N,/);
  });
});

describe("calendar export", () => {
  const ics = passesToIcs([pass], () => "ISS (ZARYA), station", { name: "Addis Ababa", latitude: 9, longitude: 38.7, height: 0 }, rise - 1e7);

  it("uses the visible window, in UTC, with a reminder", () => {
    expect(ics).toContain("DTSTART:20261220T020000Z\r\n");
    expect(ics).toContain("DTEND:20261220T020640Z\r\n");
    expect(ics).toContain("TRIGGER:-PT5M\r\n");
    expect(ics).toContain("SUMMARY:ISS (ZARYA)\\, station visible");
  });

  it("keeps every line within 75 octets and loses nothing when folding", () => {
    const enc = new TextEncoder();
    for (const line of ics.split("\r\n")) expect(enc.encode(line).length).toBeLessThanOrEqual(75);
    expect(ics.replace(/\r\n /g, "")).toContain("Check Nexus nearer the time: orbits change.");
  });
});
