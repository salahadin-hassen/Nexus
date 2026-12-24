"""Generate reference values for the frontend's orbit tests with Skyfield.

Skyfield is an independent implementation (it wraps the official SGP4 code
and does its own frame and time handling), so agreement with it checks our
propagation, frame rotation, geodetic conversion and pass search end to end.

    pip install skyfield==1.55
    python make_fixtures.py catalog.json > ../unit/fixtures.json
"""

import json
import sys
from datetime import datetime, timedelta, timezone

from skyfield.api import EarthSatellite, load, wgs84

PICK = {25544: "ISS", 48274: "CSS (TIANHE)"}  # plus the first GPS and GEO object found
OBSERVERS = [
    {"name": "Addis Ababa", "latitude": 9.03, "longitude": 38.74, "height": 2.355},
    {"name": "Oslo", "latitude": 59.91, "longitude": 10.75, "height": 0.0},
]

ts = load.timescale(builtin=True)
catalog = json.load(open(sys.argv[1]))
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


out = {"start": start.isoformat(), "satellites": [], "passes": [], "sun": []}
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
            }
        )
    out["satellites"].append({"omm": rec, "positions": positions})

iss = EarthSatellite.from_omm(ts, omm_fields(records[25544]))
t0 = ts.from_datetime(start)
t1 = ts.from_datetime(start + timedelta(hours=48))
for obs in OBSERVERS:
    topos = wgs84.latlon(obs["latitude"], obs["longitude"], elevation_m=obs["height"] * 1000)
    times, events = iss.find_events(topos, t0, t1, altitude_degrees=0.0)
    passes, cur = [], {}
    for t, e in zip(times, events):
        if e == 0:
            cur = {"rise": ms(t)}
        elif e == 1 and "rise" in cur:
            alt, az, _ = (iss - topos).at(t).altaz()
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
    out["passes"].append({"observer": obs, "passes": passes})
    for h in (0, 3, 9, 15):
        t = ts.from_datetime(start + timedelta(hours=h))
        alt, _, _ = (earth + topos).at(t).observe(sun).apparent().altaz()
        out["sun"].append({"observer": obs, "ms": ms(t), "elevation": alt.degrees})

json.dump(out, sys.stdout, indent=1)
