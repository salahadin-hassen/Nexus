import { categoryColor } from "../categories";
import { fmt1, fmt2, fmtAgo, fmtDuration, fmtIn, fmtInt, fmtLat, fmtLon } from "../format";
import { compass, isSunlit, lookAngle, predictPasses, type PassForecast } from "../orbit/passes";
import type { Satellite } from "../orbit/satellite";
import type { Observer } from "../types";
import { byId, h } from "./dom";
import { fetchSatInfo } from "../api";
import { aboutLoading, aboutSection } from "./about";
import { locationEditor } from "./location";

const REGIME_LABEL = {
  LEO: "Low Earth orbit",
  MEO: "Medium Earth orbit",
  GEO: "Geostationary orbit",
  HEO: "Highly elliptical orbit",
} as const;

export interface DetailCallbacks {
  onClose(): void;
  onFollow(on: boolean): void;
  onObserverChange(o: Observer): void;
  onFindInSky(sat: Satellite): void;
  isWatched(norad: number): boolean;
  onWatch(norad: number): void;
}

/** The card for the selected satellite: live state, orbit, and passes. */
export class Detail {
  private root = byId("detail");
  private sat: Satellite | null = null;
  private live: Record<string, HTMLElement> = {};
  private followBtn!: HTMLButtonElement;
  private watchBtn: HTMLButtonElement | null = null;
  private passList!: HTMLElement;
  private passTitle!: HTMLElement;
  private ageNote!: HTMLElement;
  private forecast: PassForecast | null = null;
  private forecastAt = 0;
  private forecastValidUntil = 0;

  constructor(
    private categoryLabels: Map<string, string>,
    private observer: Observer,
    private cb: DetailCallbacks,
  ) {}

  show(sat: Satellite, now: number): void {
    this.sat = sat;
    this.forecast = null;
    this.render(now);
    this.root.hidden = false;
    this.update(now);
  }

  hide(): void {
    this.sat = null;
    this.root.hidden = true;
    this.root.replaceChildren();
  }

  setFollow(on: boolean): void {
    this.followBtn?.setAttribute("aria-pressed", String(on));
  }

  syncWatch(): void {
    if (this.sat) this.watchBtn?.setAttribute("aria-pressed", String(this.cb.isWatched(this.sat.norad)));
  }

  setObserver(o: Observer, now: number): void {
    this.observer = o;
    this.forecast = null;
    if (this.sat) {
      this.passTitle.textContent = `Passes over ${o.name}`;
      this.update(now);
    }
  }

