import type { Observer } from "./types";

const KEY = "nexus.observer";

export const DEFAULT_OBSERVER: Observer = { name: "Addis Ababa", latitude: 9.03, longitude: 38.74, height: 2.355 };

export function loadObserver(): Observer {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return DEFAULT_OBSERVER;
    const o = JSON.parse(raw) as Observer;
    if (validLatLon(o.latitude, o.longitude) && Number.isFinite(o.height)) return o;
  } catch {
    // Unreadable or blocked storage: fall back to the default.
  }
  return DEFAULT_OBSERVER;
}

export function saveObserver(o: Observer): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(o));
  } catch {
    // Private mode can refuse storage; the location still applies this visit.
  }
}

export function validLatLon(lat: number, lon: number): boolean {
  return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
}

export function locateMe(): Promise<Observer> {
  return new Promise((resolve, reject) => {
    if (!("geolocation" in navigator)) {
      reject(new Error("This browser can't share its location. Enter a latitude and longitude instead."));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) =>
        resolve({
          name: "Your location",
          latitude: Math.round(pos.coords.latitude * 1e4) / 1e4,
          longitude: Math.round(pos.coords.longitude * 1e4) / 1e4,
          height: (pos.coords.altitude ?? 0) / 1000,
        }),
      (err) =>
        reject(
          new Error(
            err.code === err.PERMISSION_DENIED
              ? "Location access is blocked for this site. Allow it in the browser, or enter coordinates."
              : "Couldn't get a location fix. Try again, or enter coordinates.",
          ),
        ),
      { enableHighAccuracy: false, timeout: 15000, maximumAge: 600000 },
    );
  });
}
