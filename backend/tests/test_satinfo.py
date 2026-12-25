import asyncio
import json
from datetime import timedelta

import httpx
import pytest

import nexus.satinfo as satinfo_mod
from nexus.app import create_app
from nexus.catalog import Catalog, utcnow
from nexus.config import Settings
from nexus.satinfo import SatInfo, parse_entity, parse_satcat, pick_entity

from .test_catalog import ISS, fake_celestrak

JPEG = b"\xff\xd8\xff\xe0" + b"0" * 100

SATCAT = [
    {
        "OBJECT_NAME": "ISS (ZARYA)",
        "NORAD_CAT_ID": 25544,
        "OBJECT_TYPE": "PAY",
        "OPS_STATUS_CODE": "+",
        "OWNER": "ISS",
        "LAUNCH_DATE": "1998-11-20",
        "LAUNCH_SITE": "TYMSC",
        "DECAY_DATE": "",
        "RCS": 399.0524,
    }
]


def claim(value, rank="normal"):
    return {"rank": rank, "mainsnak": {"datavalue": {"value": value}}}


def entity(qid, links, **claims):
    return {
        "id": qid,
        "labels": {"en": {"value": f"label {qid}"}},
        "descriptions": {"en": {"value": f"about {qid}"}},
        "sitelinks": {f"wiki{i}": {} for i in range(links)} | ({"enwiki": {"title": "International Space Station"}} if links else {}),
        "claims": {k: [claim(v) for v in vs] for k, vs in claims.items()},
    }


STATION = entity(
    "Q25271",
    137,
    P377=["25544"],
    P18=["Station.jpg"],
    P2067=[{"amount": "+419725", "unit": "http://www.wikidata.org/entity/Q11570"}],
    P619=[{"time": "+1998-11-20T00:00:00Z", "precision": 11}],
    P137=[{"id": "Q23548"}],
)
MODULE = entity("Q331785", 20, P377=["25544"], P18=["Zarya.jpg"])


def sources(calls=None, busy_first=0):
    """Fake CelesTrak SATCAT, Wikidata, Wikipedia and Commons."""
    state = {"busy": busy_first}

    def handler(request: httpx.Request) -> httpx.Response:
        url = request.url
        if calls is not None:
            calls.append(f"{url.host}{url.path}")
        if url.host == "celestrak.org":
            return httpx.Response(200, json=SATCAT)
        if url.host == "www.wikidata.org":
            if state["busy"] > 0:
                state["busy"] -= 1
                return httpx.Response(200, json={"error": {"code": "cirrussearch-too-busy-error"}})
            p = url.params
            if p.get("list") == "search":
                return httpx.Response(200, json={"query": {"search": [{"title": "Q331785"}, {"title": "Q25271"}]}})
            if p.get("props") == "labels":
                return httpx.Response(200, json={"entities": {"Q23548": {"labels": {"en": {"value": "NASA"}}}}})
            return httpx.Response(200, json={"entities": {"Q25271": STATION, "Q331785": MODULE}})
        if url.host == "en.wikipedia.org":
            return httpx.Response(
                200,
                json={
                    "extract": "The ISS is a space station.",
                    "content_urls": {"desktop": {"page": "https://en.wikipedia.org/wiki/International_Space_Station"}},
                },
            )
        if url.host == "commons.wikimedia.org":
            return httpx.Response(
                200,
                json={
                    "query": {
                        "pages": {
                            "1": {
                                "imageinfo": [
                                    {
                                        "thumburl": "https://upload.wikimedia.org/station-640.jpg",
                                        "thumbwidth": 640,
                                        "thumbheight": 369,
                                        "descriptionurl": "https://commons.wikimedia.org/wiki/File:Station.jpg",
                                        "extmetadata": {
                                            "Artist": {"value": '<a href="x">NASA</a>'},
                                            "LicenseShortName": {"value": "Public domain"},
                                        },
                                    }
                                ]
                            }
                        }
                    }
                },
            )
        if url.host == "upload.wikimedia.org":
            return httpx.Response(200, content=JPEG, headers={"content-type": "image/jpeg"})
        return httpx.Response(404)

    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


@pytest.fixture
def settings(tmp_path):
    # fetch_on_startup=True: SatInfo only looks things up online when the server may.
    return Settings(data_dir=tmp_path / "data", static_dir=tmp_path / "none", fetch_on_startup=True)


@pytest.fixture(autouse=True)
def no_waiting(monkeypatch):
    monkeypatch.setattr(satinfo_mod, "RETRY_WAITS_S", (0.0, 0.0))


def test_satcat_codes_are_spelled_out():
    c = parse_satcat(SATCAT)
    assert c["owner"] == "International Space Station"
    assert c["launch_site"].startswith("Tyuratam Missile and Space Center")
    assert (c["object_type"], c["status"], c["decay_date"]) == ("Payload", "Operational", None)


