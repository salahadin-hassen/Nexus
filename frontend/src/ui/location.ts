import { fmtLat, fmtLon } from "../format";
import { locateMe, validLatLon } from "../observer";
import type { Observer } from "../types";
import { h } from "./dom";

/** "Change location": coordinates, or the device's own position. */
export function locationEditor(observer: Observer, onChange: (o: Observer) => void): HTMLElement {
  const lat = h("input", { type: "number", step: "any", min: "-90", max: "90", required: true, value: String(observer.latitude) });
  const lon = h("input", { type: "number", step: "any", min: "-180", max: "180", required: true, value: String(observer.longitude) });
  const error = h("p", { class: "form-error", role: "alert" });
  const form = h(
    "form",
    { class: "location-form", novalidate: true },
    h("label", {}, "Latitude", lat),
    h("label", {}, "Longitude", lon),
    h("button", { type: "submit", class: "button" }, "Set location"),
    h("button", { type: "button", class: "button quiet", "data-locate": "" }, "Use my location"),
    error,
  );
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const la = Number(lat.value);
    const lo = Number(lon.value);
    if (!validLatLon(la, lo)) {
      error.textContent = "Latitude must be between −90 and 90, longitude between −180 and 180.";
      return;
    }
    error.textContent = "";
    details.open = false;
    onChange({ name: `${fmtLat(la)}, ${fmtLon(lo)}`, latitude: la, longitude: lo, height: 0 });
  });
  form.querySelector("[data-locate]")!.addEventListener("click", async () => {
    error.textContent = "Finding your location…";
    try {
      const o = await locateMe();
      error.textContent = "";
      details.open = false;
      onChange(o);
    } catch (err) {
      error.textContent = (err as Error).message;
    }
  });
  const details = h("details", { class: "location" }, h("summary", {}, "Change location"), form);
  return details;
}
