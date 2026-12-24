import { categoryColor } from "../categories";
import type { SimClock } from "../clock";
import { fmtIn, fmtInt } from "../format";
import { guide, PhoneCompass, type Aim } from "../orientation";
import { compass, lookAngle, predictPasses, type Pass } from "../orbit/passes";
import type { Satellite } from "../orbit/satellite";
import type { Observer } from "../types";
import { byId, h } from "./dom";

const SVG = "http://www.w3.org/2000/svg";

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

/** Sky chart coordinates: zenith at the centre, horizon at radius 1, north up, east right. */
function project(a: Aim): [number, number] {
  const r = (90 - Math.max(0, a.elevation)) / 90;
  const az = (a.azimuth * Math.PI) / 180;
  return [r * Math.sin(az), -r * Math.cos(az)];
}

const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });

/**
 * "Find it in the sky": where the satellite is (or will rise) on a chart of
 * your sky, and, on a phone, which way to turn and tilt to point at it.
 */
export class SkyView {
  private dialog = byId<HTMLDialogElement>("sky");
  private sat: Satellite | null = null;
  private pass: Pass | null = null;
  private forecastFrom = 0;
  private forecastUntil = -Infinity;
  private status = h("p", { class: "sky-status" });
  private guidance = h("p", { class: "sky-guidance", "aria-live": "polite" });
  private chart = svg("svg", { viewBox: "-1.25 -1.25 2.5 2.5", class: "sky-chart", role: "img" });
  private dynamic = svg("g");
  private compassBtn = h("button", { type: "button", class: "button" }, "Point with my phone");
  private phone: PhoneCompass;
  private aim: Aim | null = null;
  private frame = 0;

  constructor(
    private clock: SimClock,
    private observer: () => Observer,
  ) {
    this.phone = new PhoneCompass((aim) => (this.aim = aim));
    this.drawGrid();
    this.chart.append(this.dynamic);
    this.compassBtn.addEventListener("click", () => this.toggleCompass());
    this.dialog.addEventListener("close", () => this.onClose());
    this.dialog.addEventListener("click", (e) => {
      if (e.target === this.dialog) this.dialog.close(); // backdrop
    });
  }

  open(sat: Satellite): void {
    this.sat = sat;
    this.pass = null;
    this.forecastUntil = -Infinity;
    const title = h("h2", { id: "sky-title" }, `Find ${sat.name} in the sky`);
    const close = h("button", { type: "button", class: "button quiet", onclick: () => this.dialog.close() }, "Close");
    this.chart.setAttribute("aria-label", `Sky chart for ${this.observer().name}: the horizon is the outer circle, overhead is the centre, north is up.`);
    const phoneNote = PhoneCompass.supported()
      ? h("p", { class: "note" }, "Hold your phone up as if taking a photo of the sky. Phone compasses are often off by 10° or more, so use this to get close, then look around.")
      : h("p", { class: "note" }, "On a phone, Nexus can use the compass to point you at it.");
    this.say("");
    this.dialog.replaceChildren(
      h("div", { class: "sky-head" }, title, close),
      this.status,
      this.chart,
      h("div", { class: "sky-legend muted" }, "Outer circle: horizon. Rings: 30° and 60° up. Centre: straight overhead."),
      ...(PhoneCompass.supported() ? [h("div", { class: "sky-phone" }, this.compassBtn, this.guidance)] : []),
      phoneNote,
    );
    this.dialog.setAttribute("aria-labelledby", "sky-title");
    this.dialog.showModal();
    cancelAnimationFrame(this.frame);
    const loop = () => {
      this.update();
      this.frame = requestAnimationFrame(loop);
    };
    loop();
  }

  private onClose(): void {
    cancelAnimationFrame(this.frame);
    this.stopCompass();
  }

  private stopCompass(): void {
    this.phone.stop();
    this.aim = null;
    this.compassBtn.textContent = "Point with my phone";
    this.say("");
  }

  /** Runs every frame, so only touch the live region when the words change. */
  private say(text: string, onTarget = false): void {
    if (this.guidance.textContent !== text) this.guidance.textContent = text;
    this.guidance.classList.toggle("on-target", onTarget);
  }

  private async toggleCompass(): Promise<void> {
    if (this.compassBtn.textContent === "Stop") {
      this.stopCompass();
      return;
    }
    try {
      await this.phone.start();
      this.compassBtn.textContent = "Stop";
      this.say("Waiting for the compass. If nothing happens, this device may not have one.");
    } catch (err) {
      this.say((err as Error).message);
    }
  }

