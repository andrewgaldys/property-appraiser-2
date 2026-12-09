"""Municipal agendas through the public Legistar Web API (Granicus), which many Florida counties and
cities run behind their agenda sites: https://webapi.legistar.com/v1/{client}/... (OData v3, no key for
the clients below).

Each agenda item ("matter") has a title, a type, a status, dates and a body text. Rezonings, land-use
plan amendments and public land purchases or sales are recognized from that text, and what it says
about the site is read from it: parcel IDs, street addresses, acreage, the case number, the zoning
districts it moves between and the applicant. Nothing is inferred beyond what the text states; the
build places an item on a parcel only when an ID, an address or the applicant as owner of record (with
the stated acreage agreeing) points to one.

Requests are spaced (about four a second) and each item's text is cached under pipeline/raw/legistar/.
"""

from __future__ import annotations

import gzip
import json
import re
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path

try:
    import certifi

    _SSL = ssl.create_default_context(cafile=certifi.where())
except ImportError:  # system Pythons usually have a CA bundle already
    _SSL = ssl.create_default_context()

API = "https://webapi.legistar.com/v1"
USER_AGENT = "pa2-pipeline/0.2"

# Legistar client -> (government, county code, city its addresses are in; None for a county).
CLIENTS: dict[str, tuple[str, int, str | None]] = {
    "doral": ("City of Doral", 23, "DORAL"),
    "coralgables": ("City of Coral Gables", 23, "CORAL GABLES"),
    "broward": ("Broward County", 16, None),
    "fortlauderdale": ("City of Fort Lauderdale", 16, "FORT LAUDERDALE"),
    "hollywoodfl": ("City of Hollywood", 16, "HOLLYWOOD"),
    "miramar": ("City of Miramar", 16, "MIRAMAR"),
    "pbc": ("Palm Beach County", 60, None),
    "delraybeach": ("City of Delray Beach", 60, "DELRAY BEACH"),
    "wellington": ("Village of Wellington", 60, "WELLINGTON"),
    "martin": ("Martin County", 53, None),
    "ircgov": ("Indian River County", 41, None),
}

# Server-side prefilter on the title (any of these), then the classifier below decides.
_PREFILTER = ["rezon", "zoning", "land use", "comprehensive plan", "purchase", "acqui", "real property", "eminent domain",
              "surplus", "conveyance", "donation"]

REZONING = re.compile(
    r"\brezon|zoning (?:map|atlas) (?:amendment|change)|change(?:s)? (?:of|in|to) (?:the )?zoning|zoning district (?:boundar|change|"
    r"classification)|district boundary change|official zoning map", re.I)
LAND_USE = re.compile(
    r"future land use (?:map|plan|element|designation|amendment)|land use (?:plan |map )?(?:map )?amendment|comprehensive plan "
    r"(?:map )?amendment|small[- ]scale (?:comprehensive|land use|plan)|large[- ]scale (?:comprehensive|land use|plan)|\bflum\b|"
    r"land use designation", re.I)
PURCHASE = re.compile(
    r"\b(?:purchas\w*|acqui\w*|donation of|accept(?:ing|ance of)? (?:the )?(?:donation|conveyance|deed))\b(?:\W+\w+){0,6}?\W+"
    r"(?:real property|real estate|land|parcels?|lots?|property|properties|right[- ]of[- ]way|acres?)\b|"
    r"\b(?:contract|agreement) for (?:the )?(?:sale and )?purchase\b|\beminent domain\b|\bcondemnation\b|"
    r"\bpurchased for (?:a )?public purpose", re.I)
SALE = re.compile(r"\bsurplus\b|\bdisposition of\b|\bsale of (?:the )?(?:county|city|village|town)[- ]owned|\bsell(?:ing)? "
                  r"(?:the )?(?:county|city|village|town)[- ]owned", re.I)
REAL = re.compile(r"real property|real estate|\bland\b|\bparcels?\b|\bacres?\b|\bproperty (?:located|at)\b|right[- ]of[- ]way|"
                  r"\bfolio\b|vacant lots?\b", re.I)
