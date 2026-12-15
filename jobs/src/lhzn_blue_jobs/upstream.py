"""Upstream archive counts over each dataset's whole record, cached by month, for series whose operator keeps an
archive that no nightly job refetches whole (the Northeast Shelf's buoys, fleet and current meters,
sources_registry.shelf and shelf_currents; the Sound's CO-OPS, USGS and IEM series, sources_registry.sound).

Each series' ``extra["upstream"]`` names the method and the server:

- ``erddap_times``: an ERDDAP tabledap dataset (``dataset``, and ``where``: equality constraints such as a station).
  Time-only queries; with ``columns``, a record is a row with a value in at least one of them (for a server that
  inserts an empty row at each gap); with ``count``, the server counts the day's records itself
  (``orderByCount("time/1day")`` over that column), so no times come back and the day hash is left out. With
  ``recent: "ndbc"``, the days inside NDBC's 45-day real-time file are counted on that file instead: the ERDDAP mirror
  can hold fewer records there until NDBC archives the month.
- ``cdip_times``: CDIP's THREDDS archive for one station: ``waveTime`` of the archived deployments
  (``<st>p1_historic.nc``) and of the current one (``<st>p1_rt.nc``), over OPeNDAP.
- ``coops_months``, ``usgs_months``, ``iem_months``: the Sound's shore stations and current meter and the shelf's
  reporting PORTS meters (CO-OPS data API: ``station``, ``product``; the PORTS meters' past months are first written
  from the shelf-currents pass, shelf_currents.write_upstream, and counted on CO-OPS when recounted), river gauges (USGS continuous values: ``usgs_id``, ``parameter``) and airports (IEM's
  ASOS archive: ``iem_id``). These read values with the jobs' own fetch code, a month per fetch (insitukit splits
  CO-OPS 6-minute windows at 30 days, so a 31-day month is two requests) or, for IEM, a whole year per request. A
  record is a time with at least one value, and the day hash is over the records' times and values
  (``ledger._row_hashes32``, the nightly audit's hash), so a changed value reads as a restatement when the month is
  counted again. An IEM record is an hour with a routine report (METAR report type 3, counted in the hour it is nearest
  as the jobs count it; specials are left out): the routine report is the schedule, so a day is complete at 24. USGS
  requests are paced SERVER_PACE_S apart: the API key allows 1,000 an hour, and the hourly jobs use it too.
- ``pass_months``: months written in this format by a whole-record fetch of our own (shelf_currents.write_upstream);
  folded like the others, never fetched here.

With ``distinct``, an ``erddap_times`` query asks for each record time once (``distinct()``): for datasets with one row
per depth.

Model and satellite archives (sources_registry.archives), where a record is a model cycle, an output time or a file:

- ``s3_cycles``: an S3 bucket listed with a delimiter, so each cycle is one common prefix (``prefix`` a template on
  ``{ym}`` or ``{ymd}``; ``per`` month or day; ``pattern`` a regex with groups ``d``, the YYYYMMDD day, and ``h``,
  the cycle hour).
- ``grid_times``: the whole time axis of one or more gridded datasets in one request each (``axes``: ERDDAP griddap
  ``dataset``s, or OPeNDAP ``url``, ``var`` and ``units``). With ``per_day``, a day counts once however many
  datasets or passes hold it.
- ``cmr_granules``: granules of one collection in NASA's Common Metadata Repository (``server``, ``collection``,
  a concept id), one CSV search per request unit with ``temporal`` over its days; ``pattern`` groups as for
  ``listing``, on each granule's name (Granule UR). A listed granule counts as held even when its file does not read.
- ``listing``: files or cycle folders named in a directory index or THREDDS catalog (``urls``, templates on
  ``{ymd}`` when ``per`` is day). ``pattern`` groups: ``d`` (a day, digits in any separators), ``h`` (a cycle hour),
  ``m`` (a YYYYMM month file, which counts one for each of its days); ``shift_days`` moves a file's day to the day
  it holds.

``per`` sets the request unit: ``month``, ``day`` or ``whole`` (the record in one request, read again each night
unless ``last`` fixes its end, then every HISTORIC_DAYS days). ``keep_days`` marks a server that keeps only its
last days: nothing older is asked for, and days it has dropped keep their earlier counts. ``last`` ends a record
that is no longer extended.

Each month from the dataset's first record (``first``) is one object, ``upstream/<src>/<ds>/<YYYY-MM>.json``:
``fetched`` (when), ``days`` (records per UTC day, zeros included), ``dh`` (a hash per day over its record times, when
times came back), ``modal_s`` (the most common spacing that month, seconds), ``via`` (which servers counted it) and
``win`` (the first day counted and the day after the last). ``upstream/<src>/<ds>/index.json`` lists each month's
``fetched``, so the fold reads only the months fetched since it last did. Only days that ended before the fetch count.

What a night fetches, one request at a time and PACE_S apart per server:

1. for every series, the months that overlap the last REFRESH_DAYS days;
2. then months never fetched (the first pass), a whole past year per request where none of it is held;
3. then one more month per series, the one fetched longest ago.

A run stops asking at RUN_REQUESTS requests or after RUN_SECONDS; the first pass resumes the next night. Requests,
seconds and bytes are logged per series and in total.

By hand, ``refetch`` counts chosen months of chosen series again whatever is held (``reliability --refetch``): a
reload from upstream. Each new count replaces the month's object and its ``index.json`` date, so the next fold reads
it, and a record whose time or value changed reads as restated or filled there. It keeps to each series' record
(``first`` to its end) and to the days a ``keep_days`` server still holds, and spends the same budget.
"""

