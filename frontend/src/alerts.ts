/**
 * Pass alerts: a watch list, upcoming visible passes, system notifications a
 * few minutes before each one, and a calendar file for when the page is shut.
 *
 * Notifications come from this page, so they only fire while Nexus is open in
 * a tab (a background tab is fine). The calendar export covers the rest.
 */
import { compass } from "./orbit/passes";
import { earthOrientationTable } from "./orbit/eop";
import type { PassReply, PassRequest, SatellitePass } from "./orbit/passes.worker";
import type { Observer, OmmRecord } from "./types";

export const ALERT_LEAD_MS = 5 * 60_000;
const WATCH_KEY = "nexus.watch";
const SENT_KEY = "nexus.alerted";
const DEFAULT_WATCH = [25544, 48274]; // ISS (Zarya), Tiangong (Tianhe)

// ── Pass predictions in a worker ──────────────────────────────────────────

export class PassService {
  private worker = new Worker(new URL("./orbit/passes.worker.ts", import.meta.url), { type: "module" });
  private nextId = 0;
  private pending = new Map<number, (p: SatellitePass[]) => void>();

  constructor() {
    this.worker.onmessage = (e: MessageEvent<PassReply>) => {
      this.pending.get(e.data.id)?.(e.data.passes);
      this.pending.delete(e.data.id);
    };
  }

  /** Passes that get above `minPeak` while they can be seen with the eye, in time order. */
  async visible(records: OmmRecord[], observer: Observer, startMs: number, hours: number, minPeak = 15): Promise<SatellitePass[]> {
    const id = ++this.nextId;
    const req: PassRequest = { id, records, observer, startMs, hours, minPeak, eop: earthOrientationTable() };
    const all = await new Promise<SatellitePass[]>((resolve) => {
      this.pending.set(id, resolve);
      this.worker.postMessage(req);
    });
    return all.filter((p) => p.visible && p.visiblePeakElevation! >= minPeak && p.visibleUntil! > startMs);
  }
}

// ── Watch list ────────────────────────────────────────────────────────────

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage refused (private mode): the choice lasts for this visit.
  }
}

export class WatchList {
  private ids: Set<number>;
  private listeners = new Set<() => void>();

  constructor() {
    this.ids = new Set(readJson<number[]>(WATCH_KEY, DEFAULT_WATCH));
  }

  has(norad: number): boolean {
    return this.ids.has(norad);
  }

  toggle(norad: number): boolean {
    if (this.ids.has(norad)) this.ids.delete(norad);
    else this.ids.add(norad);
    writeJson(WATCH_KEY, [...this.ids]);
    this.listeners.forEach((fn) => fn());
    return this.ids.has(norad);
  }

  all(): number[] {
    return [...this.ids];
  }

  onChange(fn: () => void): void {
    this.listeners.add(fn);
  }
}

// ── Notifications ─────────────────────────────────────────────────────────

export type AlertPermission = "granted" | "denied" | "default" | "unsupported";

export function alertPermission(): AlertPermission {
  if (!("Notification" in window)) return "unsupported";
  return Notification.permission;
}

export async function requestAlerts(): Promise<AlertPermission> {
  if (!("Notification" in window)) return "unsupported";
  const result = await Notification.requestPermission();
  if (result === "granted") await registration();
  return result;
}

let swRegistration: Promise<ServiceWorkerRegistration | null> | null = null;

/** Android Chrome only shows notifications through a service worker. */
function registration(): Promise<ServiceWorkerRegistration | null> {
  if (!swRegistration) {
    swRegistration =
      "serviceWorker" in navigator
        ? navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).then(
            () => navigator.serviceWorker.ready,
            () => null,
          )
        : Promise.resolve(null);
  }
  return swRegistration;
}

export interface AlertText {
  title: string;
  body: string;
}

export function alertText(name: string, p: SatellitePass, now: number): AlertText {
  const start = p.visibleFrom ?? p.rise;
  const mins = Math.max(1, Math.round((start - now) / 60_000));
  const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
  const appears = p.visibleFrom && p.visibleFrom > p.rise + 15_000 ? "comes out of Earth's shadow" : "rises";
  return {
    title: `${name} in ${mins} min`,
    body:
      `It ${appears} at ${time.format(start)} in the ${compass(p.visibleFromAzimuth ?? p.riseAzimuth)}, ` +
      `gets ${Math.round(p.visiblePeakElevation ?? p.peakElevation)}° up in the ${compass(p.visiblePeakAzimuth ?? p.peakAzimuth)}, ` +
      `and can be seen until ${time.format(p.visibleUntil ?? p.set)}.`,
  };
}