NOT_LAND = re.compile(r"\b(?:vehicles?|equipment|software|services|supplies|uniforms|lease|leasing|purchasing card|purchase "
                      r"orders?|fuel|chemicals?|trucks?|licen[cs]es?|insurance|easements?|bonds?|grant|grants|funds|funding|award "
                      r"of|loans?|down ?payment|purchase assistance|home-?arp|\bship\b|cdbg|first[- ]time homebuyers?)\b", re.I)
TEXT_ONLY = re.compile(r"text amendment|land development (?:code|regulations)|zoning (?:code|ordinance) amendment|"
                       r"\bULDR\b|zoning in progress", re.I)

KIND_LABEL = {"rezoning": "Rezoning", "land_use": "Land-use change", "public_purchase": "Public land purchase",
              "public_sale": "Public land sale"}


def classify(title: str) -> str | None:
    """What an agenda item is, from its title: a rezoning, a land-use plan change, or the government buying
    or selling real property. None for anything else (code text amendments, equipment purchases, grants...)."""
    t = " ".join(title.split())
    sited = bool(zoning_change(t)) or bool(addresses(t))
    if TEXT_ONLY.search(t) and not sited:
        return None  # an amendment to the code's text, not a change for a site
    if REZONING.search(t):
        return "rezoning"
    if LAND_USE.search(t):
        return "land_use"
    if NOT_LAND.search(t):
        return None
    if SALE.search(t) and REAL.search(t):
        return "public_sale"
    if PURCHASE.search(t):
        return "public_purchase"
    return None


# ---- What the text says about the site ----------------------------------------------------------

_ID_PATTERNS = {
    23: re.compile(r"\b\d{2}-\d{4}-\d{3}-\d{4}\b"),
    60: re.compile(r"\b\d{2}-\d{2}-\d{2}-\d{2}-\d{2}-\d{3}-\d{4}\b"),
    53: re.compile(r"\b\d{2}-\d{2}-\d{2}-\d{3}-\d{3}-\d{5}-\d\b"),
    41: re.compile(r"\b\d{2}-\d{2}-\d{2}-\d{5}-\d{4}-\d{5}(?:\.\d)?\b"),
}
_ID_CONTEXT = re.compile(r"(?:folio|parcel(?:\s+(?:id|identification|control))?(?:\s+(?:number|no\.?|#))?|\bpcn|\bpin)s?"
                         r"[\s#:.,()]*((?:\d[\d -]{8,26}\d))", re.I)
_ADDRESS = re.compile(
    r"(?<![\d$,.\-/])\b(?!\d{3}-\d{4}\b)(\d{1,6}(?:\s*[-–&]\s*\d{1,6})?)\s+"
    r"(?!(?:of|per|and|or|to|the|miles?|feet|ft|acres?|units?|parcels?|lots?|percent|days?|years?|stories|story)\b)"
    r"((?:[NSEW]{1,2}\.?\s+)?(?:(?!(?:of|and|or|per|the|to)\b)[A-Za-z0-9'.]+\s+){0,4}?"
    r"(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Drive|Dr|Way|Court|Ct|Terrace|Ter|Place|Pl|Lane|Ln|Highway|Hwy|"
    r"Trail|Trl|Parkway|Pkwy|Circle|Cir|Causeway|Cswy)\b\.?(?:\s+[NSEW]{1,2}\b)?)", re.I)
_ACRES = re.compile(r"(?:±|\+/-|\bapproximately\b|\bapprox\.?)?\s*(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\.\d+)\s*(?:\+/-\s*|±\s*)?"
                    r"(?:net\s+|gross\s+)?acres?\b", re.I)
