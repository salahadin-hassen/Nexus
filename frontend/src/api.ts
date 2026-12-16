import type { Catalog } from "./types";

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