def test_the_best_linked_item_wins_and_units_are_converted():
    chosen = pick_entity({"Q25271": STATION, "Q331785": MODULE}, 25544)
    assert chosen["id"] == "Q25271"
    facts = parse_entity(chosen, {"Q23548": "NASA"})
    assert facts["mass_kg"] == 419725.0
    assert facts["launched"] == "1998-11-20"
    assert facts["operators"] == ["NASA"]
    assert facts["article_url"] == "https://en.wikipedia.org/wiki/International_Space_Station"

    tonnes = entity("Q1", 1, P377=["25544"], P2067=[{"amount": "+12", "unit": "http://www.wikidata.org/entity/Q191118"}])
    assert parse_entity(tonnes, {})["mass_kg"] == 12000.0
    year_only = entity("Q1", 1, P377=["25544"], P619=[{"time": "+1998-00-00T00:00:00Z", "precision": 9}])
    assert parse_entity(year_only, {})["launched"] is None


def test_an_item_for_another_number_is_not_picked():
    assert pick_entity({"Q1": entity("Q1", 5, P377=["2554"])}, 25544) is None
    assert pick_entity({"Q1": entity("Q1", 5, P377=["00900"])}, 900)["id"] == "Q1"


def test_full_lookup_caches_text_and_picture(settings):
    calls = []
    info = SatInfo(settings, sources(calls))
    result = asyncio.run(info.get(25544))
    assert result["partial"] is False
    assert result["about"]["name"] == "label Q25271"
    assert result["about"]["summary"] == "The ISS is a space station."
    assert result["image"]["author"] == "NASA"
    assert result["image"]["url"] == "/api/satinfo/25544/image"
    path, media = info.image_file(25544)
    assert path.read_bytes() == JPEG and media == "image/jpeg"

    # Cached: a second ask makes no requests.
    n = len(calls)
    asyncio.run(info.get(25544))
    assert len(calls) == n


def test_busy_answers_are_retried(settings):
    result = asyncio.run(SatInfo(settings, sources(busy_first=2)).get(25544))
    assert result["partial"] is False


def test_a_source_that_stays_busy_gives_a_partial_answer_retried_sooner(settings):
    info = SatInfo(settings, sources(busy_first=99))
    result = asyncio.run(info.get(25544))
    assert result["partial"] is True
    assert result["catalog"]["owner"] == "International Space Station"
    assert result["about"] is None


def test_a_complete_answer_is_kept_over_a_later_partial_one(settings):
    info = SatInfo(settings, sources())
    asyncio.run(info.get(25544))
    stale = info.cached(25544)
    stale["fetched_at"] = (utcnow() - timedelta(days=40)).isoformat()
    info._save(25544, stale)
    again = SatInfo(settings, sources(busy_first=99))
    assert asyncio.run(again.get(25544))["about"]["summary"] == "The ISS is a space station."


def test_offline_mode_serves_only_the_cache(settings, tmp_path):
    offline = Settings(data_dir=settings.data_dir, static_dir=tmp_path / "none", fetch_on_startup=False)
    calls = []
    assert asyncio.run(SatInfo(offline, sources(calls)).get(25544)) is None
    assert calls == []


def test_pictures_only_come_from_wikimedia():
    assert satinfo_mod._allowed_image_url("https://upload.wikimedia.org/a.jpg")
    assert not satinfo_mod._allowed_image_url("http://upload.wikimedia.org/a.jpg")
    assert not satinfo_mod._allowed_image_url("https://evil.example/wikimedia.org/a.jpg")


def test_endpoints_serve_known_satellites_only(settings):
    seeded = Catalog(settings, fake_celestrak({"stations": [ISS]}))
    asyncio.run(seeded.refresh())
    asyncio.run(SatInfo(settings, sources()).get(25544))

    offline = Settings(data_dir=settings.data_dir, static_dir=settings.static_dir, fetch_on_startup=False)
    app = create_app(offline, Catalog(offline))

    async def go():
        async with app.router.lifespan_context(app):
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                return [await client.get(u) for u in ("/api/satinfo/25544", "/api/satinfo/25544/image", "/api/satinfo/99999", "/api/satinfo/99999/image")]

    (settings.data_dir / "info" / "25544.json").rename(settings.data_dir / "info" / "kept.json")
    nothing = asyncio.run(go())[0]
    assert nothing.status_code == 204
    (settings.data_dir / "info" / "kept.json").rename(settings.data_dir / "info" / "25544.json")
    info, image, unknown, unknown_image = asyncio.run(go())
    assert info.status_code == 200 and json.loads(info.content)["about"]["name"] == "label Q25271"
    assert image.status_code == 200 and image.content == JPEG and image.headers["content-type"] == "image/jpeg"
    assert unknown.status_code == 404 and unknown_image.status_code == 404
