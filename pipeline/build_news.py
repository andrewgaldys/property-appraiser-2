#!/usr/bin/env python3
"""South Florida real estate news for the map's News panel: the latest headlines from publishers' own
RSS feeds. Only each article's headline, link, publisher and date are kept; the panel links out to the
article, and nothing else from it is stored.

Feeds (checked 9 Dec 2026; the Business Journals, Sun Sentinel, Palm Beach Post, TCPalm, GlobeSt and
Connect CRE refuse automated readers or sit behind paywalls, so they are not here):
  The Real Deal (Miami)    every item
  Bisnow (South Florida)   every item
  The Next Miami           every item
  Florida YIMBY            South Florida items (the feed covers the whole state)
  Miami Today              its Real Estate category
  Commercial Observer      South Florida items (a national feed)

One request per feed per run (the live site runs it daily, through pipeline/refresh_live.py). Feeds list
only their newest 5 to 25 items, so each run adds what they list now to the headlines earlier runs kept
(news.json itself, which the live build keeps in its cache), for the last 21 days. A feed that fails one
day just adds nothing new; if every feed fails, the published news stays as it was.

    python pipeline/build_news.py        # fetch, then publish web/public/data/news.json and manifest "news"
"""

from __future__ import annotations

import argparse
import datetime as dt
import email.utils
import html
import json
import re
import ssl
import sys
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit
from xml.etree import ElementTree as ET

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from pa2.config import WEB_DATA_DIR  # noqa: E402

# A generic reader identity: nothing about the site or its owner goes to the publishers.
USER_AGENT = "Mozilla/5.0 (compatible; FeedReader/1.0)"
DAYS = 21
MAX_ITEMS = 80
MAX_BYTES = 5_000_000
FIELDS = ["title", "url", "source", "date"]

# Places that make a story South Florida's: broad for Florida feeds, distinctive names only for national ones.
SOUTH_FLORIDA = re.compile(
    r"\b(south florida|miami|brickell|wynwood|edgewater|doral|hialeah|coral gables|coconut grove|aventura|sunny isles|"
    r"bal harbour|surfside|homestead|kendall|little havana|overtown|allapattah|little river|key biscayne|"
    r"fort lauderdale|ft\.? lauderdale|broward|hollywood|pompano|dania|plantation|sunrise|weston|miramar|pembroke pines|"
    r"davie|coral springs|deerfield|boca raton|boca|delray|boynton|west palm|palm beach|jupiter|wellington|lake worth|"
    r"riviera beach|stuart|martin county|port st\.? lucie|st\.? lucie|fort pierce|vero beach|indian river|treasure coast)\b",
    re.I,
)
SOUTH_FLORIDA_STRICT = re.compile(
    r"\b(south florida|miami|brickell|wynwood|doral|hialeah|coral gables|aventura|sunny isles|fort lauderdale|broward|"
    r"pompano beach|boca raton|delray beach|boynton beach|west palm beach|palm beach|port st\.? lucie|vero beach|treasure coast)\b",
    re.I,
)


@dataclass(frozen=True)
class Feed:
    name: str
    home: str
    url: str
    keep: str  # "all", "south_florida", "south_florida_strict", or "category:<name>"


FEEDS = [
    Feed("The Real Deal", "https://therealdeal.com/miami/", "https://therealdeal.com/miami/feed/", "all"),
    Feed("Bisnow", "https://www.bisnow.com/south-florida", "https://www.bisnow.com/rss/south-florida", "all"),
    Feed("The Next Miami", "https://www.thenextmiami.com/", "https://www.thenextmiami.com/feed/", "all"),
    Feed("Florida YIMBY", "https://floridayimby.com/", "https://floridayimby.com/feed", "south_florida"),
    Feed("Miami Today", "https://www.miamitodaynews.com/", "https://www.miamitodaynews.com/feed/", "category:real estate"),
    Feed("Commercial Observer", "https://commercialobserver.com/", "https://commercialobserver.com/feed/", "south_florida_strict"),
]


def log(msg: str) -> None:
    print(msg, flush=True)


def _ssl() -> ssl.SSLContext:
    try:
        import certifi

        return ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        return ssl.create_default_context()


