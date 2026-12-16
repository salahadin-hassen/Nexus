/// <reference lib="webworker" />
/**
 * Propagates the whole catalog with SGP4 off the main thread.
 *
 * Each request names one instant; the reply holds TEME position (km) and
 * velocity (km/s) for every satellite, NaN where SGP4 reports an error.
 */
import { json2satrec, sgp4, type SatRec } from "satellite.js";
import type { OmmRecord } from "../types";

export type WorkerRequest =
  | { type: "load"; records: OmmRecord[] }
  | { type: "propagate"; id: number; timeMs: number };

export interface WorkerSnapshot {
  type: "snapshot";
  id: number;
  timeMs: number;
  pos: Float64Array;
  vel: Float64Array;
}

let satrecs: SatRec[] = [];

self.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  if (msg.type === "load") {
    satrecs = msg.records.map((r) => json2satrec(r));
    return;
  }
  const n = satrecs.length;
  const pos = new Float64Array(n * 3);
  const vel = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) {
    const rec = satrecs[i];
    const minutes = (msg.timeMs - epochMs(rec)) / 60000;
    const pv = sgp4(rec, minutes);
    const j = i * 3;
    if (!pv || typeof pv.position !== "object") {
      pos[j] = pos[j + 1] = pos[j + 2] = NaN;
      vel[j] = vel[j + 1] = vel[j + 2] = NaN;
      continue;
    }
    pos[j] = pv.position.x;
    pos[j + 1] = pv.position.y;
    pos[j + 2] = pv.position.z;
    vel[j] = pv.velocity.x;
    vel[j + 1] = pv.velocity.y;
    vel[j + 2] = pv.velocity.z;
  }
  const reply: WorkerSnapshot = { type: "snapshot", id: msg.id, timeMs: msg.timeMs, pos, vel };
  (self as unknown as Worker).postMessage(reply, [pos.buffer, vel.buffer]);
};

// satrec.jdsatepoch is the element epoch as a Julian date (UTC).
function epochMs(rec: SatRec): number {
  return (rec.jdsatepoch - 2440587.5) * 86_400_000;
}
