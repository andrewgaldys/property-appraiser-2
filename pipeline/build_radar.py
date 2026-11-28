#!/usr/bin/env python3
"""The radar: rezonings, land-use changes, development applications and public land purchases and sales,
read from municipal agendas and case records before any of it reaches the tax roll.

Sources (free, public)
  Legistar agendas (pa2/legistar.py): Broward County, Fort Lauderdale, Hollywood, Miramar, Doral, Coral
    Gables, Palm Beach County, Delray Beach, Wellington, Martin County and Indian River County. Each
    item's title and body text: rezonings, land-use plan amendments, public land purchases and sales.
  Miami-Dade County land management cases (Regulatory and Economic Resources, ArcGIS): zoning public
    hearings, Comprehensive Development Master Plan amendments, pre-application meetings, site plan
    reviews and plat requests in unincorporated Miami-Dade, each with its folio and boundary.
  Every parcel in the six counties (pa2/allparcels.py), to place records outside the commercial dataset.

An item is placed on a parcel only when its record names one: a parcel ID, a street address that
exists in the county, or (rezonings) the applicant as owner of record with the stated acreage agreeing.
Anything else stays in the list, unplaced.

    python pipeline/build_radar.py --fetch     # read the agendas and cases (cached), then publish
    python pipeline/build_radar.py             # publish from what was last fetched
    python pipeline/build_radar.py --clear

Outputs
  pipeline/out/radar/items.json        every item, where it was placed and how
  pipeline/out/radar/parcel_radar.json the items on the dataset's parcels (build_signals.py reads it)
  pipeline/out/radar/report.json       counts per government and kind, placed or not
  web/public/data/radar/items.json     what the app shows (map points, the property page's Radar tab)
  manifest.json "radar"
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import shutil
import sys
from collections import Counter, defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from pa2 import __version__  # noqa: E402
from pa2 import legistar as LG  # noqa: E402
from pa2.address import ParcelLookup, norm_place, parse_address  # noqa: E402
from pa2.allparcels import AllParcels  # noqa: E402
from pa2.config import COUNTIES, OUT_DIR, RAW_DIR, WEB_DATA_DIR  # noqa: E402
from pa2.sunbiz import company_like, light_key  # noqa: E402
from pa2.util import clean_str, norm_parcel_id  # noqa: E402

WORK = OUT_DIR / "radar"
LEGISTAR_RAW = RAW_DIR / "legistar"
CENTROIDS = RAW_DIR / "radar_centroids.json"
LOOKBACK_MONTHS = 24
MDC_URL = "https://services.arcgis.com/8Pc9XBTAsYuxx9Ny/arcgis/rest/services/VLANDMANAGEMENTHEARING_gdb/FeatureServer/0"
MDC_CASES = {
    "ZM Other Public Hearings": ("rezoning", "Zoning hearing"),
    "CDMP Comprehensive Development Master Plan": ("land_use", "Master plan amendment"),
    "ZM Pre-App": ("development", "Pre-application meeting"),
    "ZM Admin Site Plan Review": ("development", "Site plan review"),
    "PL Plat Request": ("development", "Plat request"),
}
KINDS = {
    "rezoning": "Rezoning or zoning hearing",
    "land_use": "Land-use change",
    "development": "Development application",
    "public_purchase": "Public land purchase",
    "public_sale": "Public land sale",
}
# Residential uses too small to matter here (a homeowner's variance): single family, mobile homes, condos,
# co-ops under an acre. Commercial, multifamily, vacant, agricultural and institutional land is kept.
SMALL_RESIDENTIAL = {"000", "001", "002", "004", "005", "006", "007", "009"}
FIELDS = ["id", "kind", "label", "gov", "body", "title", "case", "from", "to", "acres", "addr", "date", "status", "url",
          "lon", "lat", "pids", "how", "conf", "steps"]


def log(msg: str) -> None:
    print(msg, flush=True)


# ---------------------------------------------------------------------------
# Fetch (network; cached)
# ---------------------------------------------------------------------------


def fetch_legistar(since: dt.date) -> dict:
    client = LG.Client(LEGISTAR_RAW, log=log)
    out: dict[str, list] = {}
    for name, (gov, _co, _city) in LG.CLIENTS.items():
        try:
            matters = client.matters(name, since)
        except Exception as exc:  # a client that went private or changed: report it, keep going
            log(f"  {gov}: agenda unavailable ({exc})")
            continue
        kept = []
        for m in matters:
            kind = LG.classify(m.get("MatterTitle") or "")
            if not kind:
                continue
            keep = {k: m.get(k) for k in ("MatterId", "MatterGuid", "MatterLastModifiedUtc", "MatterTitle", "MatterTypeName",
                                          "MatterStatusName", "MatterBodyName", "MatterIntroDate", "MatterAgendaDate", "MatterPassedDate", "MatterFile")}
            kept.append([keep, kind, client.text(name, m)])
        out[name] = kept
        log(f"  {gov}: {len(matters):,} items mention land, zoning or a purchase; {len(kept):,} are rezonings, land-use changes or land deals")
    log(f"  {client.requests:,} requests to the Legistar API")
    return out


def fetch_mdc(since_year: int) -> list[dict]:
    from pa2 import arcgis

    types = ",".join(f"'{t}'" for t in MDC_CASES)
    rows: list[dict] = []
    offset = 0
    while True:
        data = arcgis.query(f"{MDC_URL}/query", {
            "where": f"APPL_YEAR >= '{since_year}' AND CASE_TYPE IN ({types})",
            "outFields": "PROC_NUM,CASE_TYPE,WORK_TYPE,FOLIO,LOC_ADDR,APPL_CITY,APPL_ZIP,APPL_DESC,BOARD,APPL_YEAR,APPL_MONTH,APPL_LINK,LASTRESNO",
            "returnGeometry": "true", "outSR": "4326", "geometryPrecision": "6", "orderByFields": "OBJECTID",
            "resultOffset": str(offset), "resultRecordCount": "1000", "f": "json",
        }, label="Miami-Dade land management cases")
        feats = data.get("features") or []
        for f in feats:
            a = f.get("attributes") or {}
            a["_centroid"] = _ring_centroid(f.get("geometry"))
            rows.append(a)
        if len(feats) < 1000 and not data.get("exceededTransferLimit"):
            break
        offset += len(feats)
    log(f"  Miami-Dade: {len(rows):,} land management cases since {since_year}")
    return rows


_PLAT_NO = re.compile(r"\bT-+\s*(\d{4,6})\b")
_WITHDRAWN = re.compile(r"\bwithdrawn\b", re.I)


def _status(s: str | None) -> str | None:
    """"PASSED" -> "Passed" (some clerks type statuses in capitals)."""
    return s.capitalize() if s and s.isupper() else s


def _middle(pts: list[list[float]]) -> tuple[float, float]:
    """The item's point: its parcel nearest the middle of all its parcels, so a ring sits on a parcel the
    record names even when they are scattered."""
    mx, my = sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts)
    best = min(pts, key=lambda p: (p[0] - mx) ** 2 + (p[1] - my) ** 2)
    return round(best[0], 6), round(best[1], 6)


def _ring_centroid(geom: dict | None) -> list[float] | None:
    """Center of a polygon's outer rings (area-weighted), in lon/lat."""
    if not geom or not geom.get("rings"):
        return None
    from shapely.geometry import Polygon

    best = None
    for ring in geom["rings"]:
        if len(ring) >= 4:
            p = Polygon(ring)
            if p.is_valid and (best is None or p.area > best.area):
                best = p
    if best is None:
        return None
    c = best.representative_point()
    return [round(c.x, 6), round(c.y, 6)]