def get(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/rss+xml, application/atom+xml, application/xml;q=0.9, */*;q=0.5"})
    with urllib.request.urlopen(req, timeout=25, context=_ssl()) as r:
        data = r.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError("feed larger than expected")
    return data


_TAG = re.compile(r"<[^>]+>")


def clean(text: str | None) -> str:
    """Plain text: tags dropped, entities decoded, whitespace collapsed."""
    return " ".join(html.unescape(_TAG.sub(" ", text or "")).split())


def when(text: str | None) -> dt.datetime | None:
    """RSS (RFC 822) or Atom (ISO 8601) date, in UTC."""
    if not text:
        return None
    text = text.strip()
    try:
        d = email.utils.parsedate_to_datetime(text)
    except (TypeError, ValueError):
        try:
            d = dt.datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            return None
    return (d if d.tzinfo else d.replace(tzinfo=dt.timezone.utc)).astimezone(dt.timezone.utc)


def parse(data: bytes) -> list[dict]:
    """The feed's items: title, link, date, and the text and categories a filter reads."""
    root = ET.fromstring(data)
    out = []
    for it in root.iter("item"):  # RSS 2.0
        out.append({
            "title": clean(it.findtext("title")), "url": (it.findtext("link") or "").strip(),
            "date": when(it.findtext("pubDate") or it.findtext("{http://purl.org/dc/elements/1.1/}date")),
            "text": clean(it.findtext("description"))[:600], "cats": [clean(c.text) for c in it.findall("category")],
        })
    atom = "{http://www.w3.org/2005/Atom}"
    for e in root.iter(f"{atom}entry"):  # Atom
        link = next((x.get("href") for x in e.findall(f"{atom}link") if x.get("rel", "alternate") == "alternate"), None)
        out.append({
            "title": clean(e.findtext(f"{atom}title")), "url": (link or "").strip(),
            "date": when(e.findtext(f"{atom}published") or e.findtext(f"{atom}updated")),
            "text": clean(e.findtext(f"{atom}summary"))[:600], "cats": [c.get("term", "") for c in e.findall(f"{atom}category")],
        })
    return out


def keeps(feed: Feed, item: dict) -> bool:
    if feed.keep == "all":
        return True
    if feed.keep.startswith("category:"):
        want = feed.keep.split(":", 1)[1]
        return any(c.strip().lower() == want for c in item["cats"])
    if feed.keep == "south_florida_strict":  # a national feed: the headline itself must be about South Florida
        return bool(SOUTH_FLORIDA_STRICT.search(item["title"]))
    return bool(SOUTH_FLORIDA.search(" ".join([item["title"], item["text"], *item["cats"]])))


def url_ok(url: str) -> bool:
    p = urlsplit(url)
    return p.scheme in ("http", "https") and bool(p.netloc)


def url_key(url: str) -> str:
    p = urlsplit(url)
    return f"{p.netloc.lower()}{p.path.rstrip('/')}"


def run(*, out: Path = WEB_DATA_DIR, publish: bool = True) -> dict | None:
    now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
    cutoff = now - dt.timedelta(days=DAYS)
    previous: list[list] = []
    path = out / "news.json"
    if path.exists():
        try:
            previous = json.loads(path.read_text())["rows"]
        except (ValueError, KeyError):
            previous = []

    rows: list[list] = []
    answered: dict[str, bool] = {}
    for feed in FEEDS:
        try:
            items = [x for x in parse(get(feed.url)) if x["title"] and url_ok(x["url"]) and x["date"] and keeps(feed, x)]
            got = [[x["title"][:220], x["url"], feed.name, x["date"].isoformat()] for x in items if x["date"] >= cutoff]
            answered[feed.name] = True
            log(f"  {feed.name}: {len(got)} recent of {len(items)} kept")
        except Exception as exc:  # down, blocked or malformed today: its headlines from earlier runs stay
            got = []
            answered[feed.name] = False
            log(f"  {feed.name}: unavailable ({type(exc).__name__}: {str(exc)[:120]})")
        rows += got
    if not any(answered.values()):
        log("News: no feed answered; the published news stays as it was")
        return None

    # Feeds list only their newest items, so each run adds today's to what earlier runs kept, for DAYS days.
    names = {f.name for f in FEEDS}
    rows += [r for r in previous if len(r) == len(FIELDS) and r[2] in names and when(r[3]) and when(r[3]) >= cutoff]
    seen: set[str] = set()
    unique = []
    for r in sorted(rows, key=lambda r: r[3], reverse=True):
        key = url_key(r[1])
        title = r[0].lower()
        if key in seen or title in seen:
            continue
        seen.update((key, title))
        unique.append(r)
    unique = unique[:MAX_ITEMS]
    sources = [{"name": f.name, "home": f.home, "items": sum(1 for r in unique if r[2] == f.name), "ok": answered[f.name]} for f in FEEDS]
    report = {"generated_at": now.isoformat(), "days": DAYS, "items": len(unique), "sources": sources}
    log(f"News: {len(unique)} headlines from the last {DAYS} days")
    if publish:
        write_bundle(out, unique, report)
    return report


def write_bundle(out: Path, rows: list[list], report: dict) -> None:
    text = json.dumps({"fields": FIELDS, "rows": rows}, separators=(",", ":"), ensure_ascii=False)
    (out / "news.json").write_text(text, encoding="utf-8")
    mf = out / "manifest.json"
    manifest = json.loads(mf.read_text())
    manifest["news"] = {"schema": "pa2-news/1", "url": "news.json", "bytes": len(text.encode("utf-8")), **report}
    mf.write_text(json.dumps(manifest, separators=(",", ":")))
    log(f"  published -> {out / 'news.json'}: {len(rows)} headlines")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", type=Path, default=WEB_DATA_DIR)
    ap.add_argument("--no-publish", action="store_true")
    args = ap.parse_args()
    run(out=args.out, publish=not args.no_publish)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
