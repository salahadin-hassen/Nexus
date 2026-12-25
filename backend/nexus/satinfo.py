"""What a satellite is: catalog facts, a description and a picture.

- CelesTrak's satellite catalog (SATCAT): type, status, owner, launch date
  and site, for every tracked object.
- Wikidata, found by the NORAD number (property P377) through its search
  API (not the query service, which is often rate-limited): name,
  description, operator, manufacturer, mass, the English Wikipedia article
  and a picture. Several items can share a number (the ISS and its first
  module); the one with the most Wikipedia editions wins.
- Wikipedia's page summary for the text (CC BY-SA), and Wikimedia Commons
  for the picture's author and licence, which the app shows with it.

The picture is downloaded once and served from here, so browsers only ever
talk to Nexus. Everything is cached on disk; lookups are limited to
satellites in the catalog, so the server can't be used to query Wikidata
for arbitrary numbers.
"""

from __future__ import annotations

import asyncio
import html
import json
import logging
import re
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx

from .catalog import utcnow
from .config import Settings

log = logging.getLogger("nexus.satinfo")

FRESH = timedelta(days=30)
# A lookup that failed part-way (a source was down) is retried sooner.
RETRY_PARTIAL = timedelta(hours=12)
MAX_IMAGE_BYTES = 4 * 1024 * 1024
IMAGE_TYPES = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp"}

SATCAT_URL = "https://celestrak.org/satcat/records.php"
WIKIDATA_API = "https://www.wikidata.org/w/api.php"
COMMONS_API = "https://commons.wikimedia.org/w/api.php"
WIKIPEDIA_SUMMARY = "https://en.wikipedia.org/api/rest_v1/page/summary/"

OBJECT_TYPES = {"PAY": "Payload", "R/B": "Rocket body", "DEB": "Debris", "UNK": "Unknown"}
# CelesTrak SATCAT operational status codes.
STATUS = {
    "+": "Operational",
    "-": "Not operational",
    "P": "Partially operational",
    "B": "Backup or standby",
    "S": "Spare",
    "X": "Extended mission",
    "D": "Decayed",
    "?": "Unknown",
}

_CODES = json.loads((Path(__file__).parent / "satcat_codes.json").read_text())

# Wikidata units for mass (P2067), in kilograms.
MASS_UNITS = {"Q11570": 1.0, "Q191118": 1000.0, "Q41803": 0.001, "Q100995": 0.45359237}


def plain_text(fragment: str | None, limit: int = 300) -> str | None:
    """Commons metadata is HTML; keep the words."""
    if not fragment:
        return None
    text = html.unescape(re.sub(r"<[^>]+>", " ", fragment))
    text = re.sub(r"\s+", " ", text).strip()
    return text[:limit] or None


def parse_satcat(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, list) or not raw or not isinstance(raw[0], dict):
        return None
    r = raw[0]
    owner = str(r.get("OWNER") or "").strip()
    site = str(r.get("LAUNCH_SITE") or "").strip()
    rcs = r.get("RCS")
    return {
        "object_type": OBJECT_TYPES.get(str(r.get("OBJECT_TYPE")), "Unknown"),
        "status": STATUS.get(str(r.get("OPS_STATUS_CODE") or "?"), "Unknown"),
        "owner": _CODES["owners"].get(owner, owner) or None,
        "owner_code": owner or None,
        "launch_date": r.get("LAUNCH_DATE") or None,
        "launch_site": _CODES["sites"].get(site, site) or None,
        "decay_date": r.get("DECAY_DATE") or None,
        "rcs_m2": float(rcs) if isinstance(rcs, (int, float)) else None,
    }


def _values(entity: dict[str, Any], prop: str) -> list[Any]:
    out = []
    for claim in entity.get("claims", {}).get(prop, []):
        if claim.get("rank") == "deprecated":
            continue
        value = claim.get("mainsnak", {}).get("datavalue", {}).get("value")
        if value is not None:
            out.append(value)
    return out


def pick_entity(entities: dict[str, Any], norad: int) -> dict[str, Any] | None:
    """The item carrying this NORAD number with the most Wikipedia editions."""
    matches = [
        e
        for e in entities.values()
        if any(str(v).lstrip("0") == str(norad) for v in _values(e, "P377"))
    ]
    return max(matches, key=lambda e: len(e.get("sitelinks", {})), default=None)