from __future__ import annotations

import fnmatch
import hashlib
import io
import logging
import re
import time
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from urllib.parse import quote

import numpy as np
import pandas as pd

from . import ledger, outages
from .sources_registry import Source

log = logging.getLogger(__name__)

UTC = timezone.utc
ARCHIVE_METHODS = ("s3_cycles", "grid_times", "listing", "cmr_granules")
VALUE_METHODS = ("coops_months", "usgs_months", "iem_months")
NO_FETCH = ("pass_months",)  # months another job wrote; the fold reads them, refresh never fetches them
METHODS = ("erddap_times", "cdip_times", *ARCHIVE_METHODS, *VALUE_METHODS, *NO_FETCH)
REFRESH_DAYS = 45
RELIST_DAYS = 2  # a per-day source's last days, listed again each night
RUN_REQUESTS = 900
RUN_SECONDS = 18 * 60
PACE_S = 1.0
HISTORIC_DAYS = 28  # CDIP's archived deployments (one request for all of them) are read again after this many days
PIECE_DAYS = 31  # days per CO-OPS and USGS fetch call (a month)
SERVER_PACE_S = {"https://api.waterdata.usgs.gov": 6.0}  # the API key allows 1,000 requests an hour, jobs included
SERVERS = {"coops_months": "https://api.tidesandcurrents.noaa.gov", "usgs_months": "https://api.waterdata.usgs.gov",
           "iem_months": "https://mesonet.agron.iastate.edu"}
NDBC = "https://www.ndbc.noaa.gov"
NDBC_REALTIME = NDBC + "/data/realtime2/{sid}.txt"
_EMPTY = np.array([], dtype=np.int64)


# ---------------------------------------------------------------------------------------------
# Names and months


def prefix(s: Source) -> str:
    return f"upstream/{s.src}/{re.sub(r'[^A-Za-z0-9_.,-]', '_', s.ds)}"


def month_name(s: Source, ym: str) -> str:
    return f"{prefix(s)}/{ym}.json"


def index_name(s: Source) -> str:
    return f"{prefix(s)}/index.json"


