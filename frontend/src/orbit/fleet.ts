/**
 * Positions for the whole catalog, every frame.
 *
 * A worker runs SGP4 for every satellite a few times a second. Between those
 * snapshots each position is carried forward with two-body motion
 * (r + v·dt + ½·a·dt², a = −μr/|r|³). For a low orbit the difference from
 * SGP4 is about 2 m after one second and 0.3 km after a minute, far below
 * what a pixel covers; the selected satellite is always propagated exactly.
 */
import type { OmmRecord } from "../types";
import { gmstAt, MU_KM3_S2, temeToScene } from "./frames";
import type { WorkerRequest, WorkerSnapshot } from "./propagator.worker";

const MIN_INTERVAL_MS = 100;
const MAX_EXTRAPOLATION_S = 180;

export class Fleet {
  readonly count: number;
  /** Scene-space positions, 3 floats per satellite; NaN when unknown. */
  readonly scenePositions: Float32Array;
  private worker: Worker;
  private snapshot: WorkerSnapshot | null = null;
  private requestId = 0;
  private inFlight = false;
  private lastRequestAt = 0;
  private readyResolve!: () => void;
  readonly ready: Promise<void>;

  constructor(records: OmmRecord[], private now: () => number) {
    this.count = records.length;
    this.scenePositions = new Float32Array(this.count * 3).fill(NaN);
    this.ready = new Promise((resolve) => (this.readyResolve = resolve));
    this.worker = new Worker(new URL("./propagator.worker.ts", import.meta.url), { type: "module" });
    this.worker.onmessage = (event: MessageEvent<WorkerSnapshot>) => {
      this.inFlight = false;
      const isFirst = this.snapshot === null;
      this.snapshot = event.data;
      if (isFirst) this.readyResolve();
    };
    this.post({ type: "load", records });
    this.request();
  }

  private post(message: WorkerRequest): void {
    this.worker.postMessage(message);
  }

  private request(): void {
    this.inFlight = true;
    this.lastRequestAt = performance.now();
    this.post({ type: "propagate", id: ++this.requestId, timeMs: this.now() });
  }

  /** Advance every position to simulated time `ms`. */
  update(ms: number): void {
    if (!this.inFlight && performance.now() - this.lastRequestAt >= MIN_INTERVAL_MS) this.request();
    const snap = this.snapshot;
    if (!snap) return;
    const dt = (ms - snap.timeMs) / 1000;
    // After a jump in time, hold the last positions until a fresh snapshot.
    if (Math.abs(dt) > MAX_EXTRAPOLATION_S) {
      if (!this.inFlight) this.request();
      return;
    }
    const half = 0.5 * dt * dt;
    const gmst = gmstAt(ms);
    const { pos, vel } = snap;
    const out = this.scenePositions;
    for (let j = 0; j < this.count * 3; j += 3) {
      const x = pos[j];
      if (Number.isNaN(x)) {
        out[j] = out[j + 1] = out[j + 2] = NaN;
        continue;
      }
      const y = pos[j + 1];
      const z = pos[j + 2];
      const r2 = x * x + y * y + z * z;
      const k = -MU_KM3_S2 / (r2 * Math.sqrt(r2));
      temeToScene(
        x + vel[j] * dt + k * x * half,
        y + vel[j + 1] * dt + k * y * half,
        z + vel[j + 2] * dt + k * z * half,
        gmst,
        out,
        j,
      );
    }
  }

  dispose(): void {
    this.worker.terminate();
  }
}