def parse_entity(entity: dict[str, Any], labels: dict[str, str]) -> dict[str, Any]:
    """Facts from one Wikidata item; `labels` names the operator and manufacturer items."""

    def text(kind: str) -> str | None:
        return entity.get(kind, {}).get("en", {}).get("value")

    def names(prop: str) -> list[str]:
        ids = [v.get("id") for v in _values(entity, prop) if isinstance(v, dict)]
        return [labels[i] for i in ids if i in labels][:3]

    mass = None
    for v in _values(entity, "P2067"):
        factor = MASS_UNITS.get(str(v.get("unit", "")).rsplit("/", 1)[-1])
        if factor:
            mass = round(float(v["amount"]) * factor, 1)
            break
    launched = None
    for v in _values(entity, "P619"):
        # Day precision (11) or better; a bare year would read as 1 January.
        if v.get("precision", 0) >= 11:
            launched = v["time"].lstrip("+")[:10]
            break
    images = _values(entity, "P18")
    enwiki = entity.get("sitelinks", {}).get("enwiki", {}).get("title")
    return {
        "wikidata_url": f"https://www.wikidata.org/wiki/{entity['id']}",
        "name": text("labels"),
        "description": text("descriptions"),
        "article_url": f"https://en.wikipedia.org/wiki/{enwiki.replace(' ', '_')}" if enwiki else None,
        "image_file": images[0] if images else None,
        "mass_kg": mass,
        "launched": launched,
        "operators": names("P137"),
        "manufacturers": names("P176"),
    }


class Busy(Exception):
    """The source asked us to back off."""


RETRY_WAITS_S = (1.0, 3.0)


async def get_with_retry(client: httpx.AsyncClient, url: str, **kwargs: Any) -> httpx.Response:
    """GET, waiting and retrying (twice) when Wikimedia says it is busy or rate-limited."""
    for wait in (*RETRY_WAITS_S, None):
        resp = await client.get(url, **kwargs)
        busy = resp.status_code in (429, 503)
        if not busy and resp.status_code == 200 and "json" in resp.headers.get("content-type", ""):
            try:
                code = str(resp.json().get("error", {}).get("code", ""))
            except (ValueError, AttributeError):
                code = ""
            busy = any(word in code for word in ("busy", "ratelimit", "maxlag"))
        if not busy:
            resp.raise_for_status()
            return resp
        if wait is None:
            raise Busy(f"{urlparse(url).hostname} busy ({resp.status_code})")
        retry_after = resp.headers.get("retry-after", "")
        await asyncio.sleep(min(float(retry_after), 5.0) if retry_after.isdigit() else wait)
    raise AssertionError("unreachable")


def _allowed_image_url(url: str) -> bool:
    u = urlparse(url)
    return u.scheme == "https" and (u.hostname or "").endswith(".wikimedia.org")


