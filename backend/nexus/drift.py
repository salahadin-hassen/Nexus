"""How fast each satellite's predictions go wrong as its elements age.

SGP4 elements are fitted to tracking data and then extrapolated; the error
grows with time from the epoch, mostly along the track, at a rate that
depends on the orbit (drag, manoeuvres) and the quality of the fit.

Each time CelesTrak publishes a newer element set, the previous set,
propagated to the new epoch, can be compared with the new one: the distance
between them is the error the old set had reached at that age. This is the
usual element-set consistency check. A few such samples per satellite give
an error growth rate in km per day, served with the catalog.

The new set has errors of its own (~1 km at epoch for SGP4), so a single
sample is rough; the median of several is what's served.
"""

from __future__ import annotations

import json
import logging
import math
import statistics
from datetime import datetime
from pathlib import Path
from typing import Any

from sgp4 import omm
from sgp4.api import Satrec

log = logging.getLogger("nexus.drift")

MAX_SAMPLES = 8
MIN_SAMPLES = 2
# Shorter gaps measure the fit noise of the two sets, not growth with age.
MIN_AGE_DAYS = 0.25
MAX_AGE_DAYS = 14.0


def _satrec(rec: dict[str, Any]) -> Satrec:
    sat = Satrec()
    omm.initialize(sat, {k: str(v) for k, v in rec.items()})
    return sat


def _epoch(rec: dict[str, Any]) -> datetime:
    return datetime.fromisoformat(str(rec["EPOCH"]))


def consistency(old: dict[str, Any], new: dict[str, Any]) -> tuple[float, float] | None:
    """(age of `old` in days at `new`'s epoch, km between them there), or None."""
    age = (_epoch(new) - _epoch(old)).total_seconds() / 86400
    if not MIN_AGE_DAYS <= age <= MAX_AGE_DAYS:
        return None
    try:
        a, b = _satrec(old), _satrec(new)
    except (ValueError, KeyError):
        return None
    e1, r1, _ = a.sgp4(b.jdsatepoch, b.jdsatepochF)
    e2, r2, _ = b.sgp4(b.jdsatepoch, b.jdsatepochF)
    if e1 or e2:
        return None
    return age, math.dist(r1, r2)


class DriftHistory:
    def __init__(self, data_dir: Path):
        self.path = data_dir / "drift.json"
        # NORAD → {"last": OMM record, "samples": [[age_days, km], ...]}
        self.entries: dict[int, dict[str, Any]] = {}

    def load(self) -> None:
        if not self.path.exists():
            return
        try:
            raw = json.loads(self.path.read_text())
            self.entries = {int(k): v for k, v in raw.items()}
        except (OSError, ValueError, TypeError) as exc:
            log.warning("ignoring unreadable %s: %s", self.path, exc)

    def save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps({str(k): v for k, v in self.entries.items()}))
        tmp.replace(self.path)

    def observe(self, records: list[dict[str, Any]]) -> int:
        """Record a newly fetched batch; returns how many new samples it gave."""
        added = 0
        for rec in records:
            entry = self.entries.get(rec["NORAD_CAT_ID"])
            if entry is None:
                self.entries[rec["NORAD_CAT_ID"]] = {"last": rec, "samples": []}
                continue
            last = entry["last"]
            if _epoch(rec) <= _epoch(last):
                continue
            sample = consistency(last, rec)
            if sample:
                entry["samples"] = (entry["samples"] + [list(sample)])[-MAX_SAMPLES:]
                added += 1
            entry["last"] = rec
        return added

    def rate_km_per_day(self, norad: int) -> float | None:
        entry = self.entries.get(norad)
        if not entry or len(entry["samples"]) < MIN_SAMPLES:
            return None
        return statistics.median(km / age for age, km in entry["samples"])
