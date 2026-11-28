#!/usr/bin/env python3
"""The full property record per parcel, for the property page: every field of the state tax-roll record,
every transfer on file, the FEMA flood zone and the distance to the coast.

The base data build fetches only the roll fields the map, lists and filters need (33 of the 122 the
Florida Statewide Cadastral service carries). This stage fetches the rest for the same parcels
(attributes only, no geometry) and publishes them next to the base bundle, the way the state-record,
debt and signal stages do, so the base bundle and its tiles are not rebuilt.

Inputs
  Florida Statewide Cadastral FeatureServer (every attribute), cached by --fetch in
    pipeline/raw/cadastral_full/<fingerprint>/
  pipeline/out/parcels.parquet; county sale histories (pipeline/raw/county_sales/); FEMA flood zones and
  the coastline (pipeline/raw/fema/, pipeline/raw/coastline/; cached by the signals stage)

    python pipeline/build_records.py --fetch    # download the full records (cached, resumable), then publish
    python pipeline/build_records.py            # publish from the cache
    python pipeline/build_records.py --clear    # remove the published records

Outputs
  web/public/data/records/<shard>.json   per parcel: the roll fields it has, its transfers, flood zone, coast
  manifest.json "records"                field list, sources and dates
"""

from __future__ import annotations

import argparse
import datetime as dt
import gzip
import hashlib
import json
import shutil
import sys
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from pa2 import __version__  # noqa: E402
from pa2.arcgis import QueryFailed  # noqa: E402
from pa2.config import COUNTIES, OUT_DIR, RAW_DIR, WEB_DATA_DIR  # noqa: E402
from pa2.util import fnv1a32, norm_parcel_id  # noqa: E402

PARCELS = OUT_DIR / "parcels.parquet"
CACHE_ROOT = RAW_DIR / "cadastral_full"
WINDOW = 25_000  # OBJECTIDs per window, as the base build
PAGE = 2000  # the service's maxRecordCount
MIN_PAGE = 250
THREADS = 4

# Roll fields published here, in the order the property page lists them. The base bundle already
# carries the rest (value, land value, areas, years built, owner, site address, legal description).
# Field names are the service's (cut to 10 characters); the 2026 NAL user's guide defines each one.
ROLL_FIELDS = [
    # Assessment
    "PA_UC", "SPASS_CD", "JV_CHNG", "JV_CHNG_CD", "AV_SD", "TV_SD", "TV_NSD", "SPEC_FEAT_", "NCONST_VAL", "DEL_VAL",
    # Values by classification (only the parts that apply)
    "JV_HMSTD", "AV_HMSTD", "JV_NON_HMS", "AV_NON_HMS", "JV_RESD_NO", "AV_RESD_NO", "JV_CLASS_U", "AV_CLASS_U",
    "JV_H2O_REC", "AV_H2O_REC", "JV_CONSRV_", "AV_CONSRV_", "JV_HIST_CO", "AV_HIST_CO", "JV_HIST_SI", "AV_HIST_SI",
    "JV_WRKNG_W", "AV_WRKNG_W",
    # Building and land
    "IMP_QUAL", "CONST_CLAS", "DT_LAST_IN", "LND_UNTS_C", "NO_LND_UNT", "PAR_SPLT", "DISTR_CD", "DISTR_YR",
    # The roll's two latest transfers, with their recording details
    "SALE_YR1", "SALE_MO1", "SALE_PRC1", "QUAL_CD1", "VI_CD1", "M_PAR_SAL1", "OR_BOOK1", "OR_PAGE1", "CLERK_NO1", "S_CHNG_CD1",
    "SALE_YR2", "SALE_MO2", "SALE_PRC2", "QUAL_CD2", "VI_CD2", "M_PAR_SAL2", "OR_BOOK2", "OR_PAGE2", "CLERK_NO2", "S_CHNG_CD2",
    # Owner
    "OWN_STATE_", "FIDU_NAME", "FIDU_ADDR1", "FIDU_ADDR2", "FIDU_CITY", "FIDU_STATE", "FIDU_ZIPCD", "FIDU_CD",
    "APP_STAT", "CO_APP_STA",
    # Location ("TRS": township, range and section in one)
    "PHY_ADDR2", "TRS", "CENSUS_BK", "MKT_AR", "NBRHD_CD", "TAX_AUTH_C", "PUBLIC_LND",
    # Homestead portability (only in the year a difference transfers)
    "ASS_TRNSFR", "PREV_HMSTD", "ASS_DIF_TR", "CONO_PRV_H", "PARCEL_ID_", "YR_VAL_TRN",
    # Identifiers and notes
    "ALT_KEY", "PARCELNO", "SPC_CIR_CD", "SPC_CIR_YR", "SPC_CIR_TX",
]
# Left out: the Department's processing fields (roll sequence, submission and map IDs, the state parcel
# ID, statistical strata and value groups), the roll type (always "R") and the assessment year (one per
# roll: in the manifest).
FIELD_INDEX = {f: i for i, f in enumerate(ROLL_FIELDS)}
# Values that usually repeat another one: published only when they differ (a bit marks "same as").
SAME_AS = {"AV_SD": "JV", "TV_SD": "AV_SD", "TV_NSD": "AV_NSD", "JV_RESD_NO": "JV", "AV_RESD_NO": "AV_NSD",
           "JV_NON_HMS": "JV", "AV_NON_HMS": "AV_NSD"}