class SatInfo:
    def __init__(self, settings: Settings, client: httpx.AsyncClient | None = None):
        self.settings = settings
        self._client = client
        self.dir = settings.data_dir / "info"
        self._locks: dict[int, asyncio.Lock] = {}
        # Be gentle with Wikidata and CelesTrak: a few lookups at a time.
        self._slots = asyncio.Semaphore(2)

    def _json_path(self, norad: int) -> Path:
        return self.dir / f"{norad}.json"

    def cached(self, norad: int) -> dict[str, Any] | None:
        try:
            return json.loads(self._json_path(norad).read_text())
        except (OSError, ValueError):
            return None

    def image_file(self, norad: int) -> tuple[Path, str] | None:
        info = self.cached(norad)
        media = (info or {}).get("image", {}) or {}
        ext = IMAGE_TYPES.get(media.get("type", ""))
        path = self.dir / f"{norad}{ext}" if ext else None
        return (path, media["type"]) if path and path.exists() else None

    def _is_fresh(self, info: dict[str, Any]) -> bool:
        age = utcnow() - datetime.fromisoformat(info["fetched_at"])
        return age < (RETRY_PARTIAL if info.get("partial") else FRESH)

    async def get(self, norad: int) -> dict[str, Any] | None:
        info = self.cached(norad)
        if not self.settings.fetch_on_startup or (info and self._is_fresh(info)):
            return info
        lock = self._locks.setdefault(norad, asyncio.Lock())
        async with lock:
            info = self.cached(norad)
            if info and self._is_fresh(info):
                return info
            async with self._slots:
                fresh = await self._lookup(norad)
            # Keep an older complete answer over a newer partial one.
            if fresh.get("partial") and info and not info.get("partial"):
                return info
            self._save(norad, fresh)
            return fresh

    def _save(self, norad: int, info: dict[str, Any]) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        tmp = self._json_path(norad).with_suffix(".tmp")
        tmp.write_text(json.dumps(info))
        tmp.replace(self._json_path(norad))

    async def _lookup(self, norad: int) -> dict[str, Any]:
        client = self._client or httpx.AsyncClient(
            timeout=30.0, follow_redirects=True, headers={"User-Agent": self.settings.user_agent}
        )
        partial = False
        try:
            catalog = about = image = None
            try:
                resp = await client.get(SATCAT_URL, params={"CATNR": norad, "FORMAT": "json"})
                resp.raise_for_status()
                catalog = parse_satcat(resp.json())
            except (httpx.HTTPError, ValueError) as exc:
                partial = True
                log.warning("satcat %d: %s", norad, exc.__class__.__name__)

            try:
                wd = await self._wikidata(client, norad)
            except (httpx.HTTPError, ValueError, KeyError, Busy) as exc:
                wd = None
                partial = True
                log.warning("wikidata %d: %s", norad, exc.__class__.__name__)

            if wd:
                about = {k: v for k, v in wd.items() if k != "image_file"}
                about["summary"] = None
                if wd["article_url"]:
                    try:
                        about.update(await self._summary(client, wd["article_url"]))
                    except (httpx.HTTPError, ValueError, KeyError, Busy) as exc:
                        partial = True
                        log.warning("wikipedia %d: %s", norad, exc.__class__.__name__)
                if wd["image_file"]:
                    try:
                        image = await self._image(client, norad, wd["image_file"])
                    except (httpx.HTTPError, ValueError, KeyError, Busy) as exc:
                        partial = True
                        log.warning("commons %d: %s", norad, exc.__class__.__name__)
        finally:
            if self._client is None:
                await client.aclose()
        return {
            "norad": norad,
            "fetched_at": utcnow().isoformat(),
            "partial": partial,
            "catalog": catalog,
            "about": about,
            "image": image,
        }

    async def _wikidata(self, client: httpx.AsyncClient, norad: int) -> dict[str, Any] | None:
        async def api(**params: str) -> dict[str, Any]:
            return (await get_with_retry(client, WIKIDATA_API, params={"format": "json", **params})).json()

        found = await api(
            action="query",
            list="search",
            srsearch=f"haswbstatement:P377={norad}|P377={norad:05d}",
            srlimit="10",
            srprop="",
        )
        ids = [r["title"] for r in found["query"]["search"] if re.fullmatch(r"Q\d+", r["title"])]
        if not ids:
            return None
        got = await api(action="wbgetentities", ids="|".join(ids), props="labels|descriptions|claims|sitelinks", languages="en")
        entity = pick_entity(got.get("entities", {}), norad)
        if entity is None:
            return None
        related = [
            v["id"] for p in ("P137", "P176") for v in _values(entity, p)[:3] if isinstance(v, dict) and "id" in v
        ]
        labels: dict[str, str] = {}
        if related:
            named = await api(action="wbgetentities", ids="|".join(related), props="labels", languages="en")
            for qid, e in named.get("entities", {}).items():
                label = e.get("labels", {}).get("en", {}).get("value")
                if label:
                    labels[qid] = label
        return parse_entity(entity, labels)

    async def _summary(self, client: httpx.AsyncClient, article_url: str) -> dict[str, Any]:
        title = urlparse(article_url).path.rsplit("/", 1)[-1]
        doc = (await get_with_retry(client, WIKIPEDIA_SUMMARY + title)).json()
        return {
            "summary": doc.get("extract") or None,
            "article_url": doc["content_urls"]["desktop"]["page"],
        }

    async def _image(self, client: httpx.AsyncClient, norad: int, filename: str) -> dict[str, Any] | None:
        resp = await get_with_retry(
            client,
            COMMONS_API,
            params={
                "action": "query",
                "format": "json",
                "prop": "imageinfo",
                "iiprop": "url|extmetadata|mime|size",
                "iiurlwidth": "640",
                "iiextmetadatafilter": "Artist|LicenseShortName|LicenseUrl|AttributionRequired",
                "titles": f"File:{filename}",
            },
        )
        pages = resp.json()["query"]["pages"]
        info = next(iter(pages.values()))["imageinfo"][0]
        url = info.get("thumburl") or info["url"]
        if not _allowed_image_url(url):
            raise ValueError("unexpected image host")
        meta = info.get("extmetadata", {})
        pic = await get_with_retry(client, url)
        media = pic.headers.get("content-type", "").split(";")[0].strip()
        if media not in IMAGE_TYPES or len(pic.content) > MAX_IMAGE_BYTES:
            raise ValueError(f"unusable image {media} {len(pic.content)} bytes")
        self.dir.mkdir(parents=True, exist_ok=True)
        (self.dir / f"{norad}{IMAGE_TYPES[media]}").write_bytes(pic.content)
        return {
            "url": f"/api/satinfo/{norad}/image",
            "type": media,
            "width": info.get("thumbwidth") or info.get("width"),
            "height": info.get("thumbheight") or info.get("height"),
            "author": plain_text(meta.get("Artist", {}).get("value")),
            "license": plain_text(meta.get("LicenseShortName", {}).get("value"), 80),
            "license_url": meta.get("LicenseUrl", {}).get("value") or None,
            "source_url": info.get("descriptionurl"),
        }
