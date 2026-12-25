"""Orbital element catalog: fetch from CelesTrak, cache on disk, merge, serve.

Elements are kept in CCSDS OMM form (CelesTrak's JSON). Unlike the two-line
element format, OMM has no five-digit limit on catalog numbers, which
CelesTrak's newer objects already exceed.
"""

from __future__ import annotations

import asyncio
import gzip
import hashlib
import json
import logging
import math
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import httpx

from .config import BRIGHT_GROUP, CATEGORIES, MIN_REFRESH_HOURS, Settings
from .drift import DriftHistory

log = logging.getLogger("nexus.catalog")

# The OMM fields SGP4 needs, plus the identifiers shown in the UI.
OMM_FIELDS = (
    "OBJECT_NAME",
    "OBJECT_ID",
    "EPOCH",
    "MEAN_MOTION",
    "ECCENTRICITY",
    "INCLINATION",
    "RA_OF_ASC_NODE",
    "ARG_OF_PERICENTER",
    "MEAN_ANOMALY",
    "EPHEMERIS_TYPE",
    "CLASSIFICATION_TYPE",
    "NORAD_CAT_ID",
    "ELEMENT_SET_NO",
    "REV_AT_EPOCH",
    "BSTAR",
    "MEAN_MOTION_DOT",
    "MEAN_MOTION_DDOT",
)
_NUMERIC = tuple(f for f in OMM_FIELDS if f not in {"OBJECT_NAME", "OBJECT_ID", "EPOCH", "CLASSIFICATION_TYPE"})


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def clean_record(raw: Any) -> dict[str, Any] | None:
    """Validate one OMM record and keep only the fields we serve."""
    if not isinstance(raw, dict):
        return None
    try:
        rec = {f: raw[f] for f in OMM_FIELDS}
        for f in _NUMERIC:
            value = float(rec[f])
            if not math.isfinite(value):
                return None
            rec[f] = value
        rec["NORAD_CAT_ID"] = int(rec["NORAD_CAT_ID"])
        rec["ELEMENT_SET_NO"] = int(rec["ELEMENT_SET_NO"])
        rec["REV_AT_EPOCH"] = int(rec["REV_AT_EPOCH"])
        rec["EPHEMERIS_TYPE"] = int(rec["EPHEMERIS_TYPE"])
        datetime.fromisoformat(str(rec["EPOCH"]))
        rec["OBJECT_NAME"] = str(rec["OBJECT_NAME"]).strip()
    except (KeyError, TypeError, ValueError):
        return None
    if rec["MEAN_MOTION"] <= 0 or not 0 <= rec["ECCENTRICITY"] < 1:
        return None
    # Only plain SGP4 element sets (type 0) can be propagated by SGP4.
    if rec["EPHEMERIS_TYPE"] != 0 or rec["CLASSIFICATION_TYPE"] not in ("U", "C"):
        return None
    return rec


@dataclass
class GroupData:
    group: str
    fetched_at: datetime
    records: list[dict[str, Any]]


@dataclass
class Snapshot:
    body: bytes
    gzipped: bytes
    etag: str
    count: int
    counts: dict[str, int]
    built_at: datetime
    norads: frozenset[int] = frozenset()