_CASE = [
    re.compile(r"\b((?:comprehensive plan amendment|cpa|small[- ]scale amendment|ordinance|resolution|petition)\s*(?:no\.?|number|#)?\s*"
               r"\d{2,4}-\d{1,5}[A-Z]?)\b", re.I),
    re.compile(r"\b(?:case|application|petition|file|project)\s*(?:no\.?|number|#)\s*[:.]?\s*([A-Z]{1,8}[-‐]?[A-Z0-9]{0,3}\d{2,4}[-‐]?\d{0,6}"
               r"(?:[-‐][A-Z0-9]{1,6})?)", re.I),
    re.compile(r"\(([A-Z]\d{3}-\d{3}(?:-[A-Z0-9]+)?)\)"),
    re.compile(r"\b([A-Z]{2,6}-[A-Z]?\d{4,6}(?:-[A-Z0-9]{1,4})?)\b"),
]
_FROM_TO = re.compile(r"\bfrom\s+(?:the\s+)?(?:current\s+|existing\s+)?(.{2,140}?)\s+to\s+(?:the\s+)?(.{2,140}?)(?:;|\.(?:\s|$)|$|,|\s+(?:for|on|located|at|in|within)\s)",
                      re.I | re.S)
_ZCODE = re.compile(r"\(([A-Z][A-Za-z0-9-]{0,14})\)|\b([A-Z]{1,6}\d{0,3}(?:-[A-Z0-9]{1,6}){1,3}[a-z]?|PUD|PDD|RPUD|CPUD|MXD|MUPD|CF|CC|AG|"
                    r"[A-Z]{1,3}-\d{1,3}[A-Z]?)\b")
_APPLICANT = [
    re.compile(r"^(.{3,90}?)(?:’|')s?\s+(?:request|application|petition)\b", re.I),
    re.compile(r"^(.{3,90}?),?\s+(?:rezoning|request|application|petition)\b", re.I),
    re.compile(r"\bon behalf of\s+(.{3,90}?)(?:,|\s+for\b|\s+to\b|\s+\(|\.\s)", re.I),
    re.compile(r"\b(?:request(?:ed)?|submitted|filed) by\s+(.{3,90}?)(?:,|\s+for\b|\s+to\b|\s+\(|\.\s)", re.I),
]


def parcel_ids(text: str, county: int) -> list[str]:
    out: list[str] = []
    pat = _ID_PATTERNS.get(county)
    if pat:
        out += pat.findall(text)
    out += [m.group(1) for m in _ID_CONTEXT.finditer(text)]
    return list(dict.fromkeys(out))[:12]


_ROUTE_ADDRESS = re.compile(
    r"(?<![\d$,.\-/])\b(\d{1,6})\s+((?:[NSEW]{1,2}\.?\s+)?(?:U\.?\s?S\.?\s*(?:Highway|Hwy|Route)?|State\s+(?:Road|Rd|Highway|Hwy)|"
    r"S\.?\s?R\.?|County\s+(?:Road|Rd)|C\.?\s?R\.?)\s*[-#]?\s*\d{1,4}[A-Z]?)\b", re.I)


def addresses(text: str) -> list[str]:
    out = [f"{n} {s}" for n, s in _ROUTE_ADDRESS.findall(text)]
    out += [f"{n} {s}" for n, s in _ADDRESS.findall(text)]
    return list(dict.fromkeys(" ".join(a.split()) for a in out))[:12]


_SITE_CUE = re.compile(r"(?:located (?:at|on)|property (?:at|located)|subject (?:property|site)|site (?:at|is)|known as|"
                       r"address(?:es)?(?: of| is)?|premises at|parcel at|lots? at)\W{0,4}", re.I)


def site_addresses(title: str, text: str) -> list[str]:
    """Addresses that name the site, most trustworthy first: in the title; right after "located at",
    "property at", "subject property"...; otherwise the text's only address. Others in a body (an
    attorney's office, a meeting place) are left out."""
    out = addresses(title)
    for m in _SITE_CUE.finditer(text):
        out += addresses(text[m.end(): m.end() + 140])[:2]
    if not out:
        rest = addresses(text)
        # One distinct house number and street (a range or "and 537 ..." counts as more than one).
        if len({" ".join(a.split()[:2]) for a in rest}) == 1:
            out = rest[:1]
    return list(dict.fromkeys(out))[:8]


