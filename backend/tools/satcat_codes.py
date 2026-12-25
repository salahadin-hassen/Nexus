"""Regenerate nexus/satcat_codes.json: CelesTrak's owner and launch site codes.

The satellite catalog gives owners and launch sites as short codes (PRC,
TYMSC, ...). CelesTrak lists what they stand for on two HTML pages; they
change rarely, so the table is kept in the repository.

    .venv/bin/python tools/satcat_codes.py
"""

import html
import json
import re
from pathlib import Path

import httpx

PAGES = {"owners": "https://celestrak.org/satcat/sources.php", "sites": "https://celestrak.org/satcat/launchsites.php"}


def table(url: str) -> dict[str, str]:
    text = httpx.get(url, timeout=60, headers={"User-Agent": "nexus-satellite-tracker/3.0"}).text
    out = {}
    for row in re.findall(r"<tr[^>]*>(.*?)</tr>", text, re.S):
        cells = re.findall(r"<td[^>]*>(.*?)</td>", row, re.S)
        if len(cells) < 2:
            continue
        code, name = (html.unescape(re.sub(r"<br\s*/?>", " ", c)) for c in cells[:2])
        code = re.sub(r"<[^>]+>", "", code).strip()
        name = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", name)).strip()
        name = re.sub(r"(\S)\(", r"\1 (", name)
        if code and name:
            out[code] = name
    return out


if __name__ == "__main__":
    codes = {key: table(url) for key, url in PAGES.items()}
    path = Path(__file__).resolve().parent.parent / "nexus" / "satcat_codes.json"
    path.write_text(json.dumps({"source": "CelesTrak SATCAT documentation (celestrak.org/satcat)", **codes}, indent=1, ensure_ascii=False) + "\n")
    print({k: len(v) for k, v in codes.items()})
