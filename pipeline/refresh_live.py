#!/usr/bin/env python3
"""The live site's daily refresh: what changes between tax rolls, rebuilt over the published bundle.

The radar (city and county agendas, Miami-Dade land management cases) is fetched again and placed on
parcels (build_radar.py), its two signals are swapped into the published signals (build_signals.py
patch_radar), South Florida real estate headlines are fetched (build_news.py), and manifest.json gets
a "refresh" block (what is refreshed, how often, at what time, when it last ran) that the app's notice
reads. Everything else in the bundle (parcels, roll records,
sales, Sunbiz, liens, flood zones) stays as the last full data build published it.

The andrewgaldys-site repository runs this in its GitHub Pages build every day (its cron, 17 9 * * *,
puts new data live around 09:30 UTC), keeping pipeline/raw/ in the Actions cache between runs. A
failed fetch leaves the published radar in place: the site still deploys, and the notice's "last
update" is then that radar's date.

    python pipeline/refresh_live.py --every day --at-utc 09:30
    python pipeline/refresh_live.py --every day --at-utc 09:30 --stamp-only   # only the manifest block
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import traceback
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from pa2.config import WEB_DATA_DIR  # noqa: E402


def log(msg: str) -> None:
    print(msg, flush=True)


def warn(msg: str) -> None:
    # GitHub Actions shows ::warning:: lines on the run's summary page.
    log(f"::warning::{msg}" if os.environ.get("GITHUB_ACTIONS") else f"WARNING: {msg}")


def refresh(out: Path) -> bool:
    """Fetch and rebuild the radar, then its signals. False when nothing new was published."""
    import build_radar
    import build_signals
    from pa2 import allparcels

    try:
        allparcels.fetch(log)  # every parcel's ID, address and owner: resumes, cached windows are skipped
    except Exception as exc:  # the state service is down: carry on with what is cached, if anything
        if not any(allparcels.CACHE.glob("*.json.gz")):
            raise
        warn(f"Parcel index not refreshed ({exc}); using the cached one")
    if not build_radar.run(out=out, publish=True, fetch=True):
        return False
    build_signals.patch_radar(out)
    return True


def refresh_news(out: Path) -> bool:
    import build_news

    return build_news.run(out=out, publish=True) is not None


def stamp(out: Path, every: str, at_utc: str) -> dict:
    """The manifest's refresh block. `last` is the older of the radar's and the news's own dates, so a
    part that failed to refresh shows the whole as old."""
    mf = out / "manifest.json"
    manifest = json.loads(mf.read_text())
    parts = [k for k in ("radar", "news") if manifest.get(k)]
    dates = [manifest[k].get("generated_at") for k in parts if manifest[k].get("generated_at")]
    block = {"what": parts, "every": every, "at_utc": at_utc, "last": min(dates) if dates else None}
    manifest["refresh"] = block
    mf.write_text(json.dumps(manifest, separators=(",", ":")))
    return block


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", type=Path, default=WEB_DATA_DIR)
    ap.add_argument("--every", choices=["day"], default="day", help="how often the site's build runs this")
    ap.add_argument("--at-utc", default="09:30", help="when new data is live, HH:MM in UTC (the build's cron plus its run time)")
    ap.add_argument("--stamp-only", action="store_true", help="write the manifest block without fetching")
    args = ap.parse_args()
    if not re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", args.at_utc):
        ap.error("--at-utc must be HH:MM")
    if not args.stamp_only:
        try:
            if not refresh(args.out):
                warn("Radar refresh published nothing; the site keeps the radar it had")
        except Exception as exc:
            traceback.print_exc()
            warn(f"Radar refresh failed ({exc}); the site keeps the radar it had")
        try:
            if not refresh_news(args.out):
                warn("No news feed answered; the site keeps the news it had")
        except Exception as exc:
            traceback.print_exc()
            warn(f"News refresh failed ({exc}); the site keeps the news it had")
    block = stamp(args.out, args.every, args.at_utc)
    log(f"Refresh: {', '.join(block['what'])} every {block['every']} at {block['at_utc']} UTC; data from {block['last']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