def acreage(text: str) -> float | None:
    m = _ACRES.search(text)
    if not m:
        return None
    try:
        v = float(m.group(1).replace(",", ""))
    except ValueError:
        return None
    return v if 0 < v < 100_000 else None


def case_number(text: str) -> str | None:
    for pat in _CASE:
        m = pat.search(text)
        if m:
            c = " ".join(m.group(1).replace("‐", "-").split())
            return re.sub(r"\s*(?:no\.?|number|#)\s*", " ", c, flags=re.I).strip().upper() if " " in c else c
    return None


def _codes(part: str) -> list[str]:
    out = []
    for a, b in _ZCODE.findall(part):
        c = a or b
        if c and not c.isdigit() and c not in out:
            out.append(c)
    return out


def _phrase(part: str) -> str:
    p = re.split(r",|\(|\bdistrict\b|\bdesignation\b|\bcategory\b|\bzoning\b", part, maxsplit=1, flags=re.I)[0]
    p = " ".join(p.split()).strip(" ;:-")
    return p if 2 <= len(p) <= 60 and not re.search(r"\d{3,}|\b(?:the city|the county|section|chapter|article)\b", p, re.I) else ""


def zoning_change(text: str) -> tuple[str, str] | None:
    """('A-1', 'RS-3') from '... from A-1, Agricultural District to RS-3, Single-Family Residential ...';
    the designations' names when no district codes are given ('Low Medium Residential', 'Commercial')."""
    for m in _FROM_TO.finditer(text):
        a, b = _codes(m.group(1)), _codes(m.group(2))
        if a and b:
            return " + ".join(a[:3]), " + ".join(b[:3])
        pa, pb = _phrase(m.group(1)), _phrase(m.group(2))
        if pa and pb and re.search(r"zon|land use|residential|commercial|industrial|agricultur|mixed|office|planned", m.group(0), re.I):
            return pa, pb
    return None


def applicant(title: str, body: str) -> str | None:
    for i, pat in enumerate(_APPLICANT):
        src = title if i < 2 else body
        m = pat.search(" ".join(src.split()))
        if m:
            name = m.group(1).strip(" ,.;:-")
            if 3 <= len(name) <= 90 and not re.match(r"^(?:a|an|the|motion|ordinance|resolution|public hearing|quasi)", name, re.I):
                return name
    return None


# ---- API -----------------------------------------------------------------------------------------


