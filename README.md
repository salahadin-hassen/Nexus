# Nexus

A live 3D satellite tracker. It shows where every crewed station, navigation,
weather, science, Earth-observation, Iridium, OneWeb, Starlink and
geostationary satellite is right now, when each one will pass over you, and
which ones you can see with your own eyes tonight.

![Nexus showing the ISS over Africa, its ground track and footprint](docs/screenshots/v2/02-selected-iss.png)

## What it does

- **Real positions.** Orbital elements come from [CelesTrak](https://celestrak.org)
  and are propagated with SGP4 in your browser every frame, so satellites move
  smoothly at their true altitude, from the ISS at 420 km to geostationary
  satellites at 35,786 km.
- **The real sky.** The Earth is lit by the Sun at its actual position: daylight
  where it's day, city lights where it's night. Satellites in Earth's shadow
  are drawn dimmer.
- **Pick any satellite** to see its altitude, speed, ground position, whether
  it's in sunlight, its orbit, its ground track and the circle of ground it can
  see.
- **Passes over you.** For the selected satellite, the next passes above 10°
  from your location: rise and set times, peak elevation and direction, and
  whether it's lit against a dark sky (when you can see it).
- **What you can see tonight.** The Visible passes tab lists the next passes
  you can see with your eye (the satellite lit, your sky dark) for the
  satellites you watch, and the other bright ones (from CelesTrak's list of
  the brightest, many of them old rocket bodies) that get above 25° in the
  next 24 hours.
- **Alerts.** Press Alert me on any satellite and Nexus notifies you 5 minutes
  before it comes into view. Notifications only fire while Nexus is open in a
  tab, so the passes also export to a calendar file.
- **Find it in the sky.** A sky chart shows where a pass rises, peaks and
  sets. On a phone, Point with my phone uses the compass to tell you which
  way to turn.
- **Time control.** Pause, or run at 10×, 60× or 600×, then go back to now.
- **Links to a satellite.** `/#25544` opens the ISS.

## Accuracy

Nexus turns SGP4 positions into points on the ground the way professional
tools do (Vallado et al., *Revisiting Spacetrack Report #3*, 2006):

- **Earth orientation.** Earth's rotation is taken at UT1, not UTC, and
  corrected for polar motion, both from the IERS daily series (via
  CelesTrak, refreshed twice a day, with predictions six months ahead).
  Ignoring them, as most trackers do, moves a satellite by 30–50 m for the
  ISS and over 300 m for a geostationary one. Without the data, the app
  falls back to that approximation and says so in the catalog tooltip.
- **Refraction.** The air lifts what you see near the horizon by about half
  a degree, so elevations are apparent ones and a pass rises when it can
  first be seen, several seconds before the geometric rise. A standard
  atmosphere (10 °C, 1010 mbar at sea level, thinner with height) is used;
  real refraction near the horizon varies with the weather.
- **Element age.** SGP4 is only as good as its elements, and their error
  grows with time from the epoch. The server measures, for each satellite,
  how far its previous element set had drifted from the next one, and the
  satellite card shows the resulting error estimate (about 1 km at the
  epoch, plus the measured rate × age) and pass times ± seconds. Estimates
  appear once the server has seen a few element sets for a satellite.

Unit tests compare the app against [Skyfield](https://rhodesmill.org/skyfield/),
an independent astronomy library, with the IERS finals2000A Earth
orientation, for four satellites in low, medium and geostationary orbit and
ISS passes over Addis Ababa and Oslo. The largest differences:

| Quantity | Largest difference from Skyfield |
| --- | --- |
| Earth-fixed position | 0.2 m |
| Latitude, longitude | 0.0000014° |
| Altitude | under 1 mm |
| Elevation (true and refracted), at the same instant | 0.000004° |
| Azimuth, at the same instant | 0.00002° |
| Range | 0.2 m |
| Pass rise and set times | 0.22 s (Skyfield's own event search is to 0.5 s) |
| Peak elevation | 0.00005° |
| Start and end of visibility | 1.2 s (Earth's shadow edge: penumbra middle vs a point Sun) |
| Sun elevation | 0.0025° (satellite.js's low-precision solar ephemeris) |

The 0.2 m left over is the difference between CelesTrak's and the IERS's
copies of the Earth orientation series. These are agreements between two
programs given the same elements; the elements themselves are good to about
a kilometre at their epoch, as above.

## How it works

```
CelesTrak ──(OMM JSON, every 6 h)──> backend ──(/api/catalog, gzip + ETag)──> browser
                                      │                                         │
                          disk cache per group                  Web Worker: SGP4 for every
                          (CelesTrak refuses repeat             satellite, ~10 times a second
                          downloads within 2 h)                 Main thread: two-body steps
                                                                between snapshots, exact SGP4
                                                                for the selected satellite
```

- **`backend/`**: a small FastAPI service. It downloads each CelesTrak group at
  most every 6 hours (never more often than CelesTrak's 2-hour limit), keeps
  the last good copy on disk, and merges the groups into one catalog in which
  each satellite belongs to one category. It also serves the built frontend.
- **`frontend/`**: TypeScript, Vite and three.js, with
  [satellite.js](https://github.com/shashwatak/satellite-js) for SGP4. It
  draws all satellites as a single point cloud, which holds 60 fps with more
  than 11,000 satellites.

Elements use the OMM format rather than two-line elements, because TLEs can't
hold the six-digit catalog numbers that new objects now get.

## Run it locally

```sh
# API on :8010 (downloads the catalog on first start, about a minute)
cd backend
python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
.venv/bin/uvicorn nexus.app:app --port 8010

# Frontend on :5173, proxying /api to :8010
cd frontend
npm install
npm run dev
```

Tests:

```sh
cd backend && .venv/bin/python -m pytest              # catalog and API
cd frontend && npm test                               # orbit accuracy against Skyfield
cd frontend && npm run build && npx playwright test   # the app in a browser
```

`frontend/tests/reference/make_fixtures.py` regenerates the Skyfield reference
values; its docstring lists the IERS and CelesTrak files it reads.

## Deploy

The `Dockerfile` builds a single image that serves the app and the API on
`$PORT`. `railway.toml` deploys it to Railway with a health check on
`/api/health`. Mount a volume at `/data` to keep the element cache, the
Earth orientation table and the drift history (which takes days to build) across
deploys.

| Variable | Default | Meaning |
| --- | --- | --- |
| `NEXUS_REFRESH_HOURS` | `6` | How often to re-download each group (minimum 2) |
| `NEXUS_DATA_DIR` | `/data` in Docker | Where element sets are cached |
| `NEXUS_FETCH_ON_STARTUP` | `1` | Set to `0` to serve only the cache |
| `NEXUS_EOP_URL` | CelesTrak `EOP-All.csv` | Earth orientation source (same CSV columns) |

## History

`docs/screenshots/v1/` shows the first version (a single HTML page with
server-side positions every 5 seconds). `docs/screenshots/v2/` shows this one.

Earth imagery: NASA Blue Marble and Black Marble (public domain).
Orbital data: CelesTrak.
