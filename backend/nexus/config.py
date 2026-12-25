"""Runtime settings, read once from the environment."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

# CelesTrak only publishes new elements every 2 hours and answers 403 to a
# repeat download of the same group inside that window.
MIN_REFRESH_HOURS = 2.0


@dataclass(frozen=True)
class Category:
    key: str
    label: str
    groups: tuple[str, ...]


# Order is priority: a satellite listed in several CelesTrak groups is filed
# under the first category that claims it (a GOES satellite is "weather",
# not "geostationary").
CATEGORIES: tuple[Category, ...] = (
    Category("stations", "Space stations", ("stations",)),
    Category("navigation", "Navigation", ("gps-ops", "galileo", "glo-ops", "beidou")),
    Category("weather", "Weather", ("weather",)),
    Category("science", "Science", ("science",)),
    Category("earth", "Earth observation", ("resource",)),
    Category("iridium", "Iridium", ("iridium-NEXT",)),
    Category("oneweb", "OneWeb", ("oneweb",)),
    Category("starlink", "Starlink", ("starlink",)),
    Category("geo", "Geostationary", ("geo",)),
    # CelesTrak's list of the ~100 brightest satellites (many are old rocket
    # bodies). Last, so it only files objects no other category claims; every
    # member is also flagged BRIGHT whatever its category.
    Category("bright", "Other bright objects", ("visual",)),
)

# Membership of this group sets the BRIGHT flag. It already holds the ISS and
# Tiangong core modules, and not the docked craft or released cubesats that
# share the "stations" group.
BRIGHT_GROUP = "visual"


def _default_data_dir() -> Path:
    return Path(__file__).resolve().parent.parent / "data"


def _default_static_dir() -> Path:
    return Path(__file__).resolve().parents[2] / "frontend" / "dist"


@dataclass(frozen=True)
class Settings:
    data_dir: Path = field(default_factory=_default_data_dir)
    static_dir: Path = field(default_factory=_default_static_dir)
    refresh_hours: float = 6.0
    celestrak_url: str = "https://celestrak.org/NORAD/elements/gp.php"
    eop_url: str = "https://celestrak.org/SpaceData/EOP-All.csv"
    user_agent: str = "nexus-satellite-tracker/3.0"
    fetch_on_startup: bool = True

    @classmethod
    def from_env(cls) -> "Settings":
        base = cls()
        return cls(
            data_dir=Path(os.getenv("NEXUS_DATA_DIR", base.data_dir)),
            static_dir=Path(os.getenv("NEXUS_STATIC_DIR", base.static_dir)),
            refresh_hours=max(MIN_REFRESH_HOURS, float(os.getenv("NEXUS_REFRESH_HOURS", base.refresh_hours))),
            celestrak_url=os.getenv("NEXUS_CELESTRAK_URL", base.celestrak_url),
            eop_url=os.getenv("NEXUS_EOP_URL", base.eop_url),
            # Wikimedia asks API clients to identify themselves with a way to
            # reach the operator, e.g. "nexus/3.0 (https://example.org; ops@example.org)".
            user_agent=os.getenv("NEXUS_USER_AGENT", base.user_agent),
            fetch_on_startup=os.getenv("NEXUS_FETCH_ON_STARTUP", "1") != "0",
        )
