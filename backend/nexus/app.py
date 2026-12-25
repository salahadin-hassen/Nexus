"""HTTP API: the merged element catalog, a health probe, and the built frontend."""

from __future__ import annotations

import asyncio
import contextlib
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request, Response
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from .catalog import Catalog, utcnow
from .config import Settings
from .eop import EarthOrientation
from .satinfo import SatInfo

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("nexus")

CHECK_INTERVAL_S = 15 * 60

SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": (
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; "
        "font-src 'self'; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; "
        "base-uri 'none'; frame-ancestors 'none'"
    ),
}


def create_app(
    settings: Settings | None = None, catalog: Catalog | None = None, eop: EarthOrientation | None = None
) -> FastAPI:
    settings = settings or Settings.from_env()
    catalog = catalog or Catalog(settings)
    eop = eop or EarthOrientation(settings)
    satinfo = SatInfo(settings)

    async def refresher() -> None:
        while True:
            try:
                await catalog.refresh()
            except Exception:  # keep serving the last good catalog
                log.exception("catalog refresh failed")
            try:
                await eop.refresh()
            except Exception:  # keep serving the last good table
                log.exception("eop refresh failed")
            await asyncio.sleep(CHECK_INTERVAL_S)

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        catalog.load_cache()
        eop.load_cache()
        task = asyncio.create_task(refresher()) if settings.fetch_on_startup else None
        yield
        if task:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task

    app = FastAPI(title="Nexus", version="3.0.0", lifespan=lifespan, docs_url="/api/docs", openapi_url="/api/openapi.json")
    app.state.catalog = catalog
    app.state.eop = eop
    app.state.satinfo = satinfo

    @app.middleware("http")
    async def security_headers(request: Request, call_next):
        response = await call_next(request)
        for key, value in SECURITY_HEADERS.items():
            response.headers.setdefault(key, value)
        if request.url.path.startswith("/assets/"):
            response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        return response

    @app.get("/api/health")
    async def health() -> JSONResponse:
        snap = catalog.snapshot
        return JSONResponse(
            {
                "status": "ok" if snap else "loading",
                "satellites": snap.count if snap else 0,
                "built_at": snap.built_at.isoformat() if snap else None,
                "server_time": utcnow().isoformat(),
                "groups": catalog.group_status(),
                "earth_orientation": eop.status(),
            },
            status_code=200,
        )

    @app.get("/api/catalog")
    async def get_catalog(request: Request) -> Response:
        snap = catalog.snapshot
        if snap is None:
            return JSONResponse(
                {"detail": "The satellite catalog is still downloading from CelesTrak."},
                status_code=503,
                headers={"Retry-After": "10"},
            )
        headers = {"ETag": snap.etag, "Cache-Control": "public, max-age=300", "Vary": "Accept-Encoding"}
        if request.headers.get("if-none-match") == snap.etag:
            return Response(status_code=304, headers=headers)
        if "gzip" in request.headers.get("accept-encoding", ""):
            return Response(snap.gzipped, media_type="application/json", headers={**headers, "Content-Encoding": "gzip"})
        return Response(snap.body, media_type="application/json", headers=headers)

    @app.get("/api/eop")
    async def get_eop(request: Request) -> Response:
        snap = eop.snapshot
        if snap is None:
            # The app works without it (UT1 = UTC, no polar motion), just less precisely.
            return JSONResponse({"detail": "Earth orientation data is not available yet."}, status_code=503)
        headers = {"ETag": snap.etag, "Cache-Control": "public, max-age=3600", "Vary": "Accept-Encoding"}
        if request.headers.get("if-none-match") == snap.etag:
            return Response(status_code=304, headers=headers)
        if "gzip" in request.headers.get("accept-encoding", ""):
            return Response(snap.gzipped, media_type="application/json", headers={**headers, "Content-Encoding": "gzip"})
        return Response(snap.body, media_type="application/json", headers=headers)

    def known(norad: int) -> bool:
        snap = catalog.snapshot
        return snap is not None and norad in snap.norads

    @app.get("/api/satinfo/{norad}")
    async def get_satinfo(norad: int) -> Response:
        # Only satellites in the catalog: the server must not become a free Wikidata relay.
        if not known(norad):
            return JSONResponse({"detail": "Not a satellite in the catalog."}, status_code=404)
        info = await satinfo.get(norad)
        if info is None:
            # A known satellite with nothing on file (offline, never looked up): not an error.
            return Response(status_code=204)
        return JSONResponse(info, headers={"Cache-Control": "public, max-age=3600"})

    @app.get("/api/satinfo/{norad}/image")
    async def get_satinfo_image(norad: int) -> Response:
        found = satinfo.image_file(norad) if known(norad) else None
        if found is None:
            return JSONResponse({"detail": "No picture of this satellite."}, status_code=404)
        path, media = found
        return FileResponse(path, media_type=media, headers={"Cache-Control": "public, max-age=604800"})

    if settings.static_dir.is_dir():
        app.mount("/", StaticFiles(directory=settings.static_dir, html=True), name="frontend")
    else:
        log.info("no built frontend at %s; serving the API only", settings.static_dir)

    return app


app = create_app()