class Catalog:
    def __init__(self, settings: Settings, client: httpx.AsyncClient | None = None):
        self.settings = settings
        self._client = client
        self.groups: dict[str, GroupData] = {}
        self.errors: dict[str, str] = {}
        self.retry_at: dict[str, datetime] = {}
        self.snapshot: Snapshot | None = None
        self.drift = DriftHistory(settings.data_dir)
        self._lock = asyncio.Lock()

    # ── disk cache ────────────────────────────────────────────────────────
    def _path(self, group: str) -> Path:
        return self.settings.data_dir / f"{group}.json"

    def load_cache(self) -> None:
        self.drift.load()
        for category in CATEGORIES:
            for group in category.groups:
                path = self._path(group)
                if not path.exists():
                    continue
                try:
                    doc = json.loads(path.read_text())
                    records = [r for r in map(clean_record, doc["records"]) if r]
                    fetched = datetime.fromisoformat(doc["fetched_at"])
                    self.groups[group] = GroupData(group, fetched, records)
                except (OSError, ValueError, KeyError) as exc:
                    log.warning("ignoring unreadable cache %s: %s", path, exc)
        self.rebuild()

    def _save(self, data: GroupData) -> None:
        self.settings.data_dir.mkdir(parents=True, exist_ok=True)
        path = self._path(data.group)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps({"fetched_at": data.fetched_at.isoformat(), "records": data.records}))
        tmp.replace(path)

    # ── fetching ──────────────────────────────────────────────────────────
    def is_due(self, group: str, now: datetime | None = None) -> bool:
        now = now or utcnow()
        if group in self.retry_at and now < self.retry_at[group]:
            return False
        data = self.groups.get(group)
        if data is None:
            return True
        return now - data.fetched_at >= timedelta(hours=self.settings.refresh_hours)

    def _fail(self, group: str, message: str, wait: timedelta) -> None:
        self.errors[group] = message
        self.retry_at[group] = utcnow() + wait
        log.warning("%s: %s", group, message)

    async def _fetch_group(self, client: httpx.AsyncClient, group: str) -> bool:
        try:
            resp = await client.get(self.settings.celestrak_url, params={"GROUP": group, "FORMAT": "json"})
        except httpx.HTTPError as exc:
            self._fail(group, f"network error: {exc.__class__.__name__}", timedelta(minutes=15))
            return False
        if resp.status_code != 200:
            # 403 with a plain-text note means "unchanged since your last
            # download": the cached copy is still the newest there is.
            # Asking again before then only risks the server blocking us.
            note = resp.text.strip().splitlines()[0] if resp.text.strip() else ""
            wait = timedelta(hours=MIN_REFRESH_HOURS) if resp.status_code == 403 else timedelta(minutes=15)
            self._fail(group, f"HTTP {resp.status_code} {note}".strip(), wait)
            return False
        try:
            raw = resp.json()
        except ValueError:
            self._fail(group, "response was not JSON", timedelta(minutes=15))
            return False
        records = [r for r in map(clean_record, raw if isinstance(raw, list) else []) if r]
        if not records:
            self._fail(group, "response held no usable elements", timedelta(minutes=15))
            return False
        data = GroupData(group, utcnow(), records)
        self.groups[group] = data
        try:
            self.drift.observe(records)
            self.drift.save()
        except Exception:  # the catalog matters more than the error estimate
            log.exception("%s: drift history not updated", group)
        self.errors.pop(group, None)
        self.retry_at.pop(group, None)
        self._save(data)
        log.info("%s: %d element sets", group, len(records))
        return True

    async def refresh(self, force: bool = False) -> None:
        """Fetch every group that is due, one at a time, then rebuild."""
        async with self._lock:
            due = [g for c in CATEGORIES for g in c.groups if force or self.is_due(g)]
            if not due:
                return
            client = self._client or httpx.AsyncClient(
                timeout=60.0,
                follow_redirects=True,
                headers={"User-Agent": self.settings.user_agent},
            )
            try:
                for group in due:
                    if await self._fetch_group(client, group):
                        # Publish as we go, so a first boot serves partial data.
                        self.rebuild()
            finally:
                if self._client is None:
                    await client.aclose()

    # ── merged snapshot ───────────────────────────────────────────────────
    def rebuild(self) -> None:
        merged: dict[int, dict[str, Any]] = {}
        for category in CATEGORIES:
            for group in category.groups:
                data = self.groups.get(group)
                if not data:
                    continue
                for rec in data.records:
                    if rec["NORAD_CAT_ID"] not in merged:
                        merged[rec["NORAD_CAT_ID"]] = {**rec, "CATEGORY": category.key}
        if not merged:
            self.snapshot = None
            return
        bright_group = self.groups.get(BRIGHT_GROUP)
        bright_ids = {r["NORAD_CAT_ID"] for r in bright_group.records} if bright_group else set()
        for norad, rec in merged.items():
            rec["BRIGHT"] = norad in bright_ids
            rate = self.drift.rate_km_per_day(norad)
            if rate is not None:
                # Measured from this satellite's own successive element sets (see drift.py).
                rec["ERROR_KM_PER_DAY"] = round(rate, 3)
        counts: dict[str, int] = {}
        for rec in merged.values():
            counts[rec["CATEGORY"]] = counts.get(rec["CATEGORY"], 0) + 1
        # Derived from the data, not the clock, so the ETag only changes when
        # the elements do.
        built = max(d.fetched_at for d in self.groups.values())
        payload = {
            "generated_at": built.isoformat(),
            "source": "CelesTrak GP data (celestrak.org)",
            "categories": [
                {"key": c.key, "label": c.label, "count": counts.get(c.key, 0)} for c in CATEGORIES
            ],
            "groups": self.group_status(),
            "satellites": sorted(merged.values(), key=lambda r: r["NORAD_CAT_ID"]),
        }
        body = json.dumps(payload, separators=(",", ":")).encode()
        self.snapshot = Snapshot(
            body=body,
            gzipped=gzip.compress(body, compresslevel=6, mtime=0),
            etag='"' + hashlib.sha256(body).hexdigest()[:32] + '"',
            count=len(merged),
            counts=counts,
            built_at=built,
            norads=frozenset(merged),
        )

    def group_status(self) -> list[dict[str, Any]]:
        out = []
        for category in CATEGORIES:
            for group in category.groups:
                data = self.groups.get(group)
                out.append(
                    {
                        "group": group,
                        "category": category.key,
                        "fetched_at": data.fetched_at.isoformat() if data else None,
                        "count": len(data.records) if data else 0,
                        "error": self.errors.get(group),
                    }
                )
        return out
