import "@fontsource-variable/atkinson-hyperlegible-next";
import "./style.css";
import { AlertScheduler, PassService, WatchList } from "./alerts";
import { CatalogError, fetchCatalog, fetchEarthOrientation, type EopResponse } from "./api";
import { SimClock } from "./clock";
import { fmtAgo, fmtInt } from "./format";
import { GlobeScene } from "./globe/scene";
import { loadObserver, saveObserver } from "./observer";
import { orientationQuality, setEarthOrientation } from "./orbit/eop";
import { Fleet } from "./orbit/fleet";
import { Satellite } from "./orbit/satellite";
import type { Catalog, Observer, OmmRecord } from "./types";
import { Detail } from "./ui/detail";
import { byId } from "./ui/dom";
import { Panel } from "./ui/panel";
import { SkyView } from "./ui/skyview";
import { Timebar } from "./ui/timebar";
import { displayName, VisiblePanel } from "./ui/visible";

const status = byId("status");
const statusText = byId("status-text");
const retry = byId<HTMLButtonElement>("status-retry");

function showStatus(text: string, canRetry = false): void {
  status.hidden = false;
  statusText.textContent = text;
  retry.hidden = !canRetry;
}

async function loadCatalog(): Promise<Catalog> {
  for (;;) {
    try {
      return await fetchCatalog();
    } catch (err) {
      const e = err instanceof CatalogError ? err : new CatalogError(String(err));
      if (e.retryAfterS) {
        showStatus(`${e.message} Trying again in ${e.retryAfterS} s.`);
        await new Promise((r) => setTimeout(r, e.retryAfterS! * 1000));
        continue;
      }
      showStatus(e.message, true);
      await new Promise<void>((resolve) => retry.addEventListener("click", () => resolve(), { once: true }));
      showStatus("Loading orbital elements");
    }
  }
}

function webglAvailable(): boolean {
  try {
    return !!document.createElement("canvas").getContext("webgl2");
  } catch {
    return false;
  }
}