  private drawGrid(): void {
    const grid = svg("g", { class: "sky-grid" });
    for (const r of [1, 2 / 3, 1 / 3]) grid.append(svg("circle", { cx: 0, cy: 0, r }));
    grid.append(svg("line", { x1: -1, y1: 0, x2: 1, y2: 0 }), svg("line", { x1: 0, y1: -1, x2: 0, y2: 1 }));
    const labels: [string, number, number][] = [["N", 0, -1.12], ["E", 1.12, 0], ["S", 0, 1.12], ["W", -1.12, 0]];
    for (const [t, x, y] of labels) {
      const text = svg("text", { x, y, class: "sky-cardinal" });
      text.textContent = t;
      grid.append(text);
    }
    this.chart.append(grid);
  }

  private update(): void {
    const sat = this.sat;
    if (!sat) return;
    const now = this.clock.now();
    const obs = this.observer();
    const look = lookAngle(sat.satrec, obs, now);
    if (!look) {
      this.status.textContent = "SGP4 can't place this satellite at this time.";
      return;
    }

    const up = look.elevation > 0;
    if (now > this.forecastUntil || now < this.forecastFrom) {
      const f = predictPasses(sat.satrec, obs, now, { hours: 48, limit: 1, minPeak: 0, periodMin: sat.facts.periodMin });
      this.pass = f.kind === "passes" ? f.passes[0] ?? null : null;
      this.forecastFrom = now;
      this.forecastUntil = this.pass ? this.pass.set : now + 3_600_000;
      this.drawTrack(sat, obs, now);
    }

    const target: Aim | null = up
      ? { azimuth: look.azimuth, elevation: look.elevation }
      : this.pass
        ? { azimuth: this.pass.riseAzimuth, elevation: 0 }
        : null;

    if (up) {
      this.status.textContent = `${fmtInt(look.elevation)}° up in the ${compass(look.azimuth)} (${fmtInt(look.azimuth)}°) now${this.pass ? `, sets ${fmtIn(this.pass.set - now)}` : ""}.`;
    } else if (this.pass) {
      this.status.textContent = `Below your horizon. It rises ${fmtIn(this.pass.rise - now)} in the ${compass(this.pass.riseAzimuth)}, at ${time.format(this.pass.rise)}, and climbs to ${fmtInt(this.pass.peakElevation)}°.`;
    } else {
      this.status.textContent = "It doesn't rise above your horizon in the next two days.";
    }

    this.dynamic.replaceChildren(...(this.trackNodes ?? []));
    const color = categoryColor(sat.omm.CATEGORY);
    if (up) {
      const [x, y] = project(look);
      this.dynamic.append(svg("circle", { cx: x, cy: y, r: 0.055, class: "sky-sat", fill: color }));
    }

    if (this.aim) {
      const [ax, ay] = project(this.aim);
      const cross = svg("g", { class: "sky-aim", transform: `translate(${ax} ${ay})` });
      cross.append(svg("circle", { r: 0.09 }), svg("line", { x1: -0.14, y1: 0, x2: 0.14, y2: 0 }), svg("line", { x1: 0, y1: -0.14, x2: 0, y2: 0.14 }));
      this.dynamic.append(cross);
      if (!this.clock.live) {
        this.say("Go back to live time to point at it: the chart is showing simulated time.");
      } else if (target) {
        const g = guide(this.aim, target);
        if (up) this.say(g.text, g.onTarget);
        else this.say(g.onTarget ? "You're facing where it will rise." : `${g.text} That's where it will rise.`, g.onTarget);
      }
    }
  }

  private trackNodes: SVGElement[] | null = null;

  private drawTrack(sat: Satellite, obs: Observer, now: number): void {
    const p = this.pass;
    if (!p) {
      this.trackNodes = [];
      return;
    }
    const from = Math.max(p.rise, now - 10 * 60_000);
    const pts: string[] = [];
    for (let i = 0; i <= 80; i++) {
      const t = from + ((p.set - from) * i) / 80;
      const la = lookAngle(sat.satrec, obs, t);
      if (!la) continue;
      const [x, y] = project(la);
      pts.push(`${x.toFixed(4)},${y.toFixed(4)}`);
    }
    const nodes: SVGElement[] = [svg("polyline", { points: pts.join(" "), class: "sky-track" })];
    const label = (az: number, text: string) => {
      const [x, y] = project({ azimuth: az, elevation: 0 });
      const t = svg("text", { x: x * 0.86, y: y * 0.86 + 0.03, class: "sky-time" });
      t.textContent = text;
      return t;
    };
    nodes.push(label(p.riseAzimuth, `Rises ${time.format(p.rise)}`), label(p.setAzimuth, `Sets ${time.format(p.set)}`));
    const [px, py] = project({ azimuth: p.peakAzimuth, elevation: p.peakElevation });
    nodes.push(svg("circle", { cx: px, cy: py, r: 0.02, class: "sky-peak" }));
    this.trackNodes = nodes;
  }
}
