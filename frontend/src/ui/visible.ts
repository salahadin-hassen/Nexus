import { alertPermission, download, passesToIcs, requestAlerts, type PassService, type WatchList } from "../alerts";
import { fmtInt } from "../format";
import { compass } from "../orbit/passes";
import type { SatellitePass } from "../orbit/passes.worker";
import type { Observer, OmmRecord } from "../types";
import { byId, h } from "./dom";
import { locationEditor } from "./location";

const WATCH_DAYS = 5;
const REFRESH_MS = 10 * 60_000;

/** "SL-16 R/B" is catalog shorthand for a spent rocket body. */
export function displayName(name: string): string {
  return name.replace(/ R\/B\b/, " rocket body").replace(/ DEB\b/, " debris");
}

export interface VisibleCallbacks {
  onSelect(norad: number): void;
  onObserverChange(o: Observer): void;
  onPermission(): void;
}

/** The "Visible passes" tab: alerts, and what can be seen from here tonight. */
export class VisiblePanel {
  private pane = byId("pane-visible");
  private place = h("div", { class: "visible-place" });
  private controls = h("div", { class: "alert-controls" });
  private watched = h("div", { "data-list": "watched" });
  private others = h("div", { "data-list": "others" });
  private watchedPasses: SatellitePass[] = [];
  private brightPasses: SatellitePass[] = [];
  /** The bright-satellite search: slow (seconds), and the same for every watch list, so kept per place. */
  private brightJob?: { key: string; at: number; ready: boolean; passes: Promise<SatellitePass[]> };
  private version = 0;
  private loadedAt = 0;