  private render(now: number): void {
    const sat = this.sat!;
    const { omm, facts } = sat;
    const swatch = h("span", { class: "swatch", "aria-hidden": "true" });
    swatch.style.setProperty("--swatch", categoryColor(omm.CATEGORY));
    const launchYear = /^\d{4}/.exec(omm.OBJECT_ID)?.[0];

    this.followBtn = h(
      "button",
      { type: "button", class: "button", "aria-pressed": "false", title: "Keep the camera on this satellite" },
      "Follow",
    );
    this.followBtn.addEventListener("click", () => {
      const on = this.followBtn.getAttribute("aria-pressed") !== "true";
      this.setFollow(on);
      this.cb.onFollow(on);
    });

    // Alerts are for passes you can see, so only for satellites bright enough.
    this.watchBtn = omm.BRIGHT
      ? h("button", { type: "button", class: "button", onclick: () => this.cb.onWatch(sat.norad) }, "Alert me")
      : null;
    this.syncWatch();

    const value = (key: string) => (this.live[key] = h("dd", {}, "–"));

    this.passTitle = h("h3", {}, `Passes over ${this.observer.name}`);
    this.passList = h("div", { class: "passes", "aria-live": "polite" });
    this.ageNote = h("p", { class: "note" });
    const about = aboutLoading();
    void fetchSatInfo(sat.norad).then((info) => {
      if (this.sat !== sat) return; // another satellite was picked meanwhile
      const filled = info ? aboutSection(info, sat.name) : null;
      if (filled) about.replaceWith(filled);
      else about.remove();
    });

    this.root.replaceChildren(
      h(
        "header",
        { class: "detail-head" },
        h("div", { class: "detail-title" }, swatch, h("h2", { id: "detail-name" }, sat.name)),
        h(
          "p",
          { class: "muted" },
          `${this.categoryLabels.get(omm.CATEGORY) ?? omm.CATEGORY}, NORAD ${omm.NORAD_CAT_ID}`,
          launchYear ? `, launched ${launchYear}` : "",
        ),
        h(
          "div",
          { class: "detail-actions" },
          h("button", { type: "button", class: "button", onclick: () => this.cb.onFindInSky(sat) }, "Find in the sky"),
          this.watchBtn,
          this.followBtn,
          h("button", { type: "button", class: "button quiet", onclick: () => this.cb.onClose() }, "Close"),
        ),
      ),
      about,
      h(
        "dl",
        { class: "readouts" },
        h("div", {}, h("dt", {}, "Altitude"), value("alt")),
        h("div", {}, h("dt", {}, "Speed"), value("speed")),
        h("div", { class: "wide" }, h("dt", {}, "Over"), value("pos")),
        h("div", {}, h("dt", {}, "Sunlight"), value("sun")),
        h("div", { class: "wide" }, h("dt", {}, "From your location"), value("look")),
      ),
      h(
        "dl",
        { class: "facts" },
        h("div", {}, h("dt", {}, "Orbit"), h("dd", {}, REGIME_LABEL[facts.regime])),
        h("div", {}, h("dt", {}, "Period"), h("dd", {}, periodText(facts.periodMin))),
        h("div", {}, h("dt", {}, "Inclination"), h("dd", {}, `${fmt2(facts.inclinationDeg)}°`)),
        h("div", {}, h("dt", {}, "Altitude range"), h("dd", {}, altitudeRangeText(sat, now))),
      ),
      this.ageNote,
      h(
        "section",
        { class: "passes-section", "aria-label": "Upcoming passes" },
        h("div", { class: "passes-head" }, this.passTitle, locationEditor(this.observer, (o) => this.cb.onObserverChange(o))),
        this.passList,
      ),
    );
  }

  /** Refresh live values; called a few times a second. */
  update(now: number): void {
    const sat = this.sat;
    if (!sat) return;
    const s = sat.stateAt(now);
    if (!s) {
      this.live.alt.textContent = "Unknown";
      this.live.speed.textContent = "Unknown";
      this.live.pos.textContent = "SGP4 can't place this satellite at this time; it may have re-entered.";
      this.live.sun.textContent = "–";
      this.live.look.textContent = "–";
    } else {
      this.live.alt.textContent = `${fmtInt(s.altitudeKm)} km`;
      this.live.speed.textContent = `${fmt2(s.speedKmS)} km/s`;
      this.live.pos.textContent = `${fmtLat(s.latitude)}, ${fmtLon(s.longitude)}`;
      this.live.sun.textContent = isSunlit(sat.satrec, now) ? "In sunlight" : "In Earth's shadow";
      const look = lookAngle(sat.satrec, this.observer, now);
      this.live.look.textContent = !look
        ? "–"
        : look.elevation > 0
          ? `${fmt1(look.elevation)}° above the horizon, ${compass(look.azimuth)} (${fmtInt(look.azimuth)}°), ${fmtInt(look.rangeKm)} km away`
          : `Below the horizon (${fmt1(look.elevation)}°)`;
    }

    const age = sat.elementAgeDays(now);
    const err = sat.uncertaintyKm(now);
    const errText =
      err === null
        ? ""
        : ` Position good to about ±${err < 10 ? fmt1(err) : fmtInt(err)} km now; this satellite's predictions drift about ${fmt1(sat.omm.ERROR_KM_PER_DAY!)} km a day.`;
    this.ageNote.classList.toggle("warn", Math.abs(age) > 7 || (err !== null && err > 10));
    this.ageNote.textContent =
      Math.abs(age) > 7 && err === null
        ? `These elements are ${fmtInt(Math.abs(age))} days from their epoch, so positions may be off by tens of kilometres.`
        : `Orbital elements measured ${fmtAgo(Math.max(0, now - sat.epochMs))}${age < 0 ? " (shown time is before the measurement)" : ""}.${errText}`;

    if (!this.forecast || now < this.forecastAt || now > this.forecastValidUntil) this.computePasses(now);
    this.renderPasses(now);
  }