def _next_month(d: date) -> date:
    return date(d.year + d.month // 12, d.month % 12 + 1, 1)


def _start(ym: str) -> date:
    return date(int(ym[:4]), int(ym[5:7]), 1)


def months(first: date, today: date) -> list[str]:
    """Months from the first record's to the current one, each with at least one day ended before ``today``."""
    out, d = [], first.replace(day=1)
    while d < today:
        out.append(f"{d:%Y-%m}")
        d = _next_month(d)
    return out


def _epoch(d: date) -> int:
    return int(datetime(d.year, d.month, d.day, tzinfo=UTC).timestamp())


def _epochs(times: pd.Series) -> np.ndarray:
    t = pd.to_datetime(times, utc=True, errors="coerce").dropna()
    return ((t - pd.Timestamp(0, tz="UTC")) // pd.Timedelta(seconds=1)).to_numpy(dtype=np.int64)


# ---------------------------------------------------------------------------------------------
# Requests


class Budget:
    """Requests and seconds left in this run."""

    def __init__(self, requests: int = RUN_REQUESTS, seconds: float = RUN_SECONDS):
        self.left, self.until = requests, time.monotonic() + seconds

    def ok(self) -> bool:
        return self.left > 0 and time.monotonic() < self.until

    def spend(self) -> None:
        self.left -= 1


@dataclass
class Clients:
    """One paced client per server (insitukit's Erddap: pacing, retries, failure cache), and the run's tally."""

    budget: Budget = field(default_factory=Budget)
    by_server: dict = field(default_factory=dict)
    requests: int = 0
    nbytes: int = 0
    last: dict = field(default_factory=dict)

    def take(self, server: str) -> None:
        """One request of a value method (the jobs' own fetch code makes it): the budget, the tally and the pace."""
        if not self.budget.ok():
            raise BudgetSpent(server)
        wait = self.last.get(server, 0.0) + SERVER_PACE_S.get(server, PACE_S) - time.monotonic()
        if wait > 0:
            time.sleep(wait)
        self.budget.spend()
        self.requests += 1
        self.last[server] = time.monotonic()

    def get(self, server: str, url: str) -> str | None:
        """The body, or None when the server has no records for the query (or no such file)."""
        from insitukit.erddap import DatasetMissing, Erddap

        if not self.budget.ok():
            raise BudgetSpent(url)
        c = self.by_server.get(server)
        if c is None:
            c = self.by_server[server] = Erddap(server, budget=None, min_interval=PACE_S, retries=2, timeout=300)
        self.budget.spend()
        self.requests += 1
        try:
            resp = c.get(url)
        except DatasetMissing:
            return None
        if resp is None:
            return None
        self.nbytes += len(resp.content)
        return resp.text


class BudgetSpent(RuntimeError):
    """This run's requests or seconds are used up; the rest waits for the next night."""


# ---------------------------------------------------------------------------------------------
# Fetchers: record times (epoch seconds) or day counts, with the span of days they count, [lo, hi)


@dataclass
class Counted:
    lo: date
    hi: date
    via: str
    times: np.ndarray | None = None  # epoch seconds of records
    days: dict | None = None  # or counts per day, when the server counts
    dh: dict | None = None  # day hashes over times and values (value methods), in place of the time-only hash


def erddap_url(up: dict, a: date, b: date) -> str:
    cols = [up["count"]] if up.get("count") else list(up.get("columns", []))
    url = f"{up['server'].rstrip('/')}/tabledap/{up['dataset']}.csv?{','.join(['time', *cols])}"
    for k, v in up.get("where", {}).items():
        url += f"&{k}=%22{quote(str(v))}%22"
    url += f"&time%3E={a:%Y-%m-%d}T00:00:00Z&time%3C{b:%Y-%m-%d}T00:00:00Z"
    if up.get("count"):
        url += "&orderByCount(%22time/1day%22)"
    elif up.get("distinct"):
        url += "&distinct()"
    return url


def parse_erddap(text: str | None, up: dict) -> tuple[np.ndarray, dict | None]:
    """Record times from a time-only (or time and values) CSV, or day counts from an orderByCount CSV."""
    if not text:
        return _EMPTY, ({} if up.get("count") else None)
    df = pd.read_csv(io.StringIO(text), skiprows=[1], low_memory=False)
    if up.get("count"):
        t = pd.to_datetime(df["time"], utc=True, errors="coerce")
        n = pd.to_numeric(df[up["count"]], errors="coerce").fillna(0)
        return _EMPTY, {tt.strftime("%Y-%m-%d"): int(c) for tt, c in zip(t, n) if not pd.isna(tt) and c > 0}
    cols = [c for c in up.get("columns", []) if c in df.columns]
    if cols:
        df = df[df[cols].apply(pd.to_numeric, errors="coerce").notna().any(axis=1)]
    return _epochs(df["time"]), None


def fetch_erddap(cl: Clients, up: dict, a: date, b: date) -> Counted:
    times, days = parse_erddap(cl.get(up["server"].rstrip("/"), erddap_url(up, a, b)), up)
    return Counted(a, b, up["server"], None if days is not None else times, days)


def fetch_ndbc_recent(cl: Clients, sid: str, today: date) -> Counted | None:
    """NDBC's real-time file: the days after its first (partial) day, to today. None when NDBC has no file."""
    from insitukit import ndbc

    text = cl.get(NDBC, NDBC_REALTIME.format(sid=sid.upper()))
    if not text:
        return None
    df = ndbc.parse(text)
    vals = df.drop(columns=["time"]).apply(pd.to_numeric, errors="coerce")
    times = _epochs(df.loc[vals.notna().any(axis=1), "time"])
    if not len(times):
        return None
    lo = datetime.fromtimestamp(int(times.min()), UTC).date() + timedelta(days=1)
    return Counted(lo, today, NDBC, times) if lo < today else None


def opendap_ints(text: str, var: str = "waveTime") -> np.ndarray:
    """The values of a one-dimensional integer variable from an OPeNDAP ``.ascii`` response."""
    m = re.search(rf"^{var}\[\d+\]\s*$", text, flags=re.M)
    if not m:
        return _EMPTY
    body = text[m.end():]
    vals = [x for x in re.split(r"[,\s]+", body) if x]
    return np.array([int(x) for x in vals], dtype=np.int64)


def fetch_cdip(cl: Clients, up: dict, which: str) -> np.ndarray:
    st, base = up["station"], up["server"].rstrip("/")
    path = f"cdip/realtime/{st}p1_rt.nc" if which == "rt" else f"cdip/archive/{st}p1/{st}p1_historic.nc"
    text = cl.get(base, f"{base}/dodsC/{path}.ascii?waveTime")
    return opendap_ints(text) if text else _EMPTY


def _server(url: str) -> str:
    return re.match(r"https?://[^/]+", url).group(0)


def _fill(t: str, d: date) -> str:
    return t.format(ym=f"{d:%Y%m}", ymd=f"{d:%Y%m%d}", y=f"{d:%Y}")


def named_times(names: list[str], pattern: str, day: date | None = None, shift_days: int = 0,
                last: date | None = None) -> np.ndarray:
    """Record times from names that match ``pattern``: group ``d`` (a day, digits in any separators; else ``day``),
    ``h`` (an hour, else 0), or ``m`` (a YYYYMM month: one record at 00:00 of each of its days up to ``last``)."""
    rx, out = re.compile(pattern), set()
    for name in names:
        g = rx.search(name)
        if not g:
            continue
        gd = g.groupdict()
        if gd.get("m"):
            d = date(int(gd["m"][:4]), int(gd["m"][4:6]), 1)
            end = _next_month(d) if last is None else min(_next_month(d), last + timedelta(days=1))
            while d < end:
                out.add(_epoch(d))
                d += timedelta(days=1)
            continue
        if gd.get("d"):
            ds = re.sub(r"\D", "", gd["d"])
            d = date(int(ds[:4]), int(ds[4:6]), int(ds[6:8]))
        elif day is not None:
            d = day
        else:
            continue
        out.add(_epoch(d + timedelta(days=shift_days)) + 3600 * int(gd.get("h") or 0))
    return np.array(sorted(out), dtype=np.int64)


def s3_names(cl: Clients, up: dict, key_prefix: str) -> list[str]:
    """The common prefixes under ``key_prefix`` at the source's delimiter, every page."""
    base, out, token = up["server"].rstrip("/"), [], None
    while True:
        url = f"{base}/?list-type=2&prefix={quote(key_prefix, safe='')}&delimiter={quote(up['delimiter'], safe='')}"
        if token:
            url += f"&continuation-token={quote(token, safe='')}"
        text = cl.get(base, url)
        if not text:
            return out
        out += re.findall(r"<CommonPrefixes><Prefix>([^<]*)</Prefix>", text)
        m = re.search(r"<NextContinuationToken>([^<]*)</NextContinuationToken>", text)
        if not m:
            return out
        token = m.group(1)


def cmr_names(cl: Clients, up: dict, a: date, b: date) -> list[str]:
    """Names (Granule UR) of the collection's granules whose time range meets [a, b), from CMR's CSV search; a month
    holds at most a few dozen daily granules, so one page of 2,000 serves it."""
    base = up["server"].rstrip("/")
    url = (f"{base}/search/granules.csv?collection_concept_id={quote(up['collection'], safe='')}"
           f"&temporal={a:%Y-%m-%d}T00:00:00Z,{b:%Y-%m-%d}T00:00:00Z&page_size=2000")
    lines = (cl.get(base, url) or "").splitlines()
    return [ln.split(",", 1)[0] for ln in lines[1:] if ln]


def index_names(text: str | None) -> list[str]:
    """Names linked from a directory index (``href``) or listed in a THREDDS catalog (``name``)."""
    return re.findall(r'(?:href|name)="([^"?]+)"', text or "")


def opendap_values(text: str, var: str) -> np.ndarray:
    """The values of a one-dimensional numeric variable from an OPeNDAP ``.ascii`` response, as floats."""
    m = re.search(rf"^{re.escape(var)}\[\d+\]\s*$", text, flags=re.M)
    if not m:
        return np.array([], dtype=float)
    vals = [x for x in re.split(r"[,\s]+", text[m.end():]) if x]
    return np.array([float(x) for x in vals], dtype=float)


_UNIT_S = {"seconds": 1, "second": 1, "minutes": 60, "hours": 3600, "hour": 3600, "days": 86400, "day": 86400}


def cf_epochs(vals: np.ndarray, units: str) -> np.ndarray:
    """CF ``<unit> since <date>`` values as epoch seconds (rounded to the second)."""
    m = re.match(r"\s*(\w+)\s+since\s+(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}:\d{2}))?", units)
    if not m:
        raise ValueError(f"unreadable time units: {units!r}")
    base = pd.Timestamp(f"{m.group(2)}T{m.group(3) or '00:00:00'}", tz="UTC").value // 10**9
    return np.round(vals * _UNIT_S[m.group(1).lower()] + base).astype(np.int64)


def fetch_axis(cl: Clients, ax: dict) -> np.ndarray:
    """One dataset's whole time axis, epoch seconds."""
    if ax.get("dataset"):
        base = ax["server"].rstrip("/")
        text = cl.get(base, f"{base}/griddap/{ax['dataset']}.csv?time%5B0:1:last%5D")
        if not text:
            return _EMPTY
        return _epochs(pd.read_csv(io.StringIO(text), skiprows=[1])["time"])
    text = cl.get(_server(ax["url"]), f"{ax['url']}.ascii?{ax['var']}")
    return cf_epochs(opendap_values(text, ax["var"]), ax["units"]) if text else _EMPTY


def fetch_unit(cl: Clients, up: dict, a: date | None, today: date) -> np.ndarray:
    """Record times from one request unit of a model or satellite archive: the month or day starting ``a``, or the
    whole record (``a`` None)."""
    last = date.fromisoformat(up["last"]) if up.get("last") else None
    if up["method"] == "s3_cycles":
        return named_times(s3_names(cl, up, _fill(up["prefix"], a)), up["pattern"])
    if up["method"] == "listing":
        names = []
        for u in up["urls"]:
            text = cl.get(_server(u), _fill(u, a) if a else u)
            names += index_names(text)
        return named_times(names, up["pattern"], day=a, shift_days=up.get("shift_days", 0), last=last)
    if up["method"] == "cmr_granules":
        b = _next_month(a) if up.get("per", "month") == "month" else a + timedelta(days=1)
        return named_times(cmr_names(cl, up, a, b), up["pattern"], last=last)
    if up["method"] == "grid_times":
        times = np.concatenate([fetch_axis(cl, ax) for ax in up["axes"]] or [_EMPTY])
        if up.get("per_day"):
            times = times - times % 86400
        return np.unique(times)
    raise ValueError(f"no unit fetcher for {up['method']}")


def _dt(d: date) -> datetime:
    return datetime(d.year, d.month, d.day, tzinfo=UTC)


def _pieces(a: date, b: date, days: int = PIECE_DAYS) -> list[tuple[date, date]]:
    out, x = [], a
    while x < b:
        y = min(x + timedelta(days=days), b)
        out.append((x, y))
        x = y
    return out


def value_counted(df: pd.DataFrame | None, a: date, b: date, via: str, value_cols: list[str],
                  key_col: str | None = None) -> Counted:
    """Records (times with at least one value, inside [a, b)) and a hash per day over their times, keys and values."""
    if df is None or df.empty:
        return Counted(a, b, via, _EMPTY, dh={})
    t = pd.DatetimeIndex(pd.to_datetime(df["time"], utc=True, errors="coerce"))
    vals = df[value_cols].apply(pd.to_numeric, errors="coerce").to_numpy(dtype=float)
    ok = ~t.isna() & ~np.isnan(vals).all(axis=1) & (t >= _dt(a)) & (t < _dt(b))
    t, vals = t[ok], vals[ok]
    keys = None
    if key_col and key_col in df.columns:
        keys = np.round(pd.to_numeric(df.loc[ok, key_col], errors="coerce").to_numpy(dtype=float), ledger.KEY_DECIMALS)
    eps = ((t - pd.Timestamp(0, tz="UTC")) // pd.Timedelta(seconds=1)).to_numpy(dtype=np.int64)
    if not len(eps):
        return Counted(a, b, via, _EMPTY, dh={})
    h = pd.Series(ledger._row_hashes32(eps, keys, vals), index=t.strftime("%Y-%m-%d"))
    return Counted(a, b, via, eps, dh={d: f"{int(x) % 2**32:08x}" for d, x in h.groupby(level=0).sum().items()})


def fetch_coops(cl: Clients, up: dict, a: date, b: date) -> Counted:
    """A CO-OPS product, as the shore and current-meter jobs read it (shore.DATUM; the meter's default bin)."""
    from insitukit import coops

    from . import shore

    frames = []
    for lo, hi in _pieces(a, b):
        cl.take(SERVERS["coops_months"])
        n0 = coops.request_count
        frames.append(coops.fetch(up["product"], up["station"], _dt(lo), _dt(hi), datum=shore.DATUM))
        more = max(0, coops.request_count - n0 - 1)  # insitukit splits 6-minute windows at 30 days
        cl.requests += more
        cl.budget.left -= more
    frames = [f for f in frames if not f.empty]
    df = pd.concat(frames, ignore_index=True) if frames else None
    cols = [c for c in (df.columns if df is not None else []) if c not in ("time", "bin", "quality")]
    return value_counted(df, a, b, SERVERS["coops_months"], cols, "bin" if up["product"] == "currents" else None)


def fetch_usgs(cl: Clients, up: dict, a: date, b: date) -> Counted:
    """A gauge's continuous values, as rivers.continuous reads them (negative discharge left out)."""
    from . import rivers

    parts = []
    for lo, hi in _pieces(a, b):
        cl.take(SERVERS["usgs_months"])
        parts.append(rivers._continuous(up["usgs_id"], up["parameter"], _dt(lo), _dt(hi), chunk_days=PIECE_DAYS))
    parts = [p for p in parts if len(p)]
    if not parts:
        return value_counted(None, a, b, SERVERS["usgs_months"], ["value"])
    s = pd.concat(parts).sort_index()
    s = s[~s.index.duplicated(keep="last")]
    df = pd.DataFrame({"time": s.index, "value": s.to_numpy()})
    return value_counted(df, a, b, SERVERS["usgs_months"], ["value"])


def fetch_iem(cl: Clients, up: dict, a: date, b: date) -> Counted:
    """An airport's routine reports, one request: each hour that has one (its time counted as the jobs count it, the
    report shifted asos.REPORT_SHIFT into the hour it is nearest), with that hour's last routine report's values."""
    from . import asos

    cl.take(SERVERS["iem_months"])
    # From the hour before a: its routine report (at about :52) belongs to a's first hour.
    df = asos._fetch(up["iem_id"], _dt(a) - timedelta(hours=1), _dt(b) - timedelta(hours=1), report_types=("3",))
    if df.empty:
        return value_counted(None, a, b, SERVERS["iem_months"], asos.FETCH_VALUES)
    df = df.assign(time=pd.to_datetime(df["time"], utc=True).dt.floor("h"))
    df = df[df[asos.FETCH_VALUES].notna().any(axis=1)].groupby("time", as_index=False).last()
    return value_counted(df, a, b, SERVERS["iem_months"], asos.FETCH_VALUES)


FETCHERS = {"coops_months": fetch_coops, "usgs_months": fetch_usgs, "iem_months": fetch_iem}


def fetch_window(cl: Clients, up: dict, a: date, b: date) -> Counted:
    f = FETCHERS.get(up["method"])
    return f(cl, up, a, b) if f else fetch_erddap(cl, up, a, b)


# ---------------------------------------------------------------------------------------------
# Month objects


def _day_hash(eps: np.ndarray) -> str:
    return hashlib.blake2b(np.sort(eps).astype("<i8").tobytes(), digest_size=4).hexdigest()


def _modal(eps: np.ndarray) -> int | None:
    eps = np.unique(eps)
    if len(eps) < 3:
        return None
    gaps, n = np.unique(np.diff(eps), return_counts=True)
    return int(gaps[np.argmax(n)])


def month_doc(s: Source, ym: str, counted: list[Counted], fetched: str, old: dict | None) -> dict | None:
    """One month's object from what this run counted (later items win day by day), keeping the earlier counts of days
    this run did not count. None when nothing in the month was counted."""
    m0, m1 = _start(ym), _next_month(_start(ym))
    days: dict[str, int] = dict((old or {}).get("days", {}))
    dh: dict[str, str] = dict((old or {}).get("dh", {}))
    via: dict[str, str] = {}
    modal = (old or {}).get("modal_s")
    touched = False
    for c in counted:
        lo, hi = max(c.lo, m0), min(c.hi, m1)
        if lo >= hi:
            continue
        touched = True
        d = lo
        while d < hi:
            days[d.isoformat()] = 0
            dh.pop(d.isoformat(), None)
            d += timedelta(days=1)
        if c.days is not None:
            for k, n in c.days.items():
                if lo.isoformat() <= k < hi.isoformat():
                    days[k] = int(n)
        elif c.times is not None and len(c.times):
            eps = np.unique(c.times[(c.times >= _epoch(lo)) & (c.times < _epoch(hi))])
            if len(eps):
                keys = pd.to_datetime(eps, unit="s", utc=True).strftime("%Y-%m-%d").to_numpy()
                for k in np.unique(keys):
                    sel = eps[keys == k]
                    days[str(k)] = int(len(sel))
                    dh[str(k)] = c.dh[str(k)] if c.dh is not None else _day_hash(sel)
                modal = _modal(eps) or modal
        via[c.via] = f"{lo.isoformat()}/{hi.isoformat()}"
    if not touched or not days:
        return None
    first, last = s.extra["upstream"]["first"], s.extra["upstream"].get("last") or "9999"
    days = {k: v for k, v in sorted(days.items()) if first <= k <= last}
    if not days:
        return None
    return {"src": s.src, "ds": s.ds, "method": s.extra["upstream"]["method"], "fetched": fetched, "days": days,
            "dh": {k: v for k, v in sorted(dh.items()) if k in days}, "modal_s": modal,
            "via": {**(old or {}).get("via", {}), **via},
            "win": [min(days), (date.fromisoformat(max(days)) + timedelta(days=1)).isoformat()]}


# ---------------------------------------------------------------------------------------------
# One series, one night


@dataclass
class Plan:
    recent: list[str]
    missing: list[str]
    rotate: str | None


def _end(up: dict, today: date) -> date:
    """The day after the last one a source can count: today, or the day after its fixed ``last``."""
    return min(today, date.fromisoformat(up["last"]) + timedelta(days=1)) if up.get("last") else today


def plan(s: Source, held: dict, today: date) -> Plan:
    up = s.extra["upstream"]
    ms = months(date.fromisoformat(up["first"]), _end(up, today))
    cut = today - timedelta(days=REFRESH_DAYS)
    recent = [m for m in ms if _next_month(_start(m)) > cut]
    missing = [m for m in ms if m not in held and m not in recent]
    old = [m for m in ms if m in held and m not in recent]
    rotate = min(old, key=lambda m: (held[m], m)) if old and not missing else None
    return Plan(recent, missing, rotate)


def _spans(ms: list[str], today: date) -> list[tuple[date, date]]:
    """Request windows: each run of consecutive months within one calendar year is one request (a whole past year on
    the first pass), so a year of 10-minute records is about 53,000 rows."""
    out: list[tuple[date, date]] = []
    for m in sorted(ms):
        a, b = _start(m), min(_next_month(_start(m)), today)
        if out and out[-1][1] == a and out[-1][0].year == a.year:
            out[-1] = (out[-1][0], b)
        else:
            out.append((a, b))
    return out


def _write(files, s: Source, counted: list[Counted], ms: list[str], fetched: str, held: dict) -> int:
    n = 0
    for ym in ms:
        doc = month_doc(s, ym, counted, fetched, files.read_json(month_name(s, ym)) if ym in held else None)
        if doc is not None:
            files.write_json(month_name(s, ym), doc)
            held[ym] = fetched
            n += 1
    return n


def _via(up: dict) -> str:
    if up.get("server"):
        return up["server"]
    first = (up.get("urls") or [None])[0] or (up.get("axes") or [{}])[0].get("url") or up["axes"][0]["server"]
    return _server(first)


def _stale(held: dict, recent: list[str], fetched: str) -> list[str]:
    cutoff = (datetime.fromisoformat(fetched.replace("Z", "+00:00")) - timedelta(days=HISTORIC_DAYS)).strftime("%Y-%m-%dT%H:%M:%SZ")
    return [m for m in held if m not in recent and held[m] < cutoff]


def _window_lo(up: dict, today: date) -> date:
    first = date.fromisoformat(up["first"])
    return max(first, today - timedelta(days=up["keep_days"])) if up.get("keep_days") else first


def _by_day(files, s: Source, cl: Clients, today: date, fetched: str, held: dict, ms: list[str], relist: bool,
            force: bool = False) -> int:
    """List each day of the months ``ms`` that the server still keeps and that is not yet held (or, with ``relist``,
    is among the last RELIST_DAYS; with ``force``, every day); each month is written once its days are asked, or when
    the budget runs out."""
    up, lo, n = s.extra["upstream"], _window_lo(s.extra["upstream"], today), 0
    for ym in ms:
        doc = (files.read_json(month_name(s, ym)) if ym in held else None) or {}
        have, counted = doc.get("days", {}), []
        d, end = max(_start(ym), lo), min(_next_month(_start(ym)), _end(up, today))
        try:
            while d < end:
                if force or d.isoformat() not in have or (relist and d >= today - timedelta(days=RELIST_DAYS)):
                    counted.append(Counted(d, d + timedelta(days=1), _via(up), fetch_unit(cl, up, d, today)))
                d += timedelta(days=1)
        finally:
            if counted:
                n += _write(files, s, counted, [ym], fetched, held)
    return n


def refresh_archive(files, s: Source, cl: Clients, today: date, fetched: str, held: dict, recent: bool) -> int:
    """The model and satellite archive methods (s3_cycles, grid_times, listing), by request unit."""
    up, p = s.extra["upstream"], plan(s, held, today)
    per = up.get("per", "month")
    if per == "day":
        return _by_day(files, s, cl, today, fetched, held, p.recent if recent else p.missing, relist=recent)
    if per == "month":
        ms = p.recent if recent else p.missing + ([p.rotate] if p.rotate else [])
        n = 0
        for ym in ms:
            a = _start(ym)
            c = Counted(max(a, _window_lo(up, today)), min(_next_month(a), _end(up, today)), _via(up), fetch_unit(cl, up, a, today))
            n += _write(files, s, [c], [ym], fetched, held)
        return n
    # per == "whole": one reading of the record serves every month; done in the recent step
    if not recent:
        return 0
    stale = _stale(held, p.recent, fetched)
    if not (p.missing or stale or (p.recent and not up.get("last"))):
        return 0
    times = fetch_unit(cl, up, None, today)
    lo = _window_lo(up, today)
    if up.get("rolling") and len(times):  # the server's first day is partial
        lo = max(lo, datetime.fromtimestamp(int(times.min()), UTC).date() + timedelta(days=1))
    ms = sorted(set(p.recent) | set(p.missing) | set(stale) | ({p.rotate} if p.rotate else set()))
    return _write(files, s, [Counted(lo, _end(up, today), _via(up), times)], ms, fetched, held)


def refresh_recent(files, s: Source, cl: Clients, today: date, fetched: str, held: dict) -> int:
    up = s.extra["upstream"]
    if up["method"] in ARCHIVE_METHODS:
        return refresh_archive(files, s, cl, today, fetched, held, recent=True)
    p = plan(s, held, today)
    if not p.recent:
        return 0
    a = _start(p.recent[0])
    if up["method"] == "cdip_times":
        rt = fetch_cdip(cl, up, "rt")
        if not len(rt):
            return 0
        lo = datetime.fromtimestamp(int(rt.min()), UTC).date() + timedelta(days=1)
        counted = [Counted(lo, today, up["server"], rt)]
        # The current deployment's earlier months, never held, are counted from the same file.
        ms = sorted(set(p.recent) | {m for m in p.missing if _next_month(_start(m)) > lo})
        return _write(files, s, counted, ms, fetched, held)
    counted = [fetch_window(cl, up, a, today)]
    if up.get("recent") == "ndbc":
        rt = fetch_ndbc_recent(cl, s.ds, today)
        if rt is not None:
            counted.append(rt)  # NDBC's own file wins for the days it holds
    return _write(files, s, counted, p.recent, fetched, held)


def refresh_past(files, s: Source, cl: Clients, today: date, fetched: str, held: dict) -> int:
    up = s.extra["upstream"]
    if up["method"] in ARCHIVE_METHODS:
        return refresh_archive(files, s, cl, today, fetched, held, recent=False)
    p = plan(s, held, today)
    if up["method"] == "cdip_times":
        cutoff = (datetime.fromisoformat(fetched.replace("Z", "+00:00")) - timedelta(days=HISTORIC_DAYS)).strftime("%Y-%m-%dT%H:%M:%SZ")
        stale = [m for m in held if m not in p.recent and held[m] < cutoff]
        if not p.missing and not stale:
            return 0
        hist = fetch_cdip(cl, up, "historic")
        if not len(hist):
            return 0
        hi = datetime.fromtimestamp(int(hist.max()), UTC).date() + timedelta(days=1)
        ms = [m for m in months(date.fromisoformat(up["first"]), today) if m not in p.recent and _start(m) < hi]
        return _write(files, s, [Counted(date.fromisoformat(up["first"]), min(hi, today), up["server"], hist)], ms, fetched, held)
    n = 0
    # CO-OPS and USGS answer a month per request or two, so their months are fetched and written one at a time (a
    # first pass stopped part way keeps what it wrote); IEM and ERDDAP answer a year at once.
    spans = ([(_start(m), min(_next_month(_start(m)), today)) for m in sorted(p.missing)]
             if up["method"] in ("coops_months", "usgs_months") else _spans(p.missing, today))
    for a, b in spans + ([(_start(p.rotate), _next_month(_start(p.rotate)))] if p.rotate else []):
        c = fetch_window(cl, up, a, b)
        ms = [m for m in months(a, b) if m not in p.recent]
        n += _write(files, s, [c], ms, fetched, held)
        if up["method"] in VALUE_METHODS:
            files.write_json(index_name(s), {"months": dict(sorted(held.items()))})
    return n


def refresh(files, sources: list[Source], now: datetime, budget: Budget | None = None) -> list[str]:
    """The night's upstream counts for every series with an upstream method; returns the faults."""
    cl = Clients(budget or Budget())
    today, fetched = now.date(), now.strftime("%Y-%m-%dT%H:%M:%SZ")
    ours = [s for s in sources if s.audit in METHODS and s.audit not in NO_FETCH and s.extra.get("upstream")]
    one: dict[str, Source] = {}
    for s in ours:  # a series two regions list (Groton's current meter) is counted once, as the first lists it
        one.setdefault(index_name(s), s)
    ours = list(one.values())
    indexes = {s.key: (files.read_json(index_name(s)) or {}).get("months", {}) for s in ours}
    failed: list[str] = []
    tally: dict[str, list] = {s.key: [0, 0.0, 0, 0] for s in ours}  # requests, seconds, bytes, months written
    t_all = time.monotonic()
    for step in (refresh_recent, refresh_past):
        for s in ours:
            held = indexes[s.key]
            r0, b0, t0 = cl.requests, cl.nbytes, time.monotonic()
            try:
                tally[s.key][3] += step(files, s, cl, today, fetched, held)
            except BudgetSpent:
                log.info("upstream: run budget spent at %s (%s); the rest waits for the next night", s.key, step.__name__)
            except Exception as exc:
                outages.record(failed, f"upstream {s.key}", exc, log)
            finally:
                tally[s.key][0] += cl.requests - r0
                tally[s.key][1] += time.monotonic() - t0
                tally[s.key][2] += cl.nbytes - b0
                try:
                    files.write_json(index_name(s), {"months": dict(sorted(held.items()))})
                except Exception as exc:  # a refused write is a fault of this series; the fold still runs
                    outages.record(failed, f"upstream {s.key} index", exc, log)
    for key, (r, sec, nb, nm) in tally.items():
        if r:
            log.info("upstream %s: %d requests, %.1f s, %.2f MB, %d months written", key, r, sec, nb / 1e6, nm)
    log.info("upstream: %d requests, %.1f s, %.1f MB over %d series", cl.requests, time.monotonic() - t_all, cl.nbytes / 1e6, len(ours))
    return failed


# ---------------------------------------------------------------------------------------------
# By hand: count chosen months again


def chosen(sources: list[Source], patterns: list[str]) -> list[Source]:
    """The series with an upstream method whose ``src/ds`` key matches any pattern (shell style: ``ndbc/44*``,
    ``coops/*``, ``usgs/01184000*``, ``*``)."""
    return [s for s in sources if s.audit in METHODS and s.extra.get("upstream")
            and any(fnmatch.fnmatchcase(s.key, p) for p in patterns)]


def refetch_months(s: Source, start: str, end: str, today: date) -> list[str]:
    """The months from ``start`` to ``end`` (YYYY-MM, both included) within the series' record."""
    up = s.extra["upstream"]
    lo = max(_start(start[:7]), date.fromisoformat(up["first"]).replace(day=1))
    hi = min(_next_month(_start(end[:7])), _end(up, today))
    return months(lo, hi) if lo < hi else []


def _again(files, s: Source, cl: Clients, today: date, fetched: str, held: dict, ms: list[str]) -> int:
    """Count the months ``ms`` of one series again, by its method's request unit."""
    up = s.extra["upstream"]
    if up["method"] in ARCHIVE_METHODS:
        per = up.get("per", "month")
        if per == "day":
            return _by_day(files, s, cl, today, fetched, held, ms, relist=False, force=True)
        lo = _window_lo(up, today)
        if per == "month":
            n = 0
            for ym in ms:
                a = _start(ym)
                if _next_month(a) <= lo:
                    continue  # the server no longer keeps it; the earlier count stays
                c = Counted(max(a, lo), min(_next_month(a), _end(up, today)), _via(up), fetch_unit(cl, up, a, today))
                n += _write(files, s, [c], [ym], fetched, held)
            return n
        times = fetch_unit(cl, up, None, today)  # per == "whole": one reading serves every month
        if up.get("rolling") and len(times):
            lo = max(lo, datetime.fromtimestamp(int(times.min()), UTC).date() + timedelta(days=1))
        return _write(files, s, [Counted(lo, _end(up, today), _via(up), times)], [m for m in ms if _next_month(_start(m)) > lo],
                      fetched, held)
    if up["method"] == "cdip_times":
        counted = []
        hist, rt = fetch_cdip(cl, up, "historic"), fetch_cdip(cl, up, "rt")
        if len(hist):
            hi = datetime.fromtimestamp(int(hist.max()), UTC).date() + timedelta(days=1)
            counted.append(Counted(date.fromisoformat(up["first"]), min(hi, today), up["server"], hist))
        if len(rt):
            lo = datetime.fromtimestamp(int(rt.min()), UTC).date() + timedelta(days=1)
            counted.append(Counted(lo, today, up["server"], rt))
        return _write(files, s, counted, ms, fetched, held) if counted else 0
    n = 0
    spans = ([(_start(m), min(_next_month(_start(m)), today)) for m in ms]
             if up["method"] in ("coops_months", "usgs_months") else _spans(ms, today))
    for a, b in spans:
        counted = [fetch_window(cl, up, a, b)]
        if up.get("recent") == "ndbc" and b > today - timedelta(days=REFRESH_DAYS):
            rt = fetch_ndbc_recent(cl, s.ds, today)
            if rt is not None:
                counted.append(rt)  # NDBC's own file wins for the days it holds, as in the nightly refresh
        n += _write(files, s, counted, months(a, b), fetched, held)
        files.write_json(index_name(s), {"months": dict(sorted(held.items()))})
    return n


def refetch(files, sources: list[Source], now: datetime, patterns: list[str], start: str, end: str,
            budget: Budget | None = None) -> list[str]:
    """Count the months ``start`` to ``end`` of the series matching ``patterns`` again from upstream, whatever is held.
    Returns the faults; a spent budget stops the run, and the months written so far stay."""
    cl = Clients(budget or Budget())
    today, fetched = now.date(), now.strftime("%Y-%m-%dT%H:%M:%SZ")
    picked = chosen(sources, patterns)
    for p in patterns:
        if not any(fnmatch.fnmatchcase(s.key, p) for s in picked):
            log.warning("refetch: no series with an upstream method matches %r", p)
    failed: list[str] = []
    t_all = time.monotonic()
    for s in picked:
        ms = refetch_months(s, start, end, today)
        if not ms:
            log.info("refetch %s: no months of its record between %s and %s", s.key, start, end)
            continue
        held = (files.read_json(index_name(s)) or {}).get("months", {})
        r0, b0, t0, n = cl.requests, cl.nbytes, time.monotonic(), 0
        try:
            n = _again(files, s, cl, today, fetched, held, ms)
        except BudgetSpent:
            log.warning("refetch: budget spent at %s; %s and the series after it were not finished", s.key, ms[0])
            break
        except Exception as exc:
            outages.record(failed, f"refetch {s.key}", exc, log)
        finally:
            try:
                if held:  # a series stopped before its first month leaves no empty index behind
                    files.write_json(index_name(s), {"months": dict(sorted(held.items()))})
            except Exception as exc:
                outages.record(failed, f"refetch {s.key} index", exc, log)
            log.info("refetch %s: %d of %d months written, %d requests, %.1f s, %.2f MB", s.key, n, len(ms),
                     cl.requests - r0, time.monotonic() - t0, (cl.nbytes - b0) / 1e6)
    log.info("refetch: %d requests, %.1f s, %.1f MB over %d series", cl.requests, time.monotonic() - t_all, cl.nbytes / 1e6, len(picked))
    return failed
