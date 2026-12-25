"""Earth orientation parameters: how the real Earth turns and wobbles.

SGP4 positions are in TEME, an inertial frame. Turning them into points over
the ground takes Earth's rotation angle, which follows UT1, not UTC: the two
drift apart by up to 0.9 s between leap seconds, about 400 m at the equator.
The pole also wanders by ~10 m (polar motion). Both are measured by the IERS
and published daily, with predictions some months ahead; CelesTrak mirrors
them as one CSV.

The API serves a window around now: enough past days for the time controls,
and every prediction. Without it the browser falls back to UT1 = UTC and no
polar motion, as before.
"""

from __future__ import annotations

import asyncio
import csv
import gzip
import hashlib
import io
import json
import logging
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx

from .catalog import utcnow
from .config import Settings

log = logging.getLogger("nexus.eop")

# The file changes once a day; CelesTrak asks not to fetch more often than every 2 hours.
REFRESH = timedelta(hours=12)
RETRY = timedelta(minutes=30)
PAST_DAYS = 60
MJD_EPOCH = date(1858, 11, 17)


def mjd_of(d: date) -> int:
    return (d - MJD_EPOCH).days


def parse_csv(text: str) -> list[list[Any]]:
    """CelesTrak EOP CSV → rows [mjd, x″, y″, UT1−UTC s, TAI−UTC s, "O" observed | "P" predicted]."""
    rows: list[list[Any]] = []
    for rec in csv.DictReader(io.StringIO(text)):
        try:
            row = [
                int(rec["MJD"]),
                float(rec["X"]),
                float(rec["Y"]),
                float(rec["UT1-UTC"]),
                int(rec["DAT"]),
                rec["DATA_TYPE"].strip(),
            ]
        except (KeyError, TypeError, ValueError):
            continue
        # Sanity bounds: |UT1−UTC| < 0.9 s by definition, the pole stays within 1″.
        if abs(row[3]) > 1 or abs(row[1]) > 1 or abs(row[2]) > 1 or row[5] not in ("O", "P"):
            continue
        rows.append(row)
    rows.sort(key=lambda r: r[0])
    return rows


def window(rows: list[list[Any]], today: date, past_days: int = PAST_DAYS) -> list[list[Any]]:
    first = mjd_of(today) - past_days
    return [r for r in rows if r[0] >= first]


@dataclass
class EopSnapshot:
    body: bytes
    gzipped: bytes
    etag: str
    fetched_at: datetime
    first_mjd: int
    last_mjd: int
    last_observed_mjd: int | None


class EarthOrientation:
    def __init__(self, settings: Settings, client: httpx.AsyncClient | None = None):
        self.settings = settings
        self._client = client
        self.rows: list[list[Any]] = []
        self.fetched_at: datetime | None = None
        self.error: str | None = None
        self.retry_at: datetime | None = None
        self.snapshot: EopSnapshot | None = None
        self._lock = asyncio.Lock()

    @property
    def _path(self) -> Path:
        return self.settings.data_dir / "eop.json"

    def load_cache(self) -> None:
        if not self._path.exists():
            return
        try:
            doc = json.loads(self._path.read_text())
            self.rows = [list(r) for r in doc["rows"]]
            self.fetched_at = datetime.fromisoformat(doc["fetched_at"])
        except (OSError, ValueError, KeyError, TypeError) as exc:
            log.warning("ignoring unreadable cache %s: %s", self._path, exc)
            return
        self.rebuild()

    def _save(self) -> None:
        assert self.fetched_at is not None
        self.settings.data_dir.mkdir(parents=True, exist_ok=True)
        tmp = self._path.with_suffix(".tmp")
        tmp.write_text(json.dumps({"fetched_at": self.fetched_at.isoformat(), "rows": self.rows}))
        tmp.replace(self._path)

    def is_due(self, now: datetime | None = None) -> bool:
        now = now or utcnow()
        if self.retry_at and now < self.retry_at:
            return False
        return self.fetched_at is None or now - self.fetched_at >= REFRESH

    def _fail(self, message: str) -> None:
        self.error = message
        self.retry_at = utcnow() + RETRY
        log.warning("eop: %s", message)

    async def refresh(self, force: bool = False) -> None:
        async with self._lock:
            if not (force or self.is_due()):
                return
            client = self._client or httpx.AsyncClient(
                timeout=120.0, follow_redirects=True, headers={"User-Agent": self.settings.user_agent}
            )
            try:
                resp = await client.get(self.settings.eop_url)
            except httpx.HTTPError as exc:
                self._fail(f"network error: {exc.__class__.__name__}")
                return
            finally:
                if self._client is None:
                    await client.aclose()
            if resp.status_code != 200:
                self._fail(f"HTTP {resp.status_code}")
                return
            rows = parse_csv(resp.text)
            # Keep only what can be served: the full file goes back to 1962.
            rows = window(rows, utcnow().date())
            if not any(r[5] == "O" for r in rows):
                self._fail("no current measurements in the file")
                return
            self.rows = rows
            self.fetched_at = utcnow()
            self.error = None
            self.retry_at = None
            self._save()
            self.rebuild()
            log.info("eop: %d days, predictions to MJD %d", len(rows), rows[-1][0])

    def rebuild(self) -> None:
        # The window was cut when the file was downloaded, so the body (and its
        # ETag) changes only with the data, not the clock.
        rows = self.rows
        if not rows or self.fetched_at is None:
            self.snapshot = None
            return
        observed = [r[0] for r in rows if r[5] == "O"]
        payload = {
            "source": "IERS Earth orientation parameters, via CelesTrak (celestrak.org)",
            "fetched_at": self.fetched_at.isoformat(),
            "columns": ["mjd", "x_arcsec", "y_arcsec", "ut1_utc_s", "tai_utc_s", "type"],
            "rows": rows,
        }
        body = json.dumps(payload, separators=(",", ":")).encode()
        self.snapshot = EopSnapshot(
            body=body,
            gzipped=gzip.compress(body, compresslevel=6, mtime=0),
            etag='"' + hashlib.sha256(body).hexdigest()[:32] + '"',
            fetched_at=self.fetched_at,
            first_mjd=rows[0][0],
            last_mjd=rows[-1][0],
            last_observed_mjd=max(observed) if observed else None,
        )

    def status(self) -> dict[str, Any]:
        snap = self.snapshot
        return {
            "fetched_at": self.fetched_at.isoformat() if self.fetched_at else None,
            "days": len(self.rows),
            "last_observed_mjd": snap.last_observed_mjd if snap else None,
            "last_mjd": snap.last_mjd if snap else None,
            "error": self.error,
        }