SAME_FIELDS = list(SAME_AS)
# Zero means something here (taxable value $0: fully exempt), so it is kept.
KEEP_ZERO = {"AV_SD", "TV_SD", "TV_NSD"}
# Values that mean "none" in the roll: blank, zero, and an unknown inspection date.
_EMPTY = {"", "0", "00", "000", "0000", "00000"}


def log(msg: str) -> None:
    print(msg, flush=True)


# ---------------------------------------------------------------------------
# Fetch (attributes only, every field)
# ---------------------------------------------------------------------------


def _gz_read(path: Path) -> list[dict]:
    return json.loads(gzip.decompress(path.read_bytes()))


def _gz_write(path: Path, rows: list[dict]) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_bytes(gzip.compress(json.dumps(rows, separators=(",", ":")).encode(), mtime=0))
    tmp.replace(path)


def fetch_window(co: int, lo: int, hi: int, clause: str, cache: Path) -> tuple[int, str]:
    """Every matching record with lo <= OBJECTID < hi, all fields, no geometry (cached per window)."""
    from fetch_real_tricounty_parcels import query

    path = cache / f"{co}_{lo}_{hi}.json.gz"
    if path.exists():
        return len(_gz_read(path)), "cache"
    label = f"{COUNTIES[co].name} {lo:,}-{hi - 1:,}"
    rows: list[dict] = []
    offset, size = 0, PAGE
    while True:
        params = {
            "where": f"CO_NO={co} AND OBJECTID>={lo} AND OBJECTID<{hi} AND {clause}",
            "outFields": "*", "returnGeometry": "false", "orderByFields": "OBJECTID",
            "resultOffset": str(offset), "resultRecordCount": str(size), "f": "json",
        }
        try:
            data = query(params, attempts=2 if size > MIN_PAGE else 7, label=label)
        except QueryFailed:
            if size <= MIN_PAGE:
                raise
            size = max(MIN_PAGE, size // 2)
            continue
        page = [f.get("attributes") or {} for f in data.get("features") or []]
        rows.extend(page)
        if not page or (len(page) < size and not data.get("exceededTransferLimit")):
            break
        offset += len(page)
    _gz_write(path, rows)
    return len(rows), "fetched"


def fetch(codes: list[str]) -> Path:
    from fetch_real_tricounty_parcels import code_clause, county_extent

    clause = code_clause(codes)
    cache = CACHE_ROOT / hashlib.sha1(f"{clause}|all-fields".encode()).hexdigest()[:10]
    cache.mkdir(parents=True, exist_ok=True)
    (cache / "meta.json").write_text(json.dumps({"codes": codes, "clause": clause}, indent=1))
    log(f"Full roll records: every field, no geometry -> {cache.relative_to(RAW_DIR.parent)}")
    jobs = []
    for co in COUNTIES:
        n, lo, hi = county_extent(co)
        jobs += [(co, a, min(a + WINDOW, hi + 1)) for a in range(lo, hi + 1, WINDOW)]
        log(f"  {COUNTIES[co].name}: {n:,} parcels statewide-listed, OBJECTID {lo:,}-{hi:,}")
    t0, done, got, fetched = time.time(), 0, 0, 0
    with ThreadPoolExecutor(THREADS) as pool:
        futs = {pool.submit(fetch_window, co, a, b, clause, cache): (co, a, b) for co, a, b in jobs}
        for fut in as_completed(futs):
            n, how = fut.result()
            done += 1
            got += n
            fetched += how == "fetched"
            if done % 10 == 0 or done == len(jobs):
                log(f"  {done}/{len(jobs)} windows, {got:,} records ({fetched} downloaded, {time.time() - t0:.0f}s)")
    return cache


def latest_cache() -> Path | None:
    dirs = [d for d in CACHE_ROOT.glob("*") if d.is_dir() and any(d.glob("*.json.gz"))]
    return max(dirs, key=lambda d: d.stat().st_mtime) if dirs else None


# ---------------------------------------------------------------------------
# Joined: per parcel
# ---------------------------------------------------------------------------


def clean(v, keep_zero: bool = False):
    """A roll value as published: None for blanks (and zeros, unless they mean something), ints for whole
    numbers, trimmed text."""
    if v is None:
        return None
    if isinstance(v, float):
        if v != v or (v == 0 and not keep_zero):
            return None
        return int(v) if v.is_integer() else round(v, 4)
    if isinstance(v, int):
        return v if (v or keep_zero) else None
    s = str(v).strip()
    return None if s.upper() in _EMPTY or s.upper() in ("NONE", "NULL") else s


def encode(a: dict, pid: str) -> list | None:
    """One parcel's roll fields as [presence mask (hex), same-as bits, values...]: no field names repeated."""
    vals: dict[str, object] = {}
    for f in ROLL_FIELDS:
        if f == "TRS":
            parts = [clean(a.get(k)) for k in ("TWN", "RNG", "SEC")]
            v = " ".join(f"{p}{x}" for p, x in zip(("T", "R", "S"), parts) if x is not None) or None
        elif f == "PARCELNO":
            v = clean(a.get(f))
            v = None if v is None or norm_parcel_id(v) == pid else v
        else:
            v = clean(a.get(f), f in KEEP_ZERO)
        if v is not None:
            vals[f] = v
    ref = {"JV": clean(a.get("JV"), True), "AV_NSD": clean(a.get("AV_NSD"), True)}
    full = {**ref, **vals}
    same = 0
    for bit, f in enumerate(SAME_FIELDS):
        target = full.get(SAME_AS[f])
        if f in vals and target is not None and vals[f] == target:
            same |= 1 << bit
    for bit, f in enumerate(SAME_FIELDS):
        if same >> bit & 1:
            del vals[f]
    if not vals and not same:
        return None
    mask = 0
    out: list = []
    for i, f in enumerate(ROLL_FIELDS):
        if f in vals:
            mask |= 1 << i
            out.append(vals[f])
    width = (len(ROLL_FIELDS) + 3) // 4
    return [format(mask, f"0{width}x")[::-1], same, *out]


def roll_records(cache: Path, pids: set[str]) -> tuple[dict[str, list], dict]:
    """{pid: encoded roll fields} from the cached windows, and what the cache held."""
    out: dict[str, list] = {}
    years: dict[int, int] = defaultdict(int)
    n = 0
    for path in sorted(cache.glob("*.json.gz")):
        for a in _gz_read(path):
            n += 1
            pid = norm_parcel_id(a.get("PARCEL_ID"))
            if pid not in pids:
                continue
            enc = encode(a, pid)
            if enc:
                out[pid] = enc
            y = clean(a.get("ASMNT_YR"))
            if isinstance(y, int):
                years[y] += 1
    pulled = dt.datetime.fromtimestamp(max(p.stat().st_mtime for p in cache.glob("*.json.gz"))).date().isoformat()
    return out, {"records": n, "matched": len(out), "years": dict(years), "pulled": pulled}


def run(*, parcels: Path = PARCELS, out: Path = WEB_DATA_DIR, publish: bool = True, fetch_first: bool = False) -> dict | None:
    import build_signals as BS

    gdf = BS.load_parcels(parcels)
    pids = set(gdf["parcel_id"])
    if fetch_first:
        import pandas as pd

        codes = sorted({str(c).zfill(3) for c in pd.read_parquet(parcels, columns=["use_code"])["use_code"].dropna()})
        fetch(codes)
    cache = latest_cache()
    log(f"Property records: {parcels}")
    roll, roll_meta = roll_records(cache, pids) if cache else ({}, {})
    if cache:
        log(f"  roll: {roll_meta['matched']:,} of {len(pids):,} parcels found in {roll_meta['records']:,} cached records")
    else:
        log("  no full roll records fetched yet (python pipeline/build_records.py --fetch): roll fields skipped")
    sales, sale_sources = BS.sale_histories(gdf)
    flood, fema_sources = BS.flood_zones(gdf)
    coast, coast_source = BS.coast_distance(gdf)

    labels = sorted({s.source for v in sales.values() for s in v})
    label_ix = {s: i for i, s in enumerate(labels)}
    rows: dict[str, list] = {}
    for pid in pids:
        transfers = sorted({(s.year, s.month, s.price, s.qual or "", label_ix[s.source]) for s in sales.get(pid, [])},
                           key=lambda t: (t[0], t[1]), reverse=True)
        f = flood.get(pid)
        if f and not f["zone"] and f["sfha"] < 0.005 and f["v"] < 0.005:
            fz = f["centre"] or ""
        else:
            fz = [f["zone"] or "", round(f["sfha"], 2), f["centre"] or "", round(f["v"], 2)] if f else None
        miles = coast.get(pid)
        row = [roll.get(pid) or 0, [list(t) for t in transfers], fz, round(float(miles), 2) if miles is not None else None]
        if row[0] or row[1] or fz or miles is not None:
            rows[pid] = row
    report = {
        "generated_at": dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat(),
        "parcels": len(rows),
        "sources": {
            "roll": {"label": "Florida Statewide Cadastral (Department of Revenue tax roll)",
                     "as_of": str(max(roll_meta["years"], key=roll_meta["years"].get)) if roll_meta.get("years") else None,
                     "pulled": roll_meta.get("pulled"), "parcels": roll_meta.get("matched", 0)},
            "sales": {"label": "County property appraiser sale records", "per_county": sale_sources},
            "fema": {"label": "FEMA National Flood Hazard Layer", "per_county": fema_sources},
            "coastline": {"label": "U.S. Census TIGER/Line coastline", **(coast_source or {})},
        },
        "sale_sources": labels,
    }
    log(f"  {len(rows):,} parcel records: roll {len(roll):,}, transfers {sum(1 for p in pids if sales.get(p)):,}, "
        f"flood {len(flood):,}, coast {len(coast):,}")
    if publish:
        write_bundle(out, rows, report)
    return report


def _dump(path: Path, obj) -> int:
    text = json.dumps(obj, separators=(",", ":"), ensure_ascii=False)
    path.write_text(text, encoding="utf-8")
    return len(text.encode("utf-8"))


def clear_bundle(out: Path) -> None:
    shutil.rmtree(out / "records", ignore_errors=True)
    mf = out / "manifest.json"
    if mf.exists():
        m = json.loads(mf.read_text())
        if m.pop("records", None) is not None:
            mf.write_text(json.dumps(m, separators=(",", ":")))


def write_bundle(out: Path, rows: dict[str, list], report: dict) -> None:
    mf = out / "manifest.json"
    manifest = json.loads(mf.read_text())
    shard_hex = int(manifest.get("details", {}).get("shard_hex", 2))
    root = out / "records"
    shutil.rmtree(root, ignore_errors=True)
    root.mkdir(parents=True)
    shards: dict[str, dict] = defaultdict(dict)
    for pid, row in rows.items():
        shards[fnv1a32(pid)[:shard_hex]][pid] = row
    size = sum(_dump(root / f"{s}.json", {"rows": r}) for s, r in shards.items())
    manifest["pipeline_version"] = __version__
    manifest["records"] = {
        "schema": "pa2-records/1",
        "generated_at": report["generated_at"],
        "url": "records/{shard}.json", "shard_hex": shard_hex, "hash": "fnv1a32(parcel_id)",
        # Each row: [roll, transfers [[year, month, price, qualification, source index]], flood, miles to coast].
        # roll: [presence mask: hex digits, lowest field first, 4 fields a digit; same-as bits (same_as
        # fields in order, a set bit = equal to its reference); then the present fields' values in field
        # order], or 0 when the parcel has none. flood: the zone at the lot's center alone, or [main 1%
        # zone, share of the lot in it, zone at the center, share in V zones].
        "row": ["roll", "sales", "flood", "coast"],
        "fields": ROLL_FIELDS,
        "same_as": SAME_AS,
        "assessment_year": report["sources"]["roll"].get("as_of"),
        "sale_sources": report["sale_sources"],
        "sources": report["sources"],
        "parcels": report["parcels"],
    }
    mf.write_text(json.dumps(manifest, separators=(",", ":")))
    log(f"  published -> {root}: {len(shards)} shards, {size / 1e6:.1f} MB")


def after_build(parcels: Path, out: Path) -> None:
    run(parcels=parcels, out=out)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--parcels", type=Path, default=PARCELS)
    ap.add_argument("--out", type=Path, default=WEB_DATA_DIR)
    ap.add_argument("--fetch", action="store_true", help="download every roll field first (cached, resumable)")
    ap.add_argument("--no-publish", action="store_true")
    ap.add_argument("--clear", action="store_true")
    args = ap.parse_args()
    if args.clear:
        clear_bundle(args.out)
        log(f"Removed the property records from {args.out}.")
        return 0
    if not args.parcels.exists():
        log(f"No joined parcel table at {args.parcels}: run the data build first.")
        return 1
    run(parcels=args.parcels, out=args.out, publish=not args.no_publish, fetch_first=args.fetch)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
