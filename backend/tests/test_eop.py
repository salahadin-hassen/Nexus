import asyncio
from datetime import timedelta

import httpx
import pytest

from nexus.app import create_app
from nexus.catalog import Catalog, utcnow
from nexus.config import Settings
from nexus.eop import PAST_DAYS, EarthOrientation, mjd_of, parse_csv

HEADER = "DATE,MJD,X,Y,UT1-UTC,LOD,DPSI,DEPS,DX,DY,DAT,DATA_TYPE\n"


def line(days_from_today: int, kind: str = "O", dut1: float = -0.105055) -> str:
    d = utcnow().date() + timedelta(days=days_from_today)
    return f"{d.isoformat()},{mjd_of(d)},0.089054,0.345289,{dut1},0.0013478,-0.116134,-0.008103,0.000278,-0.000172,37,{kind}\n"


def csv_text(past: int = 400, future: int = 180) -> str:
    return HEADER + "".join(line(k, "O" if k < 0 else "P") for k in range(-past, future))


def fake(responses: list[httpx.Response]):
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        return responses[min(len(calls), len(responses)) - 1]

    return httpx.AsyncClient(transport=httpx.MockTransport(handler)), calls


@pytest.fixture
def settings(tmp_path):
    return Settings(data_dir=tmp_path / "data", static_dir=tmp_path / "none", fetch_on_startup=False)


def test_parse_reads_celestrak_columns():
    text = HEADER + "2026-12-16,61390,0.089054,0.345289,-0.1050550,0.0013478,-0.116134,-0.008103,0.000278,-0.000172,37,O\n"
    assert parse_csv(text) == [[61390, 0.089054, 0.345289, -0.105055, 37, "O"]]


@pytest.mark.parametrize(
    "bad",
    [
        "2026-12-16,61390,0.08,0.34,-1.7,0.001,0,0,0,0,37,O",  # |UT1−UTC| over 0.9 s is impossible
        "2026-12-16,61390,0.08,0.34,abc,0.001,0,0,0,0,37,O",
        "2026-12-16,61390,0.08,0.34,-0.1,0.001,0,0,0,0,37,X",
        "2026-12-16,61390,0.08",
    ],
)
def test_parse_skips_bad_rows(bad):
    assert parse_csv(HEADER + bad + "\n") == []


def test_refresh_keeps_a_window_and_survives_restart(settings):
    client, _ = fake([httpx.Response(200, text=csv_text())])
    eop = EarthOrientation(settings, client)
    asyncio.run(eop.refresh())
    today = mjd_of(utcnow().date())
    assert eop.rows[0][0] == today - PAST_DAYS
    assert eop.rows[-1][0] == today + 179
    assert eop.snapshot.last_observed_mjd == today - 1

    again = EarthOrientation(settings)
    again.load_cache()
    assert again.rows == eop.rows
    assert again.snapshot.etag == eop.snapshot.etag


def test_failure_keeps_last_good_table_and_waits_before_retrying(settings):
    client, calls = fake([httpx.Response(200, text=csv_text()), httpx.Response(500, text="oops")])
    eop = EarthOrientation(settings, client)
    asyncio.run(eop.refresh())
    good = eop.snapshot.etag
    asyncio.run(eop.refresh(force=True))
    assert eop.snapshot.etag == good
    assert eop.error == "HTTP 500"
    asyncio.run(eop.refresh())  # not due, and backing off
    assert len(calls) == 2


def test_a_file_without_current_measurements_is_refused(settings):
    client, _ = fake([httpx.Response(200, text=HEADER + "".join(line(k, "P") for k in range(0, 30)))])
    eop = EarthOrientation(settings, client)
    asyncio.run(eop.refresh())
    assert eop.snapshot is None
    assert "no current measurements" in eop.error


def run_api(settings, eop, *requests):
    app = create_app(settings, Catalog(settings), eop)

    async def go():
        async with app.router.lifespan_context(app):
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                return [await client.request(method, url, headers=headers) for method, url, headers in requests]

    return asyncio.run(go())


def test_endpoint_503_without_data(settings):
    (resp,) = run_api(settings, EarthOrientation(settings), ("GET", "/api/eop", {}))
    assert resp.status_code == 503


def test_endpoint_serves_gzip_etag_and_health(settings):
    client, _ = fake([httpx.Response(200, text=csv_text())])
    asyncio.run(EarthOrientation(settings, client).refresh())

    resp, health = run_api(
        settings,
        EarthOrientation(settings),
        ("GET", "/api/eop", {"accept-encoding": "gzip"}),
        ("GET", "/api/health", {}),
    )
    assert resp.status_code == 200
    assert resp.headers["content-encoding"] == "gzip"
    body = resp.json()
    assert body["columns"][:4] == ["mjd", "x_arcsec", "y_arcsec", "ut1_utc_s"]
    assert len(body["rows"]) == PAST_DAYS + 180
    assert health.json()["earth_orientation"]["days"] == PAST_DAYS + 180

    (again,) = run_api(settings, EarthOrientation(settings), ("GET", "/api/eop", {"if-none-match": resp.headers["etag"]}))
    assert again.status_code == 304
