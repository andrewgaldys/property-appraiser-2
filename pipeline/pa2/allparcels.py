"""Every parcel in the bundle's counties (all uses, not only the commercial ones the map shows): ID,
site address, owner, use code and lot area, from the Florida Statewide Cadastral service, attributes
only. Used to place records that name a parcel outside the dataset (a rezoning of farmland, a county
buying a vacant lot), and positions are fetched afterwards only for the parcels that matched.
"""

from __future__ import annotations

import gzip
import json
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from pathlib import Path

from .address import Address, norm_place, parse_address
from .arcgis import QueryFailed
from .config import COUNTIES, RAW_DIR
from .util import clean_str, norm_parcel_id

CACHE = RAW_DIR / "cadastral_all"
FIELDS = ["PARCEL_ID", "PHY_ADDR1", "PHY_CITY", "PHY_ZIPCD", "OWN_NAME", "DOR_UC", "LND_SQFOOT"]
WINDOW = 25_000
PAGE = 2000
MIN_PAGE = 250
THREADS = 4


def _gz_read(path: Path) -> list:
    return json.loads(gzip.decompress(path.read_bytes()))


def _gz_write(path: Path, rows: list) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_bytes(gzip.compress(json.dumps(rows, separators=(",", ":")).encode(), mtime=0))
    tmp.replace(path)