# ---------------------------------------------------------------------------
# Placing an item
# ---------------------------------------------------------------------------


def place(county: int, city: str | None, title: str, text: str, acres: float | None, allp: AllParcels | None,
          cre: ParcelLookup, ids_only: bool = False) -> tuple[list[str], str, float]:
    """(parcel IDs, how, confidence) from what the record states; ([], reason, 0) when it names none."""
    blob = f"{title} {text}"
    found: dict[str, None] = {}
    # 1. Parcel IDs written in the record.
    for raw in LG.parcel_ids(blob, county):
        pid = norm_parcel_id(raw)
        if allp and pid in allp.by_pid and allp.by_pid[pid].county == county:
            found[pid] = None
        elif pid in cre.by_pid and cre.by_pid[pid].county == county:
            found[pid] = None
    if found:
        return list(found), "parcel ID in the record", 0.97
    if ids_only:
        # Attached packets carry letterheads, meeting places and consultants' offices: only their parcel
        # IDs (the subject property's, in applications, staff reports and legal descriptions) are used.
        return [], "the record names no parcel or address", 0.0
    # 2. Street addresses that exist in the county (in the city, for a city's agenda).
    want_city = norm_place(city) if city else ""
    owners: set[str] = set()
    for text_addr in LG.site_addresses(title, text):
        a = parse_address(text_addr)
        if not a.ok:
            continue
        hits = allp.at(county, a, city=want_city) if allp else []
        if not hits and not allp:
            hits_cre = cre.by_addr.get((a.numbers[0], a.street), [])
            hits = [h for h, _exact in hits_cre if h.county == county and (not want_city or h.city == want_city)]
            for h in hits:
                found[h.pid] = None
                owners.add(str(h.owner_key))
            continue
        if want_city:
            # A city's agenda is about land in that city (a blank city on the roll is allowed).
            hits = [h for h in hits if h.city in (want_city, "")]
        if len({h.city for h in hits}) > 1 and len({h.owner for h in hits}) > 1:
            continue  # the same address in two places (a county's agenda): ambiguous, so not placed
        for h in hits:
            found[h.pid] = None
            owners.add(h.owner)
    if found and len(found) <= 25:
        return list(found), "street address in the record", 0.92 if len(owners) <= 1 else 0.85
    # 3. The applicant as owner of record, with the stated acreage agreeing.
    name = LG.applicant(title, text)
    if name and allp and company_like(" ".join(name.upper().replace(".", " ").replace(",", " ").split())):
        parcels = allp.owned_by(county, light_key(name))
        if parcels:
            total = sum((p.lot_sf or 0) for p in parcels) / 43560
            if acres:
                if abs(total - acres) <= 0.15 * acres:
                    return [p.pid for p in parcels], "applicant is the owner of record; acreage agrees", 0.88
                single = [p for p in parcels if p.lot_sf and abs(p.lot_sf / 43560 - acres) <= 0.1 * acres]
                if len(single) == 1:
                    return [single[0].pid], "applicant is the owner of record; acreage agrees", 0.86
            elif len(parcels) == 1:
                return [parcels[0].pid], "applicant is the owner of record (its only parcel in the county)", 0.78
    return [], "the record names no parcel or address", 0.0


