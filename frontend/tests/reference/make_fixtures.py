"""Generate reference values for the frontend's orbit tests with Skyfield.

Skyfield is an independent implementation (it wraps the official SGP4 code
and does its own frame and time handling), so agreement with it checks our
propagation, frame rotation, geodetic conversion and pass search end to end.

Earth orientation: Skyfield reads UT1 and polar motion from the IERS
finals2000A file; Nexus gets the same quantities from CelesTrak's mirror of
the IERS series (written into the fixtures as "eop"). The two sources agree
to ~0.03 ms in UT1 and ~0.1 mas in the pole, about a centimetre.

    python3 -m venv .venv && .venv/bin/pip install skyfield==1.55
    curl -O https://datacenter.iers.org/data/9/finals2000A.all
    curl -O https://celestrak.org/SpaceData/EOP-All.csv
    .venv/bin/python make_fixtures.py ../e2e/data EOP-All.csv > ../unit/fixtures.json
"""

import csv
import json
import os
import sys
from datetime import datetime, timedelta, timezone

from skyfield.data import iers
from skyfield.api import EarthSatellite, Loader, wgs84
from skyfield.framelib import itrs

HERE = os.path.dirname(os.path.abspath(__file__))
load = Loader(HERE)
ts = load.timescale(builtin=False)  # UT1 from ./finals2000A.all
with load.open("finals2000A.all") as f:
    finals = iers.parse_x_y_dut1_from_finals_all(f)
iers.install_polar_motion_table(ts, finals)

# The frozen catalog the e2e tests serve, one file per CelesTrak group.
GROUP_CATEGORY = {"stations": "stations", "gps-ops": "navigation", "geo": "geo"}
satellites = []
for group, category in GROUP_CATEGORY.items():
    for rec in json.load(open(os.path.join(sys.argv[1], f"{group}.json")))["records"]:
        satellites.append({**rec, "CATEGORY": category})
catalog = {"satellites": satellites}

# EOP rows for the fixture month, in the API's shape.
eop_rows = []
with open(sys.argv[2]) as f:
    for r in csv.DictReader(f):
        if 61370 <= int(r["MJD"]) <= 61410:
            eop_rows.append([int(r["MJD"]), float(r["X"]), float(r["Y"]), float(r["UT1-UTC"]), int(r["DAT"]), r["DATA_TYPE"]])

PICK = {25544: "ISS", 48274: "CSS (TIANHE)"}  # plus the first GPS and GEO object found
OBSERVERS = [
    {"name": "Addis Ababa", "latitude": 9.03, "longitude": 38.74, "height": 2.355},
    {"name": "Oslo", "latitude": 59.91, "longitude": 10.75, "height": 0.0},
]

records = {}
for rec in catalog["satellites"]:
    if rec["NORAD_CAT_ID"] in PICK:
        records[rec["NORAD_CAT_ID"]] = rec
gps = next(r for r in catalog["satellites"] if r["CATEGORY"] == "navigation" and "GPS" in r["OBJECT_NAME"])
geo = next(r for r in catalog["satellites"] if r["CATEGORY"] == "geo")
records[gps["NORAD_CAT_ID"]] = gps
records[geo["NORAD_CAT_ID"]] = geo

start = datetime(2026, 12, 16, 12, 0, tzinfo=timezone.utc)
offsets_h = [0, 1, 6, 24]


def ms(t):
    return round(t.utc_datetime().timestamp() * 1000)


def omm_fields(rec):
    return {k: v for k, v in rec.items() if k != "CATEGORY"}


