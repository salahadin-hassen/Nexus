/// <reference lib="webworker" />
/** Predicts passes for many satellites off the main thread. */
import { json2satrec } from "satellite.js";
import type { Observer, OmmRecord } from "../types";
import { setEarthOrientation, type EopRow } from "./eop";
import { predictPasses, type Pass } from "./passes";
import { orbitFacts } from "./satellite";

export interface PassRequest {
  id: number;
  records: OmmRecord[];
  observer: Observer;
  startMs: number;
  hours: number;
  minPeak: number;
  /** The page's Earth orientation table (workers don't share its modules). */
  eop: EopRow[];
}

export interface SatellitePass extends Pass {
  norad: number;
}

export interface PassReply {
  id: number;
  passes: SatellitePass[];
}

self.onmessage = (event: MessageEvent<PassRequest>) => {
  const { id, records, observer, startMs, hours, minPeak, eop } = event.data;
  setEarthOrientation(eop);
  const passes: SatellitePass[] = [];
  for (const rec of records) {
    let satrec;
    try {
      satrec = json2satrec(rec);
    } catch {
      continue;
    }
    const forecast = predictPasses(satrec, observer, startMs, {
      hours,
      limit: 50,
      minPeak,
      periodMin: orbitFacts(rec).periodMin,
    });
    if (forecast.kind !== "passes") continue;
    for (const p of forecast.passes) passes.push({ ...p, norad: rec.NORAD_CAT_ID });
  }
  passes.sort((a, b) => a.rise - b.rise);
  const reply: PassReply = { id, passes };
  (self as unknown as Worker).postMessage(reply);
};