def centroids(pids_by_county: dict[int, set[str]], cre: ParcelLookup, allp: AllParcels | None) -> dict[str, list[float]]:
    """lon/lat per parcel: the dataset's own, else fetched once from the state layer (cached)."""
    from fetch_real_tricounty_parcels import query

    cache: dict[str, list[float]] = json.loads(CENTROIDS.read_text()) if CENTROIDS.exists() else {}
    out: dict[str, list[float]] = {}
    for co, pids in pids_by_county.items():
        missing = []
        for pid in pids:
            if pid in cre.by_pid:
                p = cre.by_pid[pid]
                out[pid] = [round(p.lon, 6), round(p.lat, 6)]
            elif pid in cache:
                out[pid] = cache[pid]
            else:
                missing.append(pid)
        for i in range(0, len(missing), 50):
            chunk = missing[i:i + 50]
            # Query the IDs as the layer spells them (Martin and Indian River keep their dashes and dots);
            # answers are matched back on the normalized ID.
            spelled = {(allp.raw_id(p) if allp else None) or p for p in chunk}
            ids = ",".join("'" + r.replace("'", "''") + "'" for r in sorted(spelled))
            try:
                data = query({"where": f"CO_NO={co} AND PARCEL_ID IN ({ids})", "outFields": "PARCEL_ID",
                              "returnGeometry": "true", "outSR": "4326", "maxAllowableOffset": "0.0002", "f": "json"},
                             attempts=3, label="radar parcel positions")
            except Exception as exc:
                log(f"    positions for {len(chunk)} parcels unavailable: {exc}")
                continue
            for f in data.get("features") or []:
                pid = norm_parcel_id((f.get("attributes") or {}).get("PARCEL_ID"))
                c = _ring_centroid(f.get("geometry"))
                if pid and c:
                    cache[pid] = out[pid] = c
    CENTROIDS.write_text(json.dumps(cache, separators=(",", ":")))
    return out