out = {"start": start.isoformat(), "eop": eop_rows, "satellites": [], "passes": [], "sun": []}
for rec in records.values():
    sat = EarthSatellite.from_omm(ts, omm_fields(rec))
    positions = []
    for h in offsets_h:
        t = ts.from_datetime(start + timedelta(hours=h))
        geo_pos = sat.at(t)
        lat, lon = wgs84.latlon_of(geo_pos)
        positions.append(
            {
                "ms": ms(t),
                "latitude": lat.degrees,
                "longitude": lon.degrees,
                "altitudeKm": wgs84.height_of(geo_pos).km,
                "speedKmS": float(sum(v * v for v in geo_pos.velocity.km_per_s) ** 0.5),
                "itrfKm": [float(c) for c in geo_pos.frame_xyz(itrs).km],
            }
        )
    out["satellites"].append({"omm": rec, "positions": positions})

iss = EarthSatellite.from_omm(ts, omm_fields(records[25544]))
t0 = ts.from_datetime(start)
t1 = ts.from_datetime(start + timedelta(hours=48))
for obs in OBSERVERS:
    topos = wgs84.latlon(obs["latitude"], obs["longitude"], elevation_m=obs["height"] * 1000)
    # Rise and set at the apparent horizon: the geometric altitude that
    # standard refraction (10 °C, 1010 mbar scaled for height) lifts to 0°.
    lo, hi = -2.0, 0.0
    for _ in range(60):
        mid = (lo + hi) / 2
        if topos.refract(mid, "standard", "standard").degrees < 0:
            lo = mid
        else:
            hi = mid
    horizon = (lo + hi) / 2
    times, events = iss.find_events(topos, t0, t1, altitude_degrees=horizon)
    passes, cur = [], {}
    for t, e in zip(times, events):
        if e == 0:
            cur = {"rise": ms(t)}
        elif e == 1 and "rise" in cur:
            alt, az, _ = (iss - topos).at(t).altaz("standard")
            cur.update(peak=ms(t), peakElevation=alt.degrees, peakAzimuth=az.degrees)
        elif e == 2 and "peak" in cur:
            cur["set"] = ms(t)
            passes.append(cur)
            cur = {}

    # When each pass can be seen: sunlit satellite, Sun 6° or more below the
    # horizon. Sampled every second.
    eph = load("de421.bsp")
    earth, sun = eph["earth"], eph["sun"]
    for p in passes:
        n = (p["set"] - p["rise"]) // 1000
        ts_pass = ts.from_datetimes(
            [datetime.fromtimestamp(p["rise"] / 1000 + k, timezone.utc) for k in range(int(n) + 1)]
        )
        lit = iss.at(ts_pass).is_sunlit(eph)
        sun_alt = (earth + topos).at(ts_pass).observe(sun).apparent().altaz()[0].degrees
        ok = [bool(a and b) for a, b in zip(lit, sun_alt < -6)]
        if any(ok):
            first = ok.index(True)
            last = len(ok) - 1 - ok[::-1].index(True)
            p["visibleFrom"] = p["rise"] + first * 1000
            p["visibleUntil"] = p["rise"] + last * 1000
        else:
            p["visibleFrom"] = p["visibleUntil"] = None
    # Look angles at fixed instants through each pass, from Skyfield's full
    # (not find_events' simplified) computation: these check our frames to
    # well under the 0.5 s precision of the event times above.
    looks = []
    for p in passes:
        for k in range(5):
            t_ms = p["rise"] + (p["set"] - p["rise"]) * k // 4
            t = ts.from_datetime(datetime.fromtimestamp(t_ms / 1000, timezone.utc))
            pos = (iss - topos).at(t)
            alt, az, dist = pos.altaz("standard")
            looks.append(
                {
                    "ms": t_ms,
                    "elevation": alt.degrees,
                    "trueElevation": pos.altaz()[0].degrees,
                    "azimuth": az.degrees,
                    "rangeKm": dist.km,
                }
            )
    out["passes"].append({"observer": obs, "horizon": horizon, "passes": passes, "looks": looks})
    for h in (0, 3, 9, 15):
        t = ts.from_datetime(start + timedelta(hours=h))
        alt, _, _ = (earth + topos).at(t).observe(sun).apparent().altaz()
        out["sun"].append({"observer": obs, "ms": ms(t), "elevation": alt.degrees})

json.dump(out, sys.stdout, indent=1)
