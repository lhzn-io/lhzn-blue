"""Upstream archive counts over each dataset's whole record, cached by month, for series whose operator keeps an
archive that no nightly job refetches whole (the Northeast Shelf's buoys and fleet, sources_registry.shelf).

Each series' ``extra["upstream"]`` names the method and the server:

- ``erddap_times``: an ERDDAP tabledap dataset (``dataset``, and ``where``: equality constraints such as a station).
  Time-only queries; with ``columns``, a record is a row with a value in at least one of them (for a server that
  inserts an empty row at each gap); with ``count``, the server counts the day's records itself
  (``orderByCount("time/1day")`` over that column), so no times come back and the day hash is left out. With
  ``recent: "ndbc"``, the days inside NDBC's 45-day real-time file are counted on that file instead: the ERDDAP mirror
  can hold fewer records there until NDBC archives the month.
- ``cdip_times``: CDIP's THREDDS archive for one station: ``waveTime`` of the archived deployments
  (``<st>p1_historic.nc``) and of the current one (``<st>p1_rt.nc``), over OPeNDAP.

Model and satellite archives (sources_registry.archives), where a record is a model cycle, an output time or a file:

- ``s3_cycles``: an S3 bucket listed with a delimiter, so each cycle is one common prefix (``prefix`` a template on
  ``{ym}`` or ``{ymd}``; ``per`` month or day; ``pattern`` a regex with groups ``d``, the YYYYMMDD day, and ``h``,
  the cycle hour).
- ``grid_times``: the whole time axis of one or more gridded datasets in one request each (``axes``: ERDDAP griddap
  ``dataset``s, or OPeNDAP ``url``, ``var`` and ``units``). With ``per_day``, a day counts once however many
  datasets or passes hold it.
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
"""

from __future__ import annotations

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

from . import outages
from .sources_registry import Source

log = logging.getLogger(__name__)

UTC = timezone.utc
ARCHIVE_METHODS = ("s3_cycles", "grid_times", "listing")
METHODS = ("erddap_times", "cdip_times", *ARCHIVE_METHODS)
REFRESH_DAYS = 45
RELIST_DAYS = 2  # a per-day source's last days, listed again each night
RUN_REQUESTS = 900
RUN_SECONDS = 18 * 60
PACE_S = 1.0
HISTORIC_DAYS = 28  # CDIP's archived deployments (one request for all of them) are read again after this many days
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


def erddap_url(up: dict, a: date, b: date) -> str:
    cols = [up["count"]] if up.get("count") else list(up.get("columns", []))
    url = f"{up['server'].rstrip('/')}/tabledap/{up['dataset']}.csv?{','.join(['time', *cols])}"
    for k, v in up.get("where", {}).items():
        url += f"&{k}=%22{quote(str(v))}%22"
    url += f"&time%3E={a:%Y-%m-%d}T00:00:00Z&time%3C{b:%Y-%m-%d}T00:00:00Z"
    if up.get("count"):
        url += "&orderByCount(%22time/1day%22)"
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
    if up["method"] == "grid_times":
        times = np.concatenate([fetch_axis(cl, ax) for ax in up["axes"]] or [_EMPTY])
        if up.get("per_day"):
            times = times - times % 86400
        return np.unique(times)
    raise ValueError(f"no unit fetcher for {up['method']}")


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
                    dh[str(k)] = _day_hash(sel)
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


def _by_day(files, s: Source, cl: Clients, today: date, fetched: str, held: dict, ms: list[str], relist: bool) -> int:
    """List each day of the months ``ms`` that the server still keeps and that is not yet held (or, with ``relist``,
    is among the last RELIST_DAYS); each month is written once its days are asked, or when the budget runs out."""
    up, lo, n = s.extra["upstream"], _window_lo(s.extra["upstream"], today), 0
    for ym in ms:
        doc = (files.read_json(month_name(s, ym)) if ym in held else None) or {}
        have, counted = doc.get("days", {}), []
        d, end = max(_start(ym), lo), min(_next_month(_start(ym)), _end(up, today))
        try:
            while d < end:
                if d.isoformat() not in have or (relist and d >= today - timedelta(days=RELIST_DAYS)):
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
    counted = [fetch_erddap(cl, up, a, today)]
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
    for a, b in _spans(p.missing, today) + ([(_start(p.rotate), _next_month(_start(p.rotate)))] if p.rotate else []):
        c = fetch_erddap(cl, up, a, b)
        ms = [m for m in months(a, b) if m not in p.recent]
        n += _write(files, s, [c], ms, fetched, held)
    return n


def refresh(files, sources: list[Source], now: datetime, budget: Budget | None = None) -> list[str]:
    """The night's upstream counts for every series with an upstream method; returns the faults."""
    cl = Clients(budget or Budget())
    today, fetched = now.date(), now.strftime("%Y-%m-%dT%H:%M:%SZ")
    ours = [s for s in sources if s.audit in METHODS and s.extra.get("upstream")]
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
                files.write_json(index_name(s), {"months": dict(sorted(held.items()))})
    for key, (r, sec, nb, nm) in tally.items():
        if r:
            log.info("upstream %s: %d requests, %.1f s, %.2f MB, %d months written", key, r, sec, nb / 1e6, nm)
    log.info("upstream: %d requests, %.1f s, %.1f MB over %d series", cl.requests, time.monotonic() - t_all, cl.nbytes / 1e6, len(ours))
    return failed