  constructor(
    private observer: Observer,
    private service: PassService,
    private watch: WatchList,
    private records: () => Promise<Map<number, OmmRecord>>,
    private name: (norad: number) => string,
    private cb: VisibleCallbacks,
  ) {
    this.pane.append(this.place, this.controls, this.watched, this.others);
    this.renderPlace();
    this.renderControls();

    const tabs = [byId("tab-all"), byId("tab-visible")];
    const panes = [byId("pane-all"), this.pane];
    const open = (i: number) => {
      tabs.forEach((t, k) => {
        t.setAttribute("aria-selected", String(k === i));
        t.tabIndex = k === i ? 0 : -1;
        panes[k].hidden = k !== i;
      });
      if (i === 1) this.refreshIfStale();
    };
    tabs.forEach((t, i) => {
      t.addEventListener("click", () => open(i));
      t.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        open(1 - i);
        tabs[1 - i].focus();
      });
    });
    open(0);

    watch.onChange(() => {
      // Move the row at once, using the passes already known, then look further ahead.
      const known = new Map([...this.brightPasses, ...this.watchedPasses].map((p) => [`${p.norad}/${p.rise}`, p]));
      this.watchedPasses = [...known.values()].filter((p) => watch.has(p.norad)).sort((a, b) => a.rise - b.rise);
      if (this.loadedAt) this.renderLists();
      this.renderControls();
      this.invalidate();
    });
    setInterval(() => !this.pane.hidden && this.refreshIfStale(), 60_000);
  }

  setObserver(o: Observer): void {
    this.observer = o;
    this.renderPlace();
    this.invalidate();
  }

  private invalidate(): void {
    this.loadedAt = 0;
    if (!this.pane.hidden) void this.load();
  }

  private refreshIfStale(): void {
    if (Date.now() - this.loadedAt > REFRESH_MS) void this.load();
  }

  private async load(): Promise<void> {
    const version = ++this.version;
    if (!this.watched.hasChildNodes()) this.others.replaceChildren(h("p", { class: "note" }, "Working out what you can see…"));
    const now = Date.now();
    const all = await this.records();
    // The worker answers in order: ask for the short watch list first, so it shows without waiting for the bright list.
    const watchedReply = this.service.visible(this.watch.all().flatMap((id) => all.get(id) ?? []), this.observer, now, WATCH_DAYS * 24);
    const { latitude, longitude, height } = this.observer;
    const key = `${latitude},${longitude},${height}`;
    if (!this.brightJob || this.brightJob.key !== key || now - this.brightJob.at > REFRESH_MS) {
      const bright = [...all.values()].filter((r) => r.BRIGHT);
      this.brightJob = { key, at: now, ready: false, passes: this.service.visible(bright, this.observer, now, 24, 25) };
    }
    const job = this.brightJob;
    const watched = await watchedReply;
    if (version !== this.version) return; // superseded by a newer request
    this.loadedAt = now;
    this.watchedPasses = watched;
    this.renderLists();
    this.renderControls();
    if (job.ready) return;
    const others = await job.passes;
    if (this.brightJob !== job) return; // the place changed meanwhile
    job.ready = true;
    this.brightPasses = others;
    this.renderLists();
  }

  private renderPlace(): void {
    this.place.replaceChildren(
      h("p", {}, "Seen from ", h("strong", {}, this.observer.name)),
      locationEditor(this.observer, (o) => this.cb.onObserverChange(o)),
    );
  }

  private renderControls(): void {
    const state = alertPermission();
    const message = {
      granted: "Alerts are on. They arrive 5 minutes ahead while Nexus is open in a tab. For when it's closed, add the passes to your calendar.",
      denied: "Notifications are blocked for this site. Allow them in your browser's site settings to get alerts.",
      default: "Get a notification 5 minutes before a pass.",
      unsupported: "This browser can't show notifications here. Add the passes to your calendar instead.",
    }[state];
    const turnOn = h("button", { type: "button", class: "button" }, "Turn on alerts");
    turnOn.addEventListener("click", async () => {
      await requestAlerts();
      this.renderControls();
      this.cb.onPermission();
    });
    const calendar = h("button", { type: "button", class: "button quiet", disabled: this.watchedPasses.length === 0 }, "Add to calendar");
    calendar.addEventListener("click", () =>
      download("nexus-passes.ics", passesToIcs(this.watchedPasses, this.name, this.observer, Date.now()), "text/calendar"),
    );
    this.controls.replaceChildren(h("p", {}, message), ...(state === "default" ? [turnOn] : []), calendar);
  }

  private renderLists(): void {
    // Rows are rebuilt and can move between lists: keep keyboard focus on the same control.
    const focused = this.pane.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.key : undefined;
    this.buildLists();
    if (focused) this.pane.querySelector<HTMLElement>(`[data-key="${focused}"]`)?.focus();
  }

  private buildLists(): void {
    const ids = this.watch.all();
    this.watched.replaceChildren(
      h("h2", {}, "Your alerts"),
      ...(ids.length === 0 ? [h("p", { class: "note" }, "No satellites yet. Press Alert me on any pass below.")] : []),
      ...ids.map((id) => {
        const next = this.watchedPasses.find((p) => p.norad === id);
        return this.row(id, next, `Not visible in the next ${WATCH_DAYS} days`);
      }),
    );
    const others = this.brightPasses.filter((p) => !this.watch.has(p.norad));
    this.others.replaceChildren(
      h("h2", {}, "Also visible in the next 24 hours"),
      ...(!this.brightJob?.ready
        ? [h("p", { class: "note" }, "Working out what else you can see…")]
        : others.length === 0
        ? [h("p", { class: "note" }, "Nothing else bright passes over in the dark.")]
        : others.map((p) => this.row(p.norad, p, ""))),
      h("p", { class: "note" }, "From CelesTrak's list of the brightest satellites, passes above 25°. City lights and clouds can still hide them."),
    );
  }

  private row(norad: number, p: SatellitePass | undefined, none: string): HTMLElement {
    const watching = this.watch.has(norad);
    const day = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short" });
    const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
    const name = this.name(norad);
    const from = p ? p.visibleFrom! : 0;
    return h(
      "div",
      { class: "sighting" },
      h(
        "button",
        { type: "button", class: "sighting-open", "data-key": `open-${norad}`, onclick: () => this.cb.onSelect(norad) },
        h("strong", {}, name),
        p
          ? h("span", { class: "when" }, `${day.format(from)}, ${time.format(from)}–${time.format(p.visibleUntil!)}`)
          : h("span", {}, none),
        p ? h("span", {}, `Starts ${compass(p.visibleFromAzimuth!)}, gets ${fmtInt(p.visiblePeakElevation!)}° up in the ${compass(p.visiblePeakAzimuth!)}`) : null,
      ),
      h(
        "button",
        {
          type: "button",
          class: "button",
          "data-key": `watch-${norad}`,
          "aria-pressed": String(watching),
          "aria-label": `Alert me about ${name}`,
          onclick: () => this.watch.toggle(norad),
        },
        "Alert me",
      ),
    );
  }
}