class Client:
    """Spaced, retried GETs to the Legistar API; item texts cached on disk."""

    def __init__(self, cache: Path, interval: float = 0.25, log=print):
        self.cache = cache
        self.interval = interval
        self.log = log
        self._last = 0.0
        self.requests = 0

    def get(self, client: str, path: str, params: dict | None = None):
        url = f"{API}/{client}/{path}" + (f"?{urllib.parse.urlencode(params)}" if params else "")
        for attempt in range(5):
            wait = self._last + self.interval - time.monotonic()
            if wait > 0:
                time.sleep(wait)
            self._last = time.monotonic()
            try:
                req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
                with urllib.request.urlopen(req, timeout=90, context=_SSL) as r:
                    self.requests += 1
                    return json.loads(r.read())
            except urllib.error.HTTPError as exc:
                if exc.code in (429, 500, 502, 503, 504) and attempt < 4:
                    time.sleep(5 * 2 ** attempt)
                    continue
                raise
            except (urllib.error.URLError, TimeoutError, ConnectionError):
                if attempt < 4:
                    time.sleep(5 * 2 ** attempt)
                    continue
                raise
        return None

    def download(self, url: str, max_bytes: int) -> bytes | None:
        """A file (an attachment), spaced like the API calls; None past `max_bytes` or on an error."""
        wait = self._last + self.interval - time.monotonic()
        if wait > 0:
            time.sleep(wait)
        self._last = time.monotonic()
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=120, context=_SSL) as r:
                size = int(r.headers.get("Content-Length") or 0)
                if size > max_bytes:
                    return None
                data = r.read(max_bytes + 1)
                self.requests += 1
                return data if len(data) <= max_bytes else None
        except (urllib.error.URLError, TimeoutError, ConnectionError, ValueError):
            return None

    def matters(self, client: str, since: date) -> list[dict]:
        """Agenda items introduced since `since` whose title mentions land, zoning or a purchase."""
        flt = "(" + " or ".join(f"substringof('{k}',MatterTitle)" for k in _PREFILTER) + f") and MatterIntroDate ge datetime'{since.isoformat()}'"
        out: list[dict] = []
        skip = 0
        while True:
            page = self.get(client, "matters", {"$filter": flt, "$top": 1000, "$skip": skip}) or []
            out += page
            if len(page) < 1000:
                return out
            skip += 1000

    def text(self, client: str, matter: dict) -> str:
        """The item's body text (its latest version), cached by version."""
        mid = matter["MatterId"]
        path = self.cache / client / f"{mid}.json.gz"
        stamp = matter.get("MatterLastModifiedUtc") or ""
        if path.exists():
            cached = json.loads(gzip.decompress(path.read_bytes()))
            if cached.get("stamp") == stamp:
                return cached.get("text", "")
        text = ""
        try:
            versions = self.get(client, f"Matters/{mid}/Versions") or []
            if versions:
                key = max(versions, key=lambda v: int(v.get("Value") or 0) if str(v.get("Value") or "").isdigit() else 0)["Key"]
                body = self.get(client, f"Matters/{mid}/Texts/{key}") or {}
                text = " ".join((body.get("MatterTextPlain") or "").split())
        except urllib.error.HTTPError:
            text = ""
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(gzip.compress(json.dumps({"stamp": stamp, "text": text}).encode(), mtime=0))
        return text


ATTACH_HINT = re.compile(r"staff report|exhibit|location|map|legal|survey|application|ordinance|resolution|agreement|contract|"
                         r"deed|backup|aerial|site|memo|summary|report|appraisal", re.I)
_PDF_SCRIPT = (
    "import sys, fitz\n"
    "d = fitz.open(sys.argv[1])\n"
    "n = min(int(sys.argv[2]), d.page_count)\n"
    "sys.stdout.write('\\n'.join(d[i].get_text() for i in range(n)))\n"
)


def pdf_text(data: bytes, max_pages: int = 15) -> str:
    """The text of a PDF's first pages: PyMuPDF in this Python if it has it, else the system Python's,
    run isolated (-I) on a temporary copy."""
    try:
        try:
            import pymupdf as fitz  # type: ignore
        except ImportError:
            import fitz  # type: ignore
        doc = fitz.open(stream=data, filetype="pdf")
        return "\n".join(doc[i].get_text() for i in range(min(max_pages, doc.page_count)))
    except ImportError:
        pass
    except Exception:
        return ""
    import shutil
    import subprocess
    import tempfile

    exe = shutil.which("python3")
    if not exe:
        return ""
    with tempfile.TemporaryDirectory() as d:
        path = Path(d) / "attachment.pdf"
        path.write_bytes(data)
        try:
            r = subprocess.run([exe, "-I", "-c", _PDF_SCRIPT, str(path), str(max_pages)], capture_output=True, timeout=180)
        except (OSError, subprocess.TimeoutExpired):
            return ""
        return r.stdout.decode("utf-8", "replace") if r.returncode == 0 else ""


