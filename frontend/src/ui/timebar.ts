import type { SimClock } from "../clock";
import { fmtUtc } from "../format";
import { byId, h } from "./dom";

const RATES = [1, 10, 60, 600];

/** Shows the simulated time and lets you pause, speed up, or return to now. */
export class Timebar {
  private time = h("time", { class: "time" });
  private mode = h("span", { class: "mode" });
  private pause = h("button", { type: "button", class: "button quiet", "aria-pressed": "false" }, "Pause");
  private rates: HTMLButtonElement[];
  private nowBtn = h("button", { type: "button", class: "button" }, "Back to now");

  constructor(private clock: SimClock) {
    this.rates = RATES.map((r) => {
      const b = h("button", { type: "button", class: "rate", "aria-pressed": "false", title: r === 1 ? "Real time" : `${r} times faster` }, `${r}×`);
      b.addEventListener("click", () => clock.setRate(r));
      return b;
    });
    this.pause.addEventListener("click", () => clock.togglePause());
    this.nowBtn.addEventListener("click", () => clock.goLive());
    byId("timebar").replaceChildren(
      h("div", { class: "time-readout" }, this.mode, this.time),
      h("div", { class: "time-controls" }, this.pause, h("div", { class: "rates", role: "group", "aria-label": "Speed" }, ...this.rates), this.nowBtn),
    );
    clock.onChange(() => this.sync());
    this.sync();
  }

  private sync(): void {
    this.pause.setAttribute("aria-pressed", String(this.clock.paused));
    this.pause.textContent = this.clock.paused ? "Resume" : "Pause";
    this.rates.forEach((b, i) => b.setAttribute("aria-pressed", String(!this.clock.paused && this.clock.rate === RATES[i])));
  }

  update(): void {
    const now = this.clock.now();
    this.time.textContent = fmtUtc(now);
    this.time.setAttribute("datetime", new Date(now).toISOString());
    const live = this.clock.live;
    this.mode.textContent = live ? "Live" : this.clock.paused ? "Paused" : "Simulated";
    this.mode.classList.toggle("sim", !live);
    this.nowBtn.hidden = live;
  }
}