async function show(text: AlertText, norad: number): Promise<void> {
  const reg = await registration();
  const options: NotificationOptions = {
    body: text.body,
    tag: `nexus-${norad}`,
    icon: `${import.meta.env.BASE_URL}icon.png`,
    data: { url: `${location.origin}${import.meta.env.BASE_URL}#${norad}` },
  };
  if (reg) await reg.showNotification(text.title, options);
  else new Notification(text.title, options);
}

/**
 * Checks the watch list twice a minute and notifies once per pass, a few
 * minutes before it can be seen. Uses the real time, not the simulated one.
 */
export class AlertScheduler {
  private passes: SatellitePass[] = [];
  private computedAt = 0;
  private version = 0;
  private busy = false;
  /** Rise time of the last pass announced, per satellite. */
  private sent = readJson<Record<string, number>>(SENT_KEY, {});

  constructor(
    private service: PassService,
    private watch: WatchList,
    private records: (ids: number[]) => Promise<OmmRecord[]>,
    private name: (norad: number) => string,
    private observer: () => Observer,
  ) {
    watch.onChange(() => this.invalidate());
  }

  /** The watch list, location or permission changed: predict again. */
  invalidate(): void {
    this.version++;
    this.computedAt = 0;
    void this.tick();
  }

  start(): void {
    window.setInterval(() => void this.tick(), 30_000);
    void this.tick();
  }

  private async tick(): Promise<void> {
    if (alertPermission() !== "granted" || this.busy) return;
    this.busy = true;
    try {
      while (Date.now() - this.computedAt > 30 * 60_000) {
        const version = this.version;
        const now = Date.now();
        const records = await this.records(this.watch.all());
        const passes = await this.service.visible(records, this.observer(), now, 24);
        if (version !== this.version) continue; // changed meanwhile: start over
        this.passes = passes;
        this.computedAt = now;
      }
      const now = Date.now();
      for (const p of this.passes) {
        const start = p.visibleFrom ?? p.rise;
        if (start < now || start - now > ALERT_LEAD_MS) continue;
        // A refresh moves the predicted rise by seconds; the next real pass
        // is at least an hour away.
        if (Math.abs((this.sent[p.norad] ?? 0) - p.rise) < 30 * 60_000) continue;
        this.sent[p.norad] = p.rise;
        writeJson(SENT_KEY, this.sent);
        await show(alertText(this.name(p.norad), p, now), p.norad);
      }
    } finally {
      this.busy = false;
    }
  }
}

// ── Calendar export ───────────────────────────────────────────────────────

function icsDate(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

function icsText(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\n/g, "\\n");
}

/** An iCalendar file with one event per visible pass and a reminder before each. */
export function passesToIcs(passes: SatellitePass[], names: (norad: number) => string, observer: Observer, now: number): string {
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Nexus//Satellite passes//EN", "CALSCALE:GREGORIAN"];
  for (const p of passes) {
    const text = alertText(names(p.norad), p, (p.visibleFrom ?? p.rise) - ALERT_LEAD_MS);
    lines.push(
      "BEGIN:VEVENT",
      `UID:${p.norad}-${Math.round(p.rise / 1000)}@nexus`,
      `DTSTAMP:${icsDate(now)}`,
      `DTSTART:${icsDate(p.visibleFrom ?? p.rise)}`,
      `DTEND:${icsDate(p.visibleUntil ?? p.set)}`,
      `SUMMARY:${icsText(`${names(p.norad)} visible`)}`,
      `DESCRIPTION:${icsText(`${text.body}\nPredicted for ${observer.name}. Check Nexus nearer the time: orbits change.`)}`,
      `LOCATION:${icsText(observer.name)}`,
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      `DESCRIPTION:${icsText(`${names(p.norad)} in 5 min`)}`,
      "TRIGGER:-PT5M",
      "END:VALARM",
      "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR");
  // RFC 5545 wants CRLF line endings and lines folded at 75 octets.
  return lines.map(fold).join("\r\n") + "\r\n";
}

function fold(line: string): string {
  const out: string[] = [];
  let rest = line;
  while (new TextEncoder().encode(rest).length > 75) {
    let cut = 75;
    while (new TextEncoder().encode(rest.slice(0, cut)).length > 75) cut--;
    out.push(rest.slice(0, cut));
    rest = " " + rest.slice(cut);
  }
  out.push(rest);
  return out.join("\r\n");
}

export function download(filename: string, content: string, type: string): void {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