def attachment_texts(client: "Client", name: str, mids: list[int], fetch: bool, limit: int = 2, max_bytes: int = 15_000_000) -> str:
    """Text of up to `limit` location-bearing PDFs attached to an item's matters (newest matter first),
    from the cache, or downloaded when `fetch` is on."""
    out: list[str] = []
    for mid in sorted(set(mids), reverse=True):
        listing = client.cache / name / f"att-{mid}.json"
        if listing.exists():
            atts = json.loads(listing.read_text())
        elif fetch:
            try:
                atts = client.get(name, f"Matters/{mid}/Attachments") or []
            except Exception:
                atts = []
            listing.parent.mkdir(parents=True, exist_ok=True)
            listing.write_text(json.dumps([{k: a.get(k) for k in ("MatterAttachmentId", "MatterAttachmentName", "MatterAttachmentHyperlink")} for a in atts]))
        else:
            continue
        picks = [a for a in atts if ATTACH_HINT.search(a.get("MatterAttachmentName") or "") and str(a.get("MatterAttachmentHyperlink") or "").lower().endswith(".pdf")]
        for a in picks[:limit]:
            path = client.cache / name / "att" / f"{a['MatterAttachmentId']}.txt.gz"
            if path.exists():
                out.append(gzip.decompress(path.read_bytes()).decode("utf-8", "replace"))
                continue
            if not fetch:
                continue
            data = client.download(a["MatterAttachmentHyperlink"], max_bytes)
            text = " ".join(pdf_text(data).split()) if data else ""
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(gzip.compress(text.encode("utf-8"), mtime=0))
            out.append(text)
        if out:
            break
    return " ".join(out)


def detail_url(client: str, matter: dict) -> str:
    """The matter's page on the client's Legistar site. The site numbers its pages itself and answers the
    API's MatterId and MatterGuid with "Invalid parameters!", but its Gateway page takes the API's id
    and forwards to the matter's page (checked against each client's file numbers and titles)."""
    return f"https://{client}.legistar.com/Gateway.aspx?M=L&ID={matter['MatterId']}"


# ---- One item per case: an application's readings and hearings together --------------------------

_PREFIXES = re.compile(r"^(?:(?:public hearing|first reading|second reading|quasi[- ]judicial|motion to (?:enact|adopt|approve)|"
                       r"ordinance|resolution|consent|regular|new business|old business)\b[\s:,.-]*)+", re.I)


def title_key(title: str) -> str:
    t = re.sub(r"\s+", " ", title).strip()
    t = _PREFIXES.sub("", t)
    t = re.sub(r"\(commission district \d+\)", "", t, flags=re.I)
    t = re.sub(r"[^a-z0-9 ]", "", t.lower())
    return t[:120]


@dataclass
class Step:
    date: str | None
    stage: str
    status: str
    url: str


@dataclass
class AgendaCase:
    client: str
    kind: str
    title: str
    text: str
    steps: list[Step] = field(default_factory=list)
    case: str | None = None
    mids: list[int] = field(default_factory=list)

    @property
    def latest(self) -> Step:
        return max(self.steps, key=lambda s: s.date or "")


def _iso(v: str | None) -> str | None:
    return v[:10] if v else None


def group(client: str, matters: list[tuple[dict, str, str]]) -> list[AgendaCase]:
    """(matter, kind, text) -> one AgendaCase per case number, or per title when there is none."""
    by: dict[str, AgendaCase] = {}
    for m, kind, text in matters:
        title = " ".join((m.get("MatterTitle") or "").split())
        case = case_number(title) or case_number(text)
        key = f"case:{case}" if case else f"title:{title_key(title)}"
        step = Step(_iso(m.get("MatterAgendaDate")) or _iso(m.get("MatterPassedDate")) or _iso(m.get("MatterIntroDate")),
                    " ".join(str(m.get("MatterTypeName") or "").split()), " ".join(str(m.get("MatterStatusName") or "").split()),
                    detail_url(client, m))
        c = by.get(key)
        if c is None:
            by[key] = c = AgendaCase(client, kind, title, text, [step], case)
        else:
            c.steps.append(step)
            if (step.date or "") >= (c.latest.date or "") and len(text) >= len(c.text) // 2:
                c.title, c.text = title, text or c.text
        c.mids.append(int(m["MatterId"]))
    return list(by.values())
