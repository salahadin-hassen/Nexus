import asyncio
import gzip
import json
from datetime import timedelta

import httpx
import pytest

from nexus.app import create_app
from nexus.catalog import Catalog, clean_record, utcnow
from nexus.config import Settings

ISS = {
    "OBJECT_NAME": "ISS (ZARYA)",
    "OBJECT_ID": "1998-067A",
    "EPOCH": "2026-12-16T05:23:27.484224",
    "MEAN_MOTION": 15.49891222,
    "ECCENTRICITY": 0.0007036,
    "INCLINATION": 51.6313,
    "RA_OF_ASC_NODE": 119.1403,
    "ARG_OF_PERICENTER": 134.057,
    "MEAN_ANOMALY": 226.0999,
    "EPHEMERIS_TYPE": 0,
    "CLASSIFICATION_TYPE": "U",
    "NORAD_CAT_ID": 25544,
    "ELEMENT_SET_NO": 999,
    "REV_AT_EPOCH": 59997,
    "BSTAR": 9.6173365e-05,
    "MEAN_MOTION_DOT": 5.017e-05,
    "MEAN_MOTION_DDOT": 0,
}


def sat(norad, name="SAT", **extra):
    return {**ISS, "NORAD_CAT_ID": norad, "OBJECT_NAME": name, **extra}


def fake_celestrak(groups: dict[str, object], calls: list[str] | None = None):
    def handler(request: httpx.Request) -> httpx.Response:
        group = request.url.params["GROUP"]
        if calls is not None:
            calls.append(group)
        body = groups.get(group)
        if body is None:
            return httpx.Response(403, text="GP data has not updated since your last successful download")
        return httpx.Response(200, json=body)

    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


@pytest.fixture
def settings(tmp_path):
    return Settings(data_dir=tmp_path / "data", static_dir=tmp_path / "none", fetch_on_startup=False)


def test_clean_record_accepts_six_digit_catalog_numbers():
    rec = clean_record(sat(101527, "NEW OBJECT"))
    assert rec["NORAD_CAT_ID"] == 101527


@pytest.mark.parametrize(
    "bad",
    [
        {k: v for k, v in ISS.items() if k != "MEAN_MOTION"},
        {**ISS, "ECCENTRICITY": 1.2},
        {**ISS, "MEAN_MOTION": "nan"},
        {**ISS, "EPOCH": "yesterday"},
        {**ISS, "EPHEMERIS_TYPE": 4},
        "not a dict",
    ],
)
def test_clean_record_rejects_bad_input(bad):
    assert clean_record(bad) is None


def test_merge_files_each_satellite_under_its_highest_priority_category(settings):
    client = fake_celestrak(
        {
            "stations": [ISS],
            "weather": [sat(41866, "GOES 16")],
            "geo": [sat(41866, "GOES 16"), sat(40000, "COMSAT")],
            "starlink": [sat(44713, "STARLINK-1007")],
        }
    )
    catalog = Catalog(settings, client)
    asyncio.run(catalog.refresh())
    doc = json.loads(catalog.snapshot.body)
    by_id = {s["NORAD_CAT_ID"]: s["CATEGORY"] for s in doc["satellites"]}
    assert by_id == {25544: "stations", 41866: "weather", 40000: "geo", 44713: "starlink"}
    counts = {c["key"]: c["count"] for c in doc["categories"]}
    assert counts["weather"] == 1 and counts["geo"] == 1
    assert gzip.decompress(catalog.snapshot.gzipped) == catalog.snapshot.body


def test_refusal_keeps_cached_copy_and_cache_survives_restart(settings):
    first = Catalog(settings, fake_celestrak({"stations": [ISS]}))
    asyncio.run(first.refresh())
    assert first.snapshot.count == 1

    # A new process loads the disk cache; CelesTrak now refuses.
    second = Catalog(settings, fake_celestrak({}))
    second.load_cache()
    assert second.snapshot.count == 1
    asyncio.run(second.refresh(force=True))
    assert second.snapshot.count == 1
    status = {g["group"]: g for g in second.group_status()}
    assert status["stations"]["error"].startswith("HTTP 403")


def test_refresh_skips_groups_fetched_recently(settings):
    calls: list[str] = []
    catalog = Catalog(settings, fake_celestrak({"stations": [ISS]}, calls))
    asyncio.run(catalog.refresh())
    assert "stations" in calls
    calls.clear()
    # stations is fresh, and every refused group waits out CelesTrak's window.
    asyncio.run(catalog.refresh())
    assert calls == []

    catalog.groups["stations"].fetched_at = utcnow() - timedelta(hours=7)
    assert catalog.is_due("stations")
    catalog.retry_at["geo"] = utcnow() - timedelta(seconds=1)
    assert catalog.is_due("geo")


def test_refresh_interval_cannot_go_below_celestrak_limit(monkeypatch):
    monkeypatch.setenv("NEXUS_REFRESH_HOURS", "0.1")
    assert Settings.from_env().refresh_hours == 2.0


def run_api(settings, catalog, *requests):
    app = create_app(settings, catalog)

    async def go():
        async with app.router.lifespan_context(app):
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                return [await client.request(method, url, headers=headers) for method, url, headers in requests]

    return asyncio.run(go())


def test_catalog_endpoint_503_until_loaded(settings):
    (resp,) = run_api(settings, Catalog(settings), ("GET", "/api/catalog", {}))
    assert resp.status_code == 503
    assert resp.headers["retry-after"] == "10"


def test_catalog_endpoint_serves_gzip_and_honours_etag(settings):
    seeded = Catalog(settings, fake_celestrak({"stations": [ISS]}))
    asyncio.run(seeded.refresh())

    resp, health = run_api(
        settings,
        Catalog(settings),
        ("GET", "/api/catalog", {"accept-encoding": "gzip"}),
        ("GET", "/api/health", {}),
    )
    assert resp.status_code == 200
    assert resp.headers["content-encoding"] == "gzip"
    assert resp.json()["satellites"][0]["OBJECT_NAME"] == "ISS (ZARYA)"
    assert "default-src 'self'" in resp.headers["content-security-policy"]
    assert health.json()["status"] == "ok"

    # The tag depends only on the data, so it survives a restart.
    (again,) = run_api(settings, Catalog(settings), ("GET", "/api/catalog", {"if-none-match": resp.headers["etag"]}))
    assert again.status_code == 304


def test_bright_flag_marks_visual_members_in_any_category(settings):
    client = fake_celestrak(
        {
            "stations": [ISS],
            "weather": [sat(28654, "NOAA 18")],
            "visual": [ISS, sat(28654, "NOAA 18"), sat(16182, "SL-16 R/B")],
            "starlink": [sat(44713, "STARLINK-1007")],
            "geo": [sat(40000, "COMSAT")],
        }
    )
    catalog = Catalog(settings, client)
    asyncio.run(catalog.refresh())
    doc = json.loads(catalog.snapshot.body)
    by_id = {s["NORAD_CAT_ID"]: (s["CATEGORY"], s["BRIGHT"]) for s in doc["satellites"]}
    assert by_id == {
        25544: ("stations", True),
        28654: ("weather", True),  # keeps its category, gains the flag
        16182: ("bright", True),  # only in the visual list
        40000: ("geo", False),
        44713: ("starlink", False),
    }