# ---------------------------------------------------------------------------
# Run
# ---------------------------------------------------------------------------


def run(*, out: Path = WEB_DATA_DIR, publish: bool = True, fetch: bool = False) -> dict | None:
    WORK.mkdir(parents=True, exist_ok=True)
    today = dt.date.today()
    since = (today.replace(day=1) - dt.timedelta(days=LOOKBACK_MONTHS * 30.44)).replace(day=1)
    if fetch:
        log(f"Radar: agendas and cases since {since}")
        (WORK / "legistar.json").write_text(json.dumps(fetch_legistar(since)))
        (WORK / "mdc.json").write_text(json.dumps(fetch_mdc(today.year - 1)))
    if not (WORK / "legistar.json").exists() and not (WORK / "mdc.json").exists():
        log("Radar: nothing fetched yet (python pipeline/build_radar.py --fetch): skipped.")
        return None
    legistar = json.loads((WORK / "legistar.json").read_text()) if (WORK / "legistar.json").exists() else {}
    mdc = json.loads((WORK / "mdc.json").read_text()) if (WORK / "mdc.json").exists() else []
    cre = ParcelLookup.from_bundle(out)
    allp = AllParcels.load()
    log(f"Radar: {sum(len(v) for v in legistar.values()):,} agenda items, {len(mdc):,} Miami-Dade cases; "
        f"{'every parcel' if allp else 'only the dataset’s parcels'} to place them")

    items: list[dict] = []
    client = LG.Client(LEGISTAR_RAW, log=log)
    from_attachments = 0
    # ---- Agendas: one item per case (its readings and hearings together) ----
    for name, rows in legistar.items():
        gov, county, city = LG.CLIENTS.get(name, (name, None, None))
        cases = LG.group(name, [(m, kind, text) for m, kind, text in rows])
        for c in cases:
            blob = f"{c.title} {c.text}"
            acres = LG.acreage(blob)
            pids, how, conf = place(county, city, c.title, c.text, acres, allp, cre)
            if not pids:
                # The staff report, exhibits and maps usually carry the parcel IDs the body text leaves out.
                att = LG.attachment_texts(client, name, c.mids, fetch)
                if att:
                    pids, how2, conf2 = place(county, city, c.title, f"{c.text} {att}", acres or LG.acreage(att), allp, cre, ids_only=True)
                    if pids:
                        how, conf = f"{how2} (attached documents)", conf2
                        from_attachments += 1
            zc = LG.zoning_change(blob) if c.kind in ("rezoning", "land_use") else None
            last = c.latest
            items.append({
                "id": f"lg:{name}:{c.case or min(c.mids)}", "kind": c.kind, "label": LG.KIND_LABEL[c.kind],
                "gov": gov, "county": county, "body": None, "title": c.title[:400], "case": c.case,
                "from": zc[0] if zc else None, "to": zc[1] if zc else None, "acres": acres,
                "addr": (LG.addresses(blob) or [None])[0], "date": last.date, "status": _status(last.status), "url": last.url,
                "pids": pids, "how": how, "conf": conf,
                "steps": [[s.date, s.stage, _status(s.status), s.url] for s in sorted(c.steps, key=lambda s: s.date or "")],
            })
    # ---- Miami-Dade case records: one item per case (the layer repeats a case once per folio), and a
    # plat's filings (final plat, extension of time, correction) together under its tentative plat number ----
    by_case: dict[str, list[dict]] = defaultdict(list)
    for a in mdc:
        proc = clean_str(a.get("PROC_NUM"))
        if proc and (a.get("CASE_TYPE") or "") in MDC_CASES:
            by_case[proc].append(a)
    kept_mdc = 0
    plats: dict[str, dict] = {}
    for proc, rows in by_case.items():
        a = rows[0]
        kind, label = MDC_CASES[a["CASE_TYPE"]]
        pids = list(dict.fromkeys(p for p in (norm_parcel_id(r.get("FOLIO")) for r in rows) if p))
        if not pids:
            continue
        known = [allp.by_pid.get(p) if allp else None for p in pids]
        lot_sf = sum(p.lot_sf or 0 for p in known if p)
        if not any(p in cre.by_pid for p in pids) and all(p and p.use in SMALL_RESIDENTIAL for p in known) and lot_sf < 43560:
            continue  # a homeowner's case (a variance, a pool), not a development signal
        desc = clean_str(a.get("APPL_DESC"))
        if _WITHDRAWN.search(desc):
            continue  # withdrawn (most were refiled under the right application type, which is here too)
        kept_mdc += 1
        year, month = clean_str(a.get("APPL_YEAR")), clean_str(a.get("APPL_MONTH"))
        when = f"{year}-{int(month):02d}" if year and month.isdigit() else year or None
        desc = desc or clean_str(a.get("LOC_ADDR")) or label
        res = clean_str(a.get("LASTRESNO"))
        status = f"Resolution {res}" if res else "Filed"
        url = clean_str(a.get("APPL_LINK")) or None
        it = {
            "id": f"mdc:{proc}", "kind": kind, "label": label, "gov": "Miami-Dade County", "county": 23,
            "body": clean_str(a.get("BOARD")) or None, "title": desc, "case": proc, "from": None, "to": None,
            "acres": round(lot_sf / 43560, 2) if lot_sf else None, "addr": clean_str(a.get("LOC_ADDR")) or None,
            "date": when, "status": status, "url": url, "pids": pids, "how": "folio on the county's case record",
            "conf": 0.98, "steps": [[when, desc, status, url]],
            "_centroids": [r["_centroid"] for r in rows if r.get("_centroid")],
        }
        plat = _PLAT_NO.search(desc) if a["CASE_TYPE"] == "PL Plat Request" else None
        if not plat:
            items.append(it)
            continue
        key = f"T-{plat.group(1)}"
        if key not in plats:
            plats[key] = it
            continue
        p = plats[key]  # another filing on the same plat
        p["steps"] += it["steps"]
        p["pids"] = list(dict.fromkeys(p["pids"] + pids))
        p["_centroids"] += it["_centroids"]
        p["acres"] = max(p["acres"] or 0, it["acres"] or 0) or None
        p["addr"] = p["addr"] or it["addr"]
        if (when or "") >= (p["date"] or ""):
            p.update(title=desc, date=when, status=status, url=url, id=f"mdc:{proc}")
        p["case"] = key
    for p in plats.values():
        p["steps"].sort(key=lambda s: s[0] or "")
        if len(p["steps"]) > 1:
            p["id"] = f"mdc:{p['case']}"
        items.append(p)
    for it in items:
        if it["id"].startswith("mdc:") and len(it["steps"]) < 2:
            it["steps"] = []  # one filing: its date, status and link are the item's own

    # ---- Positions ----
    need: dict[int, set[str]] = defaultdict(set)
    for it in items:
        for pid in it["pids"]:
            need[it["county"]].add(pid)
    pos = centroids(need, cre, allp)
    for it in items:
        pts = [pos[p] for p in it["pids"] if p in pos] or it.pop("_centroids", None) or []
        it.pop("_centroids", None)
        it["lon"], it["lat"] = _middle(pts) if pts else (None, None)
        it["cre"] = [p for p in it["pids"] if p in cre.by_pid]

    # ---- Report ----
    per = defaultdict(Counter)
    for it in items:
        c = per[it["gov"]]
        c[it["kind"]] += 1
        c["placed"] += it["lon"] is not None
        c["on_dataset_parcels"] += bool(it["cre"])
    report = {
        "generated_at": dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat(),
        "since": since.isoformat(), "items": len(items), "placed": sum(1 for it in items if it["lon"] is not None),
        "on_dataset_parcels": sum(1 for it in items if it["cre"]), "per_government": {k: dict(v) for k, v in sorted(per.items())},
        "miami_dade_kept": kept_mdc, "placed_from_attachments": from_attachments,
    }
    (WORK / "items.json").write_text(json.dumps(items, indent=1))
    (WORK / "report.json").write_text(json.dumps(report, indent=2))
    parcel_radar: dict[str, list] = defaultdict(list)
    for it in items:
        for pid in it["cre"]:
            parcel_radar[pid].append({k: it[k] for k in ("id", "kind", "label", "date", "status", "from", "to", "conf", "gov")})
    (WORK / "parcel_radar.json").write_text(json.dumps(parcel_radar, separators=(",", ":")))
    log(f"  {len(items):,} items: {report['placed']:,} placed on a parcel, {report['on_dataset_parcels']:,} on the dataset's parcels")
    for gov, c in sorted(per.items()):
        log(f"    {gov:<26} " + "  ".join(f"{k} {v}" for k, v in sorted(c.items())))
    if publish:
        write_bundle(out, items, report)
    return report