async function start(): Promise<void> {
  if (!webglAvailable()) {
    showStatus("This browser can't draw 3D graphics (WebGL 2 is off or unsupported), so the globe can't be shown.");
    return;
  }

  // Fetched alongside the catalog so the first positions and passes already use UT1.
  let eop: EopResponse | null;
  let catalog: Catalog;
  [catalog, eop] = await Promise.all([loadCatalog(), fetchEarthOrientation()]);
  setEarthOrientation(eop?.rows);
  const satellites: Satellite[] = [];
  for (const rec of catalog.satellites) {
    try {
      satellites.push(new Satellite(rec));
    } catch {
      // An element set SGP4 can't initialise is skipped, not fatal.
    }
  }
  const records = satellites.map((s) => s.omm);
  const byNorad = new Map(satellites.map((s, i) => [s.norad, i]));
  const categoryLabels = new Map(catalog.categories.map((c) => [c.key, c.label]));

  const clock = new SimClock();
  const fleet = new Fleet(records, () => clock.now());
  let texturesReady = false;
  const scene = new GlobeScene(byId("globe"), satellites, fleet, () => (texturesReady = true));
  let observer: Observer = loadObserver();
  scene.setObserver(observer);
  scene.view({ lat: observer.latitude, lon: observer.longitude, distance: scene.fitDistance(1.3) }, false);

  const freshness = byId("freshness");
  const updateFreshness = () => {
    const age = Date.now() - Date.parse(catalog.generated_at);
    freshness.textContent = `${fmtInt(satellites.length)} satellites, updated ${fmtAgo(age)}`;
    const frame: Record<string, string> = {
      measured: "measured Earth rotation and polar motion",
      predicted: "predicted Earth rotation and polar motion",
      held: "the last known Earth rotation (outside the forecast)",
      none: "Earth rotation from UTC, without polar motion (data unavailable)",
    };
    freshness.title = `Orbital elements from ${catalog.source}. Positions use ${frame[orientationQuality(clock.now())]}${eop ? ` from ${eop.source}` : ""}.`;
  };
  updateFreshness();
  setInterval(updateFreshness, 60_000);

  let selected: number | null = null;

  // Alerts and visible passes run on real time and may outlive this page's
  // catalog by days, so they refresh their own copy of the elements.
  let latest = new Map<number, OmmRecord>(records.map((r) => [r.NORAD_CAT_ID, r]));
  let latestAt = Date.now();
  const freshRecords = async (): Promise<Map<number, OmmRecord>> => {
    if (Date.now() - latestAt > 6 * 3_600_000) {
      try {
        latest = new Map((await fetchCatalog()).satellites.map((r) => [r.NORAD_CAT_ID, r]));
        latestAt = Date.now();
        // Measurements replace yesterday's predictions daily.
        const fresh = await fetchEarthOrientation();
        if (fresh) setEarthOrientation((eop = fresh).rows);
      } catch {
        // Offline: the older elements still predict passes, a little less exactly.
      }
    }
    return latest;
  };
  const nameOf = (norad: number) => displayName(latest.get(norad)?.OBJECT_NAME ?? `NORAD ${norad}`);
  const passes = new PassService();
  const watch = new WatchList();
  const alerts = new AlertScheduler(
    passes,
    watch,
    async (ids) => {
      const all = await freshRecords();
      return ids.flatMap((id) => all.get(id) ?? []);
    },
    nameOf,
    () => observer,
  );
  const sky = new SkyView(clock, () => observer);

  function setObserver(o: Observer): void {
    observer = o;
    saveObserver(o);
    scene.setObserver(o);
    detail.setObserver(o, clock.now());
    visible.setObserver(o);
    alerts.invalidate();
    scene.view({ lat: o.latitude, lon: o.longitude, distance: Math.max(2.2, scene.camera.position.length()) });
  }

  const detail = new Detail(categoryLabels, observer, {
    onClose: () => select(null),
    onFollow: (on) => scene.setFollow(on),
    onObserverChange: setObserver,
    onFindInSky: (sat) => sky.open(sat),
    isWatched: (norad) => watch.has(norad),
    onWatch: (norad) => watch.toggle(norad),
  });

  const visible = new VisiblePanel(observer, passes, watch, freshRecords, nameOf, {
    onSelect: (norad) => {
      const i = byNorad.get(norad);
      if (i !== undefined) select(i, true);
    },
    onObserverChange: setObserver,
    onPermission: () => alerts.invalidate(),
  });
  watch.onChange(() => detail.syncWatch());
  alerts.start();

  const panel = new Panel(satellites, catalog.categories, {
    onSelect: (i) => select(i, true),
    onVisibilityChange: (v) => scene.setVisibility(v),
  });

  function select(index: number | null, fly = false): void {
    selected = index;
    scene.select(index);
    panel.setSelected(index);
    if (index === null) {
      detail.hide();
      history.replaceState(null, "", location.pathname + location.search);
      return;
    }
    const sat = satellites[index];
    detail.show(sat, clock.now());
    panel.reveal(index);
    history.replaceState(null, "", `#${sat.norad}`);
    document.title = `${sat.name}: Nexus`;
    if (fly) {
      const s = sat.stateAt(clock.now());
      if (s) {
        const distance = Math.max(2.4, Math.min(14, 1 + (s.altitudeKm / 6378) * 2.6 + 1.2));
        scene.view({ lat: s.latitude, lon: s.longitude, distance });
      }
    }
    closePanelOnSmallScreens();
  }

  scene.onUserMove = () => detail.setFollow(false);

  // Picking and hover.
  const canvas = scene.renderer.domElement;
  const tooltip = byId("tooltip");
  let down: { x: number; y: number } | null = null;
  canvas.addEventListener("pointerdown", (e) => (down = { x: e.clientX, y: e.clientY }));
  canvas.addEventListener("pointerup", (e) => {
    if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) return;
    const i = scene.pick(e.clientX, e.clientY);
    if (i !== null) select(i);
  });
  let hoverQueued = false;
  canvas.addEventListener("pointermove", (e) => {
    if (e.pointerType !== "mouse" || hoverQueued) return;
    hoverQueued = true;
    requestAnimationFrame(() => {
      hoverQueued = false;
      const i = scene.pick(e.clientX, e.clientY);
      canvas.style.cursor = i === null ? "" : "pointer";
      if (i === null) {
        tooltip.hidden = true;
        return;
      }
      tooltip.textContent = satellites[i].name;
      tooltip.style.setProperty("transform", `translate(${e.clientX + 14}px, ${e.clientY + 10}px)`);
      tooltip.hidden = false;
    });
  });
  canvas.addEventListener("pointerleave", () => (tooltip.hidden = true));

  document.addEventListener("keydown", (e) => {
    // Escape first clears a field being typed in (the browser does that), then closes the card.
    const typing = e.target instanceof HTMLInputElement && e.target.value !== "";
    if (byId<HTMLDialogElement>("sky").open) return; // the dialog handles its own keys
    if (e.key === "Escape" && selected !== null && !typing) select(null);
    if (e.key === "/" && !(e.target instanceof HTMLInputElement)) {
      e.preventDefault();
      byId<HTMLInputElement>("search").focus();
    }
  });

  // Mobile: the panel is a sheet that opens over the globe.
  const panelEl = byId("panel");
  const toggle = byId<HTMLButtonElement>("panel-toggle");
  toggle.addEventListener("click", () => {
    const open = !panelEl.classList.contains("open");
    panelEl.classList.toggle("open", open);
    toggle.setAttribute("aria-expanded", String(open));
  });
  function closePanelOnSmallScreens(): void {
    if (matchMedia("(max-width: 760px)").matches) {
      panelEl.classList.remove("open");
      toggle.setAttribute("aria-expanded", "false");
    }
  }

  const timebar = new Timebar(clock);

  // Deep link: /#25544 opens that satellite.
  const fromHash = () => {
    const id = Number(location.hash.slice(1));
    const i = byNorad.get(id);
    if (i !== undefined) select(i, true);
  };
  window.addEventListener("hashchange", fromHash);

  let lastUi = 0;
  const loop = (t: number) => {
    const now = clock.now();
    scene.frame(now);
    if (t - lastUi > 250) {
      lastUi = t;
      timebar.update();
      if (selected !== null) detail.update(now);
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);

  await fleet.ready;
  fromHash();
  const reveal = () => {
    if (texturesReady) status.hidden = true;
    else requestAnimationFrame(reveal);
  };
  reveal();
}

start().catch((err) => {
  console.error(err);
  showStatus("Something went wrong while starting the tracker. Reload the page to try again.");
});