def _window(co: int, lo: int, hi: int) -> tuple[int, str]:
    from fetch_real_tricounty_parcels import query

    path = CACHE / f"{co}_{lo}_{hi}.json.gz"
    if path.exists():
        return len(_gz_read(path)), "cache"
    rows: list[list] = []
    offset, size = 0, PAGE
    while True:
        params = {
            "where": f"CO_NO={co} AND OBJECTID>={lo} AND OBJECTID<{hi}",
            "outFields": ",".join(FIELDS), "returnGeometry": "false", "orderByFields": "OBJECTID",
            "resultOffset": str(offset), "resultRecordCount": str(size), "f": "json",
        }
        try:
            data = query(params, attempts=2 if size > MIN_PAGE else 7, label=f"{COUNTIES[co].name} {lo:,}")
        except QueryFailed:
            if size <= MIN_PAGE:
                raise
            size = max(MIN_PAGE, size // 2)
            continue
        page = [f.get("attributes") or {} for f in data.get("features") or []]
        rows += [[a.get(k) for k in FIELDS] for a in page]
        if not page or (len(page) < size and not data.get("exceededTransferLimit")):
            break
        offset += len(page)
    _gz_write(path, rows)
    return len(rows), "fetched"


def fetch(log=print) -> None:
    """Download (or resume) every parcel's attributes, county by county, in OBJECTID windows."""
    from fetch_real_tricounty_parcels import county_extent

    CACHE.mkdir(parents=True, exist_ok=True)
    jobs = []
    for co in COUNTIES:
        n, lo, hi = county_extent(co)
        jobs += [(co, a, min(a + WINDOW, hi + 1)) for a in range(lo, hi + 1, WINDOW)]
        log(f"  {COUNTIES[co].name}: {n:,} parcels")
    t0, done, got = time.time(), 0, 0
    with ThreadPoolExecutor(THREADS) as pool:
        futs = {pool.submit(_window, *j): j for j in jobs}
        for fut in as_completed(futs):
            n, _how = fut.result()
            done += 1
            got += n
            if done % 20 == 0 or done == len(jobs):
                log(f"  {done}/{len(jobs)} windows, {got:,} parcels ({time.time() - t0:.0f}s)")


@dataclass(slots=True)
class AnyParcel:
    pid: str
    county: int
    addr: str
    city: str
    zip: str
    owner: str
    use: str
    lot_sf: float | None


TABLE = CACHE / "all.parquet"


def _table():
    """Every cached parcel as one columnar table (built from the windows once, then read from parquet)."""
    import pandas as pd

    files = sorted(CACHE.glob("*.json.gz")) if CACHE.exists() else []
    if not files:
        return None
    newest = max(f.stat().st_mtime for f in files)
    if TABLE.exists() and TABLE.stat().st_mtime >= newest:
        df = pd.read_parquet(TABLE)
        if "raw" in df.columns:
            return df
    frames = []
    for f in files:
        rows = _gz_read(f)
        if rows:
            df = pd.DataFrame(rows, columns=FIELDS)
            df["county"] = int(f.name.split("_", 1)[0])
            frames.append(df)
    df = pd.concat(frames, ignore_index=True)
    s = lambda c: df[c].astype("string").fillna("").str.strip()  # noqa: E731
    out = pd.DataFrame({
        "pid": s("PARCEL_ID").str.upper().str.replace(r"\.0$", "", regex=True).str.replace(r"[^0-9A-Z]", "", regex=True),
        "raw": s("PARCEL_ID"),  # as the state layer spells it (dashes and all): what a query by ID needs
        "county": df["county"].astype("int16"),
        "addr": s("PHY_ADDR1"),
        "city": s("PHY_CITY").str.upper(),
        "zip": s("PHY_ZIPCD").str.slice(0, 5),
        "owner": s("OWN_NAME").str.upper(),
        "use": s("DOR_UC").str.zfill(3),
        "lot_sf": pd.to_numeric(df["LND_SQFOOT"], errors="coerce"),
    })
    out["num"] = pd.to_numeric(out["addr"].str.extract(r"^\s*(\d{1,6})\b", expand=False), errors="coerce").fillna(-1).astype("int64")
    # The owner key as pa2.sunbiz.light_key computes it (punctuation, "AND", a leading "THE").
    k = out["owner"].str.replace(r"[.,'\"`]", "", regex=True).str.replace(r"[^A-Z0-9& ]+", " ", regex=True)
    k = k.str.replace(r"\bAND\b", "&", regex=True).str.replace("&", " & ", regex=False).str.replace(r"\s+", " ", regex=True).str.strip()
    out["okey"] = k.str.replace(r"^THE ", "", regex=True)
    out = out[out["pid"] != ""].drop_duplicates("pid").reset_index(drop=True)
    for c in ("pid", "raw", "addr", "city", "zip", "owner", "use", "okey"):
        out[c] = out[c].astype("string[pyarrow]")
    out.to_parquet(TABLE, index=False)
    return out


class AllParcels:
    """Lookups over every cached parcel: by ID, by street address, by owner name (a columnar table:
    2.4 million parcels in a few hundred MB)."""

    def __init__(self, df):
        self.df = df
        self._pid = {p: i for i, p in enumerate(df["pid"].tolist())}
        self.by_pid = _ByPid(self)

    @classmethod
    def load(cls) -> "AllParcels | None":
        df = _table()
        return cls(df) if df is not None and len(df) else None

    def row(self, i: int) -> AnyParcel:
        r = self.df.iloc[i]
        lot = r["lot_sf"]
        return AnyParcel(str(r["pid"]), int(r["county"]), str(r["addr"]), norm_place(str(r["city"])), str(r["zip"]),
                         str(r["owner"]), str(r["use"]), float(lot) if lot == lot and lot else None)

    def at(self, county: int, addr: Address, zip_code: str = "", city: str = "") -> list[AnyParcel]:
        """Parcels at a street address in a county (narrowed by ZIP, then city, when that leaves some)."""
        if not addr.ok:
            return []
        df = self.df
        idx = df.index[(df["county"] == county) & (df["num"].isin(list(addr.numbers)))]
        hits = [self.row(i) for i in idx]
        hits = [p for p in hits if parse_address(p.addr).street == addr.street]
        for key, want in (("zip", zip_code), ("city", city)):
            if want and len(hits) > 1:
                narrowed = [p for p in hits if getattr(p, key) == want]
                if narrowed:
                    hits = narrowed
        return hits

    def raw_id(self, pid: str) -> str | None:
        """The parcel ID as the state layer spells it."""
        i = self._pid.get(pid)
        return str(self.df.iloc[i]["raw"]) if i is not None else None

    def owned_by(self, county: int, key: str) -> list[AnyParcel]:
        df = self.df
        idx = df.index[(df["county"] == county) & (df["okey"] == key)]
        return [self.row(i) for i in idx[:200]]


class _ByPid:
    """`allp.by_pid[pid]` / `pid in allp.by_pid` / `.get(pid)` over the table."""

    def __init__(self, ap: "AllParcels"):
        self.ap = ap

    def __contains__(self, pid: str) -> bool:
        return pid in self.ap._pid

    def __getitem__(self, pid: str) -> AnyParcel:
        return self.ap.row(self.ap._pid[pid])

    def get(self, pid: str, default=None):
        i = self.ap._pid.get(pid)
        return self.ap.row(i) if i is not None else default