def clear_bundle(out: Path) -> None:
    shutil.rmtree(out / "radar", ignore_errors=True)
    mf = out / "manifest.json"
    if mf.exists():
        m = json.loads(mf.read_text())
        if m.pop("radar", None) is not None:
            mf.write_text(json.dumps(m, separators=(",", ":")))


def write_bundle(out: Path, items: list[dict], report: dict) -> None:
    root = out / "radar"
    shutil.rmtree(root, ignore_errors=True)
    root.mkdir(parents=True)
    rows = [[it.get(f) if f != "pids" else it["cre"] for f in FIELDS] for it in sorted(items, key=lambda x: x.get("date") or "", reverse=True)]
    text = json.dumps({"fields": FIELDS, "rows": rows}, separators=(",", ":"), ensure_ascii=False)
    (root / "items.json").write_text(text, encoding="utf-8")
    mf = out / "manifest.json"
    manifest = json.loads(mf.read_text())
    manifest["pipeline_version"] = __version__
    govs = sorted({it["gov"] for it in items})
    manifest["radar"] = {
        "schema": "pa2-radar/1",
        "generated_at": report["generated_at"],
        "url": "radar/items.json", "bytes": len(text.encode("utf-8")),
        "since": report["since"], "items": report["items"], "placed": report["placed"],
        "kinds": KINDS,
        "governments": govs,
        "sources": {
            "legistar": {"label": "City and county commission agendas (Legistar)", "governments": [g for g, _c, _x in LG.CLIENTS.values() if g in govs]},
            "mdc": {"label": "Miami-Dade County land management cases (Regulatory and Economic Resources)"},
        },
    }
    mf.write_text(json.dumps(manifest, separators=(",", ":")))
    log(f"  published -> {root}: {len(rows):,} items, {len(text) / 1e6:.2f} MB")


def after_build(parcels: Path, out: Path) -> None:
    run(out=out)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", type=Path, default=WEB_DATA_DIR)
    ap.add_argument("--fetch", action="store_true", help="read the agendas and case records first")
    ap.add_argument("--fetch-parcels", action="store_true", help="download every parcel's ID, address and owner first (once)")
    ap.add_argument("--no-publish", action="store_true")
    ap.add_argument("--clear", action="store_true")
    args = ap.parse_args()
    if args.clear:
        clear_bundle(args.out)
        log(f"Removed the radar from {args.out}.")
        return 0
    if args.fetch_parcels:
        from pa2 import allparcels

        allparcels.fetch(log)
    run(out=args.out, publish=not args.no_publish, fetch=args.fetch)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
