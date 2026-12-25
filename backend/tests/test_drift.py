import asyncio
import math
from datetime import datetime, timedelta

import httpx

from nexus.catalog import Catalog
from nexus.config import Settings
from nexus.drift import DriftHistory, consistency

from .test_catalog import ISS


def later(rec, days, along_track_deg=0.0):
    """The same orbit `days` later: epoch moved, mean anomaly advanced by the mean motion."""
    epoch = datetime.fromisoformat(rec["EPOCH"]) + timedelta(days=days)
    m = (rec["MEAN_ANOMALY"] + rec["MEAN_MOTION"] * 360 * days + along_track_deg) % 360
    return {**rec, "EPOCH": epoch.isoformat(), "MEAN_ANOMALY": m}


def test_consistency_measures_the_gap_at_the_new_epoch():
    # Shift the new set 0.01° along track: ~1.2 km at the ISS's 6,800 km orbit radius.
    exact = consistency(ISS, later(ISS, 1.0))
    shifted = consistency(ISS, later(ISS, 1.0, along_track_deg=0.01))
    assert exact[0] == 1.0
    assert math.isfinite(exact[1])
    assert abs((shifted[1] - exact[1])) < 1.3
    assert shifted[1] != exact[1]


def test_consistency_skips_gaps_too_short_or_too_long():
    assert consistency(ISS, later(ISS, 0.1)) is None
    assert consistency(ISS, later(ISS, 30)) is None


def test_history_needs_two_samples_and_takes_the_median(tmp_path):
    h = DriftHistory(tmp_path)
    h.observe([ISS])
    h.observe([later(ISS, 1)])
    assert h.rate_km_per_day(25544) is None  # one sample is too noisy
    h.observe([later(ISS, 2, along_track_deg=0.02)])
    h.observe([later(ISS, 3)])
    samples = h.entries[25544]["samples"]
    assert len(samples) == 3
    assert h.rate_km_per_day(25544) == sorted(km / age for age, km in samples)[1]

    # An older or repeated set (another group listing the same satellite) adds nothing.
    assert h.observe([later(ISS, 3)]) == 0

    h.save()
    again = DriftHistory(tmp_path)
    again.load()
    assert again.rate_km_per_day(25544) == h.rate_km_per_day(25544)


def test_catalog_serves_the_measured_rate(tmp_path):
    settings = Settings(data_dir=tmp_path, static_dir=tmp_path / "none", fetch_on_startup=False)
    feeds = [ISS, later(ISS, 1, 0.01), later(ISS, 2, 0.03)]

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=[feeds[0]])

    catalog = Catalog(settings, httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    for rec in list(feeds):
        feeds[0] = rec
        asyncio.run(catalog.refresh(force=True))
    sat = next(s for s in __import__("json").loads(catalog.snapshot.body)["satellites"] if s["NORAD_CAT_ID"] == 25544)
    assert sat["ERROR_KM_PER_DAY"] > 0