  private computePasses(now: number): void {
    const sat = this.sat!;
    this.forecast = predictPasses(sat.satrec, this.observer, now, {
      hours: sat.facts.regime === "LEO" ? 48 : 72,
      limit: 6,
      minPeak: 10,
      periodMin: sat.facts.periodMin,
    });
    this.forecastAt = now;
    const first = this.forecast.kind === "passes" ? this.forecast.passes[0] : undefined;
    this.forecastValidUntil = Math.min(first ? first.set : Infinity, now + 3_600_000);
  }

  private renderPasses(now: number): void {
    const f = this.forecast!;
    const sat = this.sat!;
    if (f.kind === "always-up") {
      this.passList.replaceChildren(
        h("p", { class: "note" }, `Always above your horizon: ${fmt1(f.look.elevation)}° up, ${compass(f.look.azimuth)} (${fmtInt(f.look.azimuth)}°).`),
      );
      return;
    }
    if (f.kind === "never-up") {
      this.passList.replaceChildren(h("p", { class: "note" }, "Never rises above your horizon from this location."));
      return;
    }
    if (f.passes.length === 0) {
      this.passList.replaceChildren(
        h("p", { class: "note" }, "No passes higher than 10° in the next two days. Low passes are hidden because buildings and haze block them."),
      );
      return;
    }
    const day = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short" });
    const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
    this.passList.replaceChildren(
      ...f.passes.map((p) => {
        const up = now >= p.rise && now <= p.set;
        const when = up ? `Up now, sets ${fmtIn(p.set - now)}` : now < p.rise ? fmtIn(p.rise - now) : "Just set";
        const slack = sat.timingUncertaintyS(p.peak);
        return h(
          "article",
          { class: `pass${up ? " now" : ""}` },
          h(
            "div",
            { class: "pass-when" },
            h("strong", {}, `${day.format(p.rise)}, ${time.format(p.rise)}–${time.format(p.set)}`),
            h("span", { class: "muted" }, when),
            slack !== null && slack >= 1
              ? h("span", { class: "muted", title: "From how fast this satellite's predictions have drifted before" }, `times ±${fmtInt(slack)} s`)
              : null,
          ),
          h(
            "div",
            { class: "pass-what" },
            h("span", {}, `Peaks ${fmtInt(p.peakElevation)}° up in the ${compass(p.peakAzimuth)}`),
            h("span", { class: "muted" }, `${compass(p.riseAzimuth)} to ${compass(p.setAzimuth)}, ${fmtDuration(p.set - p.rise)}`),
          ),
          p.visible && p.visiblePeakElevation! >= 10 && sat.facts.regime === "LEO"
            ? h(
                "span",
                { class: "badge", title: "The satellite is lit by the Sun while your sky is dark, which is when satellites can be seen." },
                `${sat.omm.BRIGHT ? "Visible to the eye" : "Sunlit in a dark sky"}, ${time.format(p.visibleFrom!)}–${time.format(p.visibleUntil!)}`,
              )
            : null,
        );
      }),
      h("p", { class: "note" }, "Times are in your browser's time zone. Passes lower than 10° are left out."),
    );
  }
}

function altitudeRangeText(sat: Satellite, now: number): string {
  const r = sat.altitudeRange(now);
  return r ? `${fmtInt(r.min)}–${fmtInt(r.max)} km` : "Unknown";
}

function periodText(min: number): string {
  if (min < 180) return `${fmt1(min)} min`;
  const hours = Math.floor(min / 60);
  return `${hours} h ${Math.round(min - hours * 60)} min`;
}
