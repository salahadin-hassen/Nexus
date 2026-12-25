import type { EopRow } from "./orbit/eop";
import type { Catalog, SatInfo } from "./types";

const API_BASE = (import.meta.env.VITE_API_BASE ?? "").replace(/\/$/, "");

export class CatalogError extends Error {
  constructor(
    message: string,
    readonly retryAfterS: number | null = null,
  ) {
    super(message);
  }
}

export async function fetchCatalog(signal?: AbortSignal): Promise<Catalog> {
  let resp: Response;
  try {
    resp = await fetch(`${API_BASE}/api/catalog`, { signal });
  } catch {
    throw new CatalogError("The Nexus server didn't respond. Check your connection, then try again.");
  }
  if (resp.status === 503) {
    const retry = Number(resp.headers.get("Retry-After")) || 10;
    throw new CatalogError("The server is still downloading orbital elements from CelesTrak.", retry);
  }
  if (!resp.ok) throw new CatalogError(`The server answered ${resp.status} when asked for the catalog.`);
  const catalog = (await resp.json()) as Catalog;
  if (!Array.isArray(catalog.satellites)) throw new CatalogError("The server sent a catalog in an unexpected shape.");
  return catalog;
}

export interface EopResponse {
  source: string;
  fetched_at: string;
  rows: EopRow[];
}

/** Earth orientation (UT1, polar motion). Optional: null if the server can't supply it. */
export async function fetchEarthOrientation(): Promise<EopResponse | null> {
  try {
    const resp = await fetch(`${API_BASE}/api/eop`, { signal: AbortSignal.timeout(8000) });
    if (!resp.ok) return null;
    const body = (await resp.json()) as EopResponse;
    return Array.isArray(body.rows) && body.rows.length > 1 ? body : null;
  } catch {
    return null;
  }
}

const infoCache = new Map<number, Promise<SatInfo | null>>();

/** Facts, description and picture for one satellite; null if there are none. Cached per page. */
export function fetchSatInfo(norad: number): Promise<SatInfo | null> {
  let pending = infoCache.get(norad);
  if (!pending) {
    pending = (async () => {
      try {
        // The first lookup of a satellite queries several sources and can take a few seconds.
        const resp = await fetch(`${API_BASE}/api/satinfo/${norad}`, { signal: AbortSignal.timeout(30_000) });
        return resp.status === 200 ? ((await resp.json()) as SatInfo) : null;
      } catch {
        return null;
      }
    })();
    infoCache.set(norad, pending);
    // A failure shouldn't stick for the whole visit.
    void pending.then((info) => info === null && infoCache.delete(norad));
  }
  return pending;
}
