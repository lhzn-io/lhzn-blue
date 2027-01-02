"""Current meters and buoy current profilers on the Northeast Shelf, past and present: each one's whole record as
hourly means per bin, for the observations page.

The stations live in stations/shelf-currents.json (LHZN_BLUE_SHELF_CURRENTS), built by ``registry`` from each
operator's own metadata: NOAA CO-OPS (PORTS meters, live and retired, and its current surveys), NERACOOS buoy
profilers and 2 m current meters, offshore wind metocean buoys (on the NERACOOS server), the acoustic current meters
on CDIP's Datawell buoys, NDBC's own buoy profilers (2003 to 2013) and the OOI Coastal Pioneer Array's profilers and
single-point meters.

Each reading is resolved onto the station's axis and across it, and each part averaged by the hour (the hour it starts
in), in knots, as meters.py does for Groton: ``kt`` along the axis and ``x_kt`` across it (positive 90 degrees
clockwise of the axis). The axis is the flood direction where the operator states one (CO-OPS), else true north, so
``kt`` is then the northward part and ``x_kt`` the eastward part. A gap stays a gap: no hour is filled.

The first pass (``history``) asks each server one request at a time, at most one month per request (CO-OPS: one bin
per request), and keeps each request's hourly result on disk, so a stopped pass resumes where it stopped. Every
request is logged with its server, seconds and bytes. ``publish`` writes one file per station and year to the tile
store (R2), ``shelf/v1/currents/<id>/<year>.json``, and the station list ``shelf/v1/currents/stations.json``; nothing
here writes to Workers KV.
"""

from __future__ import annotations

import gzip
import hashlib
import io
import json
import logging
import math
import os
import re
import time
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote, urlsplit

import numpy as np
import pandas as pd
import requests

from .build import shelf_bbox

log = logging.getLogger(__name__)

REGISTRY = Path(os.environ.get("LHZN_BLUE_SHELF_CURRENTS", Path(__file__).resolve().parents[3] / "stations" / "shelf-currents.json"))
PREFIX = "shelf/v1/currents"
USER_AGENT = "lhzn-blue-jobs/1.0 (+https://longhorizon.blue)"
BBOX = tuple(shelf_bbox())  # west, south, east, north: stations/northeast-shelf.json's waterway.bbox
CMS_TO_KT = 0.01943844
SCALE = 100  # files hold hundredths of a knot as integers
MAX_CMS = 400.0  # faster than any current in the domain's records: a bad ping
LIVE_DAYS = 30  # a station whose newest record is younger than this at registry time is polled live
MIN_INTERVAL_S = 1.0  # between requests to one server
RETRIES = (2.0, 8.0, 30.0)  # seconds before each retry of a failed request
YEAR_MAX_AGE = 3600
STATIONS_MAX_AGE = 900

COOPS_API = "https://api.tidesandcurrents.noaa.gov/api/prod/datagetter"
COOPS_MD = "https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi"
NERACOOS = "https://data.neracoos.org/erddap"
OOI = "https://erddap.dataexplorer.oceanobservatories.org/erddap"
CDIP = "https://thredds.cdip.ucsd.edu/thredds"
NDBC = "https://www.ndbc.noaa.gov"


# ---------------------------------------------------------------------------------------------
# A polite client: one request at a time per server, logged


class NoData(Exception):
    """The server answered that the window holds no records."""


@dataclass
class Client:
    """Sequential HTTP with a minimum interval per server, retries on failure, and a request log. ``cache`` (a
    directory) keeps metadata answers on disk; data requests are cached as hourly chunks instead (``Pass``)."""

    cache: Path | None = None
    min_interval: float = MIN_INTERVAL_S
    session: requests.Session = field(default_factory=requests.Session)
    stats: dict = field(default_factory=dict)
    _last: dict = field(default_factory=dict)

    def get(self, url: str, cache: bool = False, timeout: int = 300, binary: bool = False):
        f = self.cache / "http" / (hashlib.sha1(url.encode()).hexdigest() + ".txt") if cache and self.cache else None
        if f is not None and f.exists():
            return f.read_text()
        host = urlsplit(url).netloc
        text = None
        for attempt in range(len(RETRIES) + 1):
            wait = self.min_interval - (time.monotonic() - self._last.get(host, -1e9))
            if wait > 0:
                time.sleep(wait)
            t0 = time.monotonic()
            try:
                r = self.session.get(url, headers={"User-Agent": USER_AGENT}, timeout=timeout)
                status, body = r.status_code, (r.content if binary and r.status_code == 200 else r.text)
            except requests.RequestException as exc:
                status, body = None, str(exc)
            self._last[host] = time.monotonic()
            s = self.stats.setdefault(host, {"requests": 0, "seconds": 0.0, "bytes": 0, "failures": 0})
            s["requests"] += 1
            s["seconds"] += self._last[host] - t0
            s["bytes"] += len(body or "")
            if status == 200:
                text = body
                break
            if status in (400, 404) and _no_data(body):
                raise NoData(url)
            s["failures"] += 1
            if status is not None and 400 <= status < 500 and status != 429:
                raise RuntimeError(f"HTTP {status} {url}: {body[:200]}")
            if attempt == len(RETRIES):
                raise RuntimeError(f"HTTP {status} {url}: {(body or '')[:200]}")
            time.sleep(RETRIES[attempt])
        if f is not None and not binary:
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_text(text)
        return text

    def summary(self) -> str:
        return "; ".join(f"{h}: {s['requests']} requests, {s['seconds']:.0f} s, {s['bytes'] / 1e6:.1f} MB, {s['failures']} failed"
                         for h, s in sorted(self.stats.items()))


def _no_data(body: str) -> bool:
    return bool(re.search(r"no matching results|nRows = 0|No data was found|FileNotFound", body or "", re.I))


# ---------------------------------------------------------------------------------------------
# Hours and components


def months(first: str, last: str) -> list[pd.Timestamp]:
    """The first instant of each UTC month from the month holding ``first`` to the one holding ``last``."""
    a, b = (pd.Timestamp(x[:10]) for x in (first, last))
    return list(pd.date_range(a.replace(day=1), b.replace(day=1), freq="MS", tz="UTC"))


def uv_from_speed_dir(speed, toward_deg):
    """East and north parts from speed and the direction the water moves toward (degrees true)."""
    rad = np.deg2rad(np.asarray(toward_deg, dtype=float))
    s = np.asarray(speed, dtype=float)
    return s * np.sin(rad), s * np.cos(rad)


def hourly(raw: pd.DataFrame) -> pd.DataFrame:
    """Readings [time, bin, u, v] (cm/s) as hourly means per bin: [time, bin, u, v, n]. Readings faster than MAX_CMS
    or missing a part are dropped first; an hour with no reading is absent (never filled)."""
    if raw.empty:
        return pd.DataFrame(columns=["time", "bin", "u", "v", "n"])
    df = raw[["time", "bin", "u", "v"]].copy()
    df["time"] = pd.to_datetime(df["time"], utc=True)
    ok = df["u"].notna() & df["v"].notna() & (np.hypot(df["u"], df["v"]) <= MAX_CMS)
    df = df[ok]
    if df.empty:
        return pd.DataFrame(columns=["time", "bin", "u", "v", "n"])
    df["time"] = df["time"].dt.floor("h")
    g = df.groupby(["time", "bin"], sort=True)
    out = g[["u", "v"]].mean()
    out["n"] = g.size()
    return out.reset_index()


def rotate(u, v, axis_deg: float) -> tuple[np.ndarray, np.ndarray]:
    """Along the axis (toward axis_deg, degrees true) and across it (positive 90 degrees clockwise), same units."""
    a = math.radians(axis_deg)
    u, v = np.asarray(u, dtype=float), np.asarray(v, dtype=float)
    return u * math.sin(a) + v * math.cos(a), u * math.cos(a) - v * math.sin(a)


# ---------------------------------------------------------------------------------------------
# Fetchers: one request each, returning readings [time, bin, depth, u, v] in cm/s


def _csv(text: str) -> pd.DataFrame:
    """An ERDDAP .csv answer (a units row under the header)."""
    lines = text.splitlines()
    return pd.read_csv(io.StringIO("\n".join(lines[:1] + lines[2:])))


def _stamp(t: pd.Timestamp) -> str:
    return t.strftime("%Y-%m-%dT%H:%M:%SZ")


def _coops_json(text: str) -> dict:
    """CO-OPS JSON. The datagetter writes the station name into ``metadata`` without escaping its quotes
    (DEB2106, 'Big Stone Beach Anchorage "G" buoy'); when the answer does not parse, the metadata object is dropped."""
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return json.loads(re.sub(r'^\s*\{\s*"metadata"\s*:\s*\{.*?\}\s*,\s*(?="data")', "{", text, count=1, flags=re.S))


def fetch_coops(client: Client, st: dict, bin_: str, a: pd.Timestamp, b: pd.Timestamp) -> pd.DataFrame:
    """One bin's readings for [a, b) (at most 31 days)."""
    end = b - pd.Timedelta(minutes=1)
    url = (f"{COOPS_API}?product=currents&station={st['access']['station']}&bin={bin_}&begin_date={a:%Y%m%d %H:%M}"
           f"&end_date={end:%Y%m%d %H:%M}&time_zone=gmt&units=metric&format=json&application=lhzn-blue").replace(" ", "%20")
    try:
        j = _coops_json(client.get(url))
    except NoData:
        return _empty()
    if "error" in j:
        if _no_data(j["error"].get("message", "")):
            return _empty()
        raise RuntimeError(f"CO-OPS {st['id']} bin {bin_}: {j['error'].get('message', '')[:200]}")
    rows = j.get("data") or []
    if not rows:
        return _empty()
    df = pd.DataFrame(rows)
    s = pd.to_numeric(df["s"], errors="coerce")
    u, v = uv_from_speed_dir(s, pd.to_numeric(df["d"], errors="coerce"))
    return pd.DataFrame({"time": pd.to_datetime(df["t"], utc=True), "bin": str(bin_), "depth": np.nan, "u": u, "v": v})


def fetch_erddap(client: Client, acc: dict, a: pd.Timestamp, b: pd.Timestamp) -> pd.DataFrame:
    """A month of an ERDDAP current dataset; ``access.form`` says how it publishes the current: ``uv`` (current_u,
    current_v in cm/s, with current_speed_qc and current_direction_qc where the dataset has them: both 0 kept, since
    the server's own u and v flags pass an hour whose speed failed), ``speed_dir`` (speed in m/s and the direction
    toward) or ``ooi_adcp`` / ``ooi_point`` (east and north in m/s, screened as shelf_obs does)."""
    form = acc["form"]
    cols = acc["columns"]
    q = ",".join(cols) + f"&time>={_stamp(a)}&time<{_stamp(b)}"
    if form == "ooi_adcp":  # the server's hourly means of the rows inside the error-velocity and speed limits
        from .shelf_obs import EVL_MAX, MAX_SPEED
        q += (f"&velprof_evl>={-EVL_MAX}&velprof_evl<={EVL_MAX}&eastward_sea_water_velocity>={-MAX_SPEED}"
              f"&eastward_sea_water_velocity<={MAX_SPEED}&northward_sea_water_velocity>={-MAX_SPEED}"
              f"&northward_sea_water_velocity<={MAX_SPEED}" + quote('&orderByMean("z,time/1hour")', safe="&=/"))
    url = f"{acc['server']}/tabledap/{acc['dataset']}.csv?{q}"
    try:
        df = _csv(client.get(url))
    except NoData:
        return _empty()
    if df.empty:
        return _empty()
    t = pd.to_datetime(df["time"], utc=True)
    if form == "uv":
        u, v = df["current_u"].astype(float), df["current_v"].astype(float)
        for c in ("current_speed_qc", "current_direction_qc"):
            if c in df:
                bad = df[c].fillna(9) != 0
                u, v = u.mask(bad), v.mask(bad)
        depth = df["depth"].astype(float) if "depth" in df else pd.Series(acc.get("depth_m", np.nan), index=df.index)
    elif form == "speed_dir":
        spd, dirn = cols[-2], cols[-1]
        u, v = uv_from_speed_dir(df[spd].astype(float) * 100.0, df[dirn].astype(float))
        if acc.get("direction") == "from":
            u, v = -u, -v
        depth = df["depth"].astype(float) if "depth" in df else pd.Series(acc.get("depth_m", np.nan), index=df.index)
    elif form in ("ooi_adcp", "ooi_point"):
        u = df["eastward_sea_water_velocity"].astype(float) * 100.0
        v = df["northward_sea_water_velocity"].astype(float) * 100.0
        if form == "ooi_point":
            for c, part in (("eastward_sea_water_velocity_qc_agg", "u"), ("northward_sea_water_velocity_qc_agg", "v")):
                if c in df:  # QARTOD aggregate: 3 suspect, 4 fail
                    bad = df[c].isin([3, 4])
                    u, v = (u.mask(bad), v) if part == "u" else (u, v.mask(bad))
            depth = pd.Series(acc.get("depth_m", np.nan), index=df.index)
        else:
            depth = -df["z"].astype(float)
    else:
        raise ValueError(f"unknown ERDDAP form {form}")
    out = pd.DataFrame({"time": t, "depth": np.asarray(depth, dtype=float), "u": np.asarray(u, dtype=float), "v": np.asarray(v, dtype=float)})
    if form == "ooi_adcp":
        out = _ooi_surface_band(out, acc.get("bin_m", 4.0))
    out["bin"] = acc["key"] if acc.get("key") else _depth_keys(out["depth"], acc.get("bin_m"))
    return out


def _ooi_surface_band(df: pd.DataFrame, dz: float) -> pd.DataFrame:
    """Drop the bins lost to the surface reflection (shelf_obs.SIDELOBE of the instrument's depth plus one bin)."""
    from .shelf_obs import SIDELOBE

    ok = df["u"].notna() & df["v"].notna()
    if not ok.any():
        return df[ok]
    top = SIDELOBE * (float(df.loc[ok, "depth"].max()) + dz) + dz
    return df[ok & (df["depth"] >= top)]


def _depth_keys(depth: pd.Series, bin_m: float | None) -> pd.Series:
    """Bin keys from depths: snapped to whole bin sizes where the bins move between deployments (bin_m), else the
    depth as published, in meters; "0" where the depth is unknown."""
    d = depth.astype(float)
    if bin_m:
        d = (d / bin_m).round() * bin_m
    return d.round(1).map(lambda x: "0" if not np.isfinite(x) else (f"{x:.0f}" if float(x).is_integer() else f"{x:.1f}"))


def cdip_times(client: Client, path: str) -> np.ndarray:
    """A CDIP file's acmTime (epoch seconds), one request."""
    text = client.get(f"{CDIP}/dodsC/{path}.ascii?acmTime")
    return _dap_array(text, "acmTime")


def _dap_array(text: str, name: str) -> np.ndarray:
    """One array from an OPeNDAP .ascii answer (``name[n]`` then comma-separated values)."""
    m = re.search(rf"^{re.escape(name)}(?:\.{re.escape(name)})?\[\d+\]\s*\n(.*?)(?:\n\s*\n|\Z)", text, re.S | re.M)
    if not m:
        return np.zeros(0)
    vals = [x for x in re.split(r"[,\s]+", m.group(1).strip()) if x]
    return np.asarray(vals, dtype=float)


def fetch_cdip(client: Client, st: dict, path: str, times: np.ndarray, a: pd.Timestamp, b: pd.Timestamp) -> pd.DataFrame:
    """A month of a CDIP file's acoustic current meter, by index range on its acmTime: primary flag 1 (good) kept."""
    lo, hi = np.searchsorted(times, a.timestamp()), np.searchsorted(times, b.timestamp())
    if hi <= lo:
        return _empty()
    r = f"[{lo}:1:{hi - 1}]"
    text = client.get(f"{CDIP}/dodsC/{path}.ascii?acmSpeed{r},acmDirection{r},acmFlagPrimary{r}")
    spd, dirn, flag = (_dap_array(text, n) for n in ("acmSpeed", "acmDirection", "acmFlagPrimary"))
    n = min(len(spd), len(dirn), len(flag), hi - lo)
    good = flag[:n] == 1
    u, v = uv_from_speed_dir(np.where(good, spd[:n] * 100.0, np.nan), dirn[:n])
    t = pd.to_datetime(times[lo:lo + n], unit="s", utc=True)
    return pd.DataFrame({"time": t, "bin": "1", "depth": st["access"].get("depth_m", 1.0), "u": u, "v": v})


def parse_ndbc_adcp(text: str) -> pd.DataFrame:
    """An NDBC ADCP text file (realtime .adcp or a historical year): DEPnn, DIRnn, SPDnn columns, cm/s and degrees
    toward; 999 and 9999 are missing. A file without a header (44070's 2008) is read in the usual layout: year, month,
    day, hour, minute, then a depth, direction and speed for each bin."""
    lines = [ln for ln in text.splitlines() if ln.strip()]
    rows = [ln.split() for ln in lines if not ln.startswith("#") and "DEP01" not in ln and ln.split()[0].isdigit()]
    if not rows:
        return _empty()
    head = next((ln for ln in lines if "DEP01" in ln), None)
    if head is not None:
        names = [{"YYYY": "YY", "HH": "hh", "MN": "mm"}.get(n, n) for n in head.lstrip("#").split()]  # 2003 files: YYYY, HH
    else:
        width = max(len(r) for r in rows)
        if (width - 5) % 3 or width < 8:
            return _empty()
        names = ["YY", "MM", "DD", "hh", "mm"] + [f"{c}{k:02d}" for k in range(1, (width - 5) // 3 + 1) for c in ("DEP", "DIR", "SPD")]
    df = pd.DataFrame([r[: len(names)] for r in rows], columns=names[: max(len(r) for r in rows)]).apply(pd.to_numeric, errors="coerce")
    ycol = "YY" if "YY" in df else names[0]
    year = df[ycol].where(df[ycol] > 100, df[ycol] + 1900)
    t = pd.to_datetime(dict(year=year, month=df["MM"], day=df["DD"], hour=df["hh"], minute=df.get("mm", 0)), utc=True)
    out = []
    for k in range(1, 100):
        dep, dirn, spd = f"DEP{k:02d}", f"DIR{k:02d}", f"SPD{k:02d}"
        if dep not in df:
            break
        s = df[spd].where(~df[spd].isin([999, 9999]))
        d = df[dirn].where(~df[dirn].isin([999, 9999]))
        z = df[dep].where(~df[dep].isin([999, 9999]))
        u, v = uv_from_speed_dir(s, d)
        out.append(pd.DataFrame({"time": t, "depth": z, "u": u, "v": v}))
    df = pd.concat(out, ignore_index=True).dropna(subset=["depth"])
    df["bin"] = _depth_keys(df["depth"], None)
    return df


def _empty() -> pd.DataFrame:
    return pd.DataFrame(columns=["time", "bin", "depth", "u", "v"])


# ---------------------------------------------------------------------------------------------
# The first pass: request units, cached hourly chunks


def history_bin(st: dict) -> int:
    """A PORTS meter's bin for a past kept at one bin: the operator's real-time bin, else the middle good bin."""
    acc = st["access"]
    return int(acc["realtime_bin"]) if acc.get("realtime_bin") else int(acc["bins"][len(acc["bins"]) // 2])


def units(st: dict, through: pd.Timestamp, profiles_from: pd.Timestamp | None = None) -> list[tuple[str, pd.Timestamp, pd.Timestamp, str]]:
    """The requests a station's whole record takes, as (unit key, start, end, bin or file): one month each (one bin
    each for CO-OPS; one year file each for NDBC's historical profiles). With ``profiles_from``, a PORTS meter's months
    before it take its real-time bin only (``history_bin``)."""
    acc = st["access"]
    last = st.get("last") or _stamp(through)
    out = []
    if st["src"] == "ndbc":
        for year, name in sorted(acc["files"].items()):
            a = pd.Timestamp(f"{year}-01-01", tz="UTC")
            out.append((f"{year}", a, a + pd.DateOffset(years=1), name))
        return out
    spans = acc.get("spans") or [[st["first"], last]]
    seen = set()
    for first, end in spans:
        for m in months(first, end or last):
            if m in seen or m > through:
                continue
            seen.add(m)
            nxt = m + pd.DateOffset(months=1)
            if st["src"] == "coops":
                ports = st.get("program", "").startswith("ports")
                bins = [history_bin(st)] if ports and profiles_from is not None and nxt <= profiles_from else acc["bins"]
                out += [(f"{m:%Y-%m}_b{b}", m, nxt, str(b)) for b in bins]
            elif st["src"] == "cdip":
                out += [(f"{m:%Y-%m}_{Path(p).name}", m, nxt, p) for p in acc["files"] if _file_covers(acc, p, m, nxt)]
            else:
                out += [(f"{m:%Y-%m}_d{i}", m, nxt, str(i)) for i, ds in enumerate(acc["datasets"]) if _ds_covers(ds, m, nxt)]
    return out


def _ds_covers(ds: dict, a: pd.Timestamp, b: pd.Timestamp) -> bool:
    first, last = ds.get("first"), ds.get("last")
    return (not first or pd.Timestamp(first) < b) and (not last or pd.Timestamp(last) >= a)


def _file_covers(acc: dict, path: str, a: pd.Timestamp, b: pd.Timestamp) -> bool:
    span = (acc.get("file_spans") or {}).get(path)
    if not span:
        return True
    return pd.Timestamp(span[0], tz="UTC") < b and pd.Timestamp(span[1], tz="UTC") >= a


@dataclass
class Pass:
    """The first pass's state on disk: ``<root>/chunks/<station>/<unit>.csv.gz`` (hourly u, v, n per bin, cm/s), an
    empty file for a unit the server answered with no records, and ``requests.jsonl`` (one line per unit fetched)."""

    root: Path
    client: Client

    def chunk(self, sid: str, unit: str) -> Path:
        return self.root / "chunks" / sid / f"{unit}.csv.gz"

    def run(self, stations: list[dict], through: pd.Timestamp, budget: int | None = None, refetch_from: pd.Timestamp | None = None,
            profiles_from: pd.Timestamp | None = None) -> dict:
        """Fetch every unit not on disk (and those starting at or after refetch_from, the months still filling), at
        most ``budget`` units. Returns counts."""
        done = fetched = empty = failed = 0
        cdip_times_cache: dict[str, np.ndarray] = {}
        log_path = self.root / "requests.jsonl"
        log_path.parent.mkdir(parents=True, exist_ok=True)
        for st in stations:
            for unit, a, b, what in units(st, through, profiles_from):
                path = self.chunk(st["id"], unit)
                fresh = refetch_from is not None and a >= refetch_from.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
                if path.exists() and not fresh:
                    done += 1
                    continue
                if budget is not None and fetched >= budget:
                    return {"done": done, "fetched": fetched, "empty": empty, "failed": failed, "stopped": True}
                t0 = time.monotonic()
                before = (sum(s["requests"] for s in self.client.stats.values()), sum(s["bytes"] for s in self.client.stats.values()))
                try:
                    if st["src"] == "coops":
                        raw = fetch_coops(self.client, st, what, a, b)
                    elif st["src"] == "cdip":
                        if what not in cdip_times_cache:
                            cdip_times_cache[what] = cdip_times(self.client, what)
                        raw = fetch_cdip(self.client, st, what, cdip_times_cache[what], a, b)
                    elif st["src"] == "ndbc":
                        try:
                            body = self.client.get(f"{NDBC}/data/historical/adcp/{what}", binary=True)
                            raw = parse_ndbc_adcp(gzip.decompress(body).decode("latin-1") if what.endswith(".gz") else body.decode("latin-1"))
                        except NoData:
                            raw = _empty()
                    else:
                        raw = fetch_erddap(self.client, st["access"]["datasets"][int(what)], a, b)
                except Exception as exc:
                    failed += 1
                    log.warning("%s %s failed: %s", st["id"], unit, exc)
                    self._log(log_path, st["id"], unit, t0, before, error=str(exc)[:200])
                    continue
                h = hourly(raw)
                depths = raw.groupby("bin")["depth"].median() if not raw.empty else pd.Series(dtype=float)
                h["depth"] = h["bin"].map(depths) if not h.empty else []
                path.parent.mkdir(parents=True, exist_ok=True)
                tmp = path.with_suffix(".tmp")
                if h.empty:
                    tmp.write_bytes(b"")
                    empty += 1
                else:
                    h.assign(u=h["u"].round(2), v=h["v"].round(2)).to_csv(tmp, index=False, compression="gzip")
                tmp.replace(path)
                fetched += 1
                self._log(log_path, st["id"], unit, t0, before, rows=int(len(raw)), hours=int(len(h)))
        return {"done": done, "fetched": fetched, "empty": empty, "failed": failed, "stopped": False}

    def _log(self, path: Path, sid: str, unit: str, t0: float, before: tuple[int, int], **extra) -> None:
        n = sum(s["requests"] for s in self.client.stats.values()) - before[0]
        nbytes = sum(s["bytes"] for s in self.client.stats.values()) - before[1]
        line = {"t": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "station": sid, "unit": unit,
                "requests": n, "bytes": nbytes, "seconds": round(time.monotonic() - t0, 2), **extra}
        with path.open("a") as f:
            f.write(json.dumps(line) + "\n")

    def hours(self, sid: str) -> pd.DataFrame:
        """Every chunk of a station, as one frame [time, bin, u, v, n, depth]; a later chunk wins an hour both hold."""
        d = self.root / "chunks" / sid
        frames = []
        for p in sorted(d.glob("*.csv.gz")) if d.exists() else []:
            if p.stat().st_size:
                frames.append(pd.read_csv(p, dtype={"bin": str}))
        if not frames:
            return pd.DataFrame(columns=["time", "bin", "u", "v", "n", "depth"])
        df = pd.concat(frames, ignore_index=True)
        df["time"] = pd.to_datetime(df["time"], utc=True)
        return df.drop_duplicates(["time", "bin"], keep="last").sort_values(["time", "bin"])


# ---------------------------------------------------------------------------------------------
# Files


def _bin_order(st: dict, keys: list[str]) -> list[str]:
    """CO-OPS bins by number; others by depth, the named point meters (no fixed depth) last."""
    def depth(k: str) -> float:
        try:
            return float(k)
        except ValueError:
            return math.inf
    if st["src"] == "coops":
        return sorted(keys, key=lambda k: int(k))
    return sorted(keys, key=lambda k: (depth(k), k))


def bins_meta(st: dict, df: pd.DataFrame) -> list[dict]:
    """The station's bins in file order: key, and depth below the surface or distance from the meter (m)."""
    keys = _bin_order(st, sorted(set(df["bin"].astype(str))))
    known = {str(b["n"]): b for b in st["access"].get("bin_info", [])}
    depth = df.groupby("bin")["depth"].median() if "depth" in df else {}
    out = []
    for k in keys:
        b = {"key": k}
        info = known.get(k)
        if info and info.get("depth") is not None:
            b["depth_m"] = info["depth"]
        elif info and info.get("dist") is not None:
            b["dist_m"] = info["dist"]
        elif k in depth and np.isfinite(depth[k]) and k != "0" and depth[k] > 0:
            b["depth_m"] = round(float(depth[k]), 1)
        if st["access"].get("labels", {}).get(k):
            b["label"] = st["access"]["labels"][k]
        out.append(b)
    return out


def year_doc(st: dict, df: pd.DataFrame, year: int, bins: list[dict]) -> dict | None:
    """One year of a station from hourly u, v: per bin, hourly ``kt`` and ``x_kt`` in hundredths of a knot (None
    where the hour holds no reading), from the first hour holding one to the last."""
    return ax_year_doc(st, ax_frame(st, df), year, bins)


def month_hours(times) -> dict[str, int]:
    """Hours holding a reading at any bin, per UTC month: {"YYYY-MM": hours}."""
    t = pd.Series(pd.to_datetime(pd.Series(times), utc=True).dt.floor("h").unique())
    if t.empty:
        return {}
    return {k: int(v) for k, v in sorted(t.dt.strftime("%Y-%m").value_counts().items())}


def months_doc(counts: dict[str, int]) -> dict | None:
    """A station's coverage for stations.json: hours per month from its first month to its last, 0 where a month
    holds none ({"from": "YYYY-MM", "h": [...]})."""
    keys = sorted(k for k, v in counts.items() if v)
    if not keys:
        return None
    return {"from": keys[0], "h": [int(counts.get(str(p), 0)) for p in pd.period_range(keys[0], keys[-1], freq="M")]}


def months_counts(doc: dict | None) -> dict[str, int]:
    """months_doc's inverse: the months holding hours."""
    if not doc:
        return {}
    return {str(p): h for p, h in zip(pd.period_range(doc["from"], periods=len(doc["h"]), freq="M"), doc["h"]) if h}


def station_entry(st: dict, df: pd.DataFrame, bins: list[dict], years: list[int]) -> dict:
    keep = ("id", "src", "name", "operator", "lat", "lon", "kind", "status", "cadence_s", "axis_deg", "axis", "url", "project")
    out = {k: st[k] for k in keep if st.get(k) is not None}
    out["first"] = _stamp(df["time"].min()) if not df.empty else None
    out["last"] = _stamp(df["time"].max()) if not df.empty else None
    out["years"] = years
    out["months"] = months_doc(month_hours(df["time"])) if not df.empty else None
    out["bins"] = bins
    if bins:
        out["kind"] = "profile" if len(bins) > 1 else "point"
    return out


def newer_hours(ts, st: dict, df: pd.DataFrame, now: pd.Timestamp) -> pd.DataFrame:
    """The store's hours from each bin's newest hour in the pass on, as [time, bin, a, x, depth]: what the hourly poll
    has added since the pass was fetched (the pass's newest hour may be partial, so the store's wins it)."""
    newest = df.groupby(df["bin"].astype(str))["time"].max()
    docs = [_get_json(ts, f"{PREFIX}/{st['id']}/{y}.json") for y in range(newest.min().year if len(newest) else now.year, now.year + 1)]
    held = pd.concat([doc_frame(d) for d in docs], ignore_index=True)
    depth = {b["key"]: b["depth_m"] for d in docs if d for b in d["bins"] if b.get("depth_m") is not None}
    since = held["bin"].map(newest)
    held = held[since.isna() | (held["time"] >= since)]
    return held.assign(depth=held["bin"].map(depth).astype(float))


def publish(ts, pass_: Pass, stations: list[dict], only_years: set[int] | None = None, merge: bool = False) -> dict:
    """Year files and the station list on the tile store. ``only_years`` limits the year files written (the live
    job's current year). A reporting station keeps the hours the hourly poll has added since the pass was fetched
    (``newer_hours``). The station list is written whole from ``stations``; with ``merge`` (some stations only) the
    list on the store, read again just before the write, keeps its other entries."""
    entries, written = [], 0
    for st in stations:
        df = pass_.hours(st["id"])
        ax = ax_frame(st, df)
        if st.get("status") == "live":
            newer = newer_hours(ts, st, df, pd.Timestamp.now(tz="UTC"))
            ax = pd.concat([ax, newer[["time", "bin", "a", "x"]]], ignore_index=True).drop_duplicates(["time", "bin"], keep="last")
            df = pd.concat([df[["time", "bin", "depth"]], newer[["time", "bin", "depth"]]], ignore_index=True)
        bins = bins_meta(st, df) if not df.empty else []
        years = sorted({t.year for t in df["time"]}) if not df.empty else []
        for year in years:
            if only_years is not None and year not in only_years:
                continue
            doc = ax_year_doc(st, ax, year, bins)
            if doc:
                ts.put(f"{PREFIX}/{st['id']}/{year}.json", json.dumps(doc, separators=(",", ":")).encode(), YEAR_MAX_AGE, "application/json")
                written += 1
        entry = station_entry(st, df, bins, years)
        last = latest(st, ax) if st.get("status") == "live" else None
        entries.append({**entry, "last_obs": last} if last else entry)
    if merge:
        mine = {e["id"]: e for e in entries}
        listed = (_get_json(ts, f"{PREFIX}/stations.json") or {}).get("stations", [])
        entries = [mine.pop(e["id"], e) for e in listed] + list(mine.values())
    doc = {"schema": 1, "generated_at": _stamp(pd.Timestamp.now(tz="UTC")), "bbox": list(BBOX), "units": "kt",
           "note": "Hourly means of each reading's part along the station's axis (kt) and across it (x_kt, 90 degrees "
                   "clockwise), in hundredths of a knot. The axis is the flood direction for CO-OPS meters and true north "
                   "for the others. A missing hour is null: no gap is filled. months: hours holding a reading per UTC "
                   "month, from the station's first month.",
           "stations": entries}
    ts.put(f"{PREFIX}/stations.json", json.dumps(doc, separators=(",", ":")).encode(), STATIONS_MAX_AGE, "application/json")
    return {"year_files": written, "stations": len(entries)}


def load() -> list[dict]:
    return json.loads(REGISTRY.read_text())["stations"]


# ---------------------------------------------------------------------------------------------
# Live: the hourly poll of the stations still reporting (region.py's northeast-shelf live job)

LIVE_FETCH_HOURS = 6  # each poll asks again for the last 6 hours (late readings), more after missed runs
LIVE_MAX_DAYS = 28  # at most this far back, so a window stays one request
LIVE_BUDGET_S = 420.0  # seconds of the hourly job this poll may take; stations not reached wait for the next run
CDIP_TAIL_PAD = 24  # acmTime entries asked beyond the window's expected count
# A PORTS profiler answers one bin a request, and requests to one server are a second apart: up to 29 requests a
# station. Its history bin is polled every hour, the other bins on hours divisible by this (their window starts
# at their own newest held hour, so a missed run is caught up).
PROFILE_EVERY_H = 3


def ledger_series(st: dict, part: str = "") -> tuple[str, str]:
    """The receipt ledger's (src, ds) for a live station's poll, as sources_registry names it."""
    acc = st["access"]
    if st["src"] == "coops":
        return "coops", f"{acc['station']}/currents"
    if st["src"] == "cdip":
        return "cdip", f"{acc['station']}p1/acm"
    if st["src"] == "ooi":
        return "ooi", part
    return "neracoos", part


def fetch_cdip_recent(client: Client, st: dict, a: pd.Timestamp, b: pd.Timestamp) -> pd.DataFrame:
    """The real-time file's acoustic current meter readings for [a, b): the file's length from its .dds, then the tail
    of acmTime and the matching values (three requests, however long the deployment)."""
    path = next(p for p in st["access"]["files"] if "/realtime/" in p)
    m = re.search(r"acmTime\[acmTime = (\d+)\]", client.get(f"{CDIP}/dodsC/{path}.dds"))
    n = int(m.group(1)) if m else 0
    if n == 0:
        return _empty()
    k = min(n, int((b - a).total_seconds() // (st.get("cadence_s") or 1800)) + CDIP_TAIL_PAD)
    lo = n - k
    tail = _dap_array(client.get(f"{CDIP}/dodsC/{path}.ascii?acmTime[{lo}:1:{n - 1}]"), "acmTime")
    return fetch_cdip(client, st, path, np.concatenate([np.full(lo, -np.inf), tail]), a, b)


def fetch_window(client: Client, st: dict, a: pd.Timestamp, b: pd.Timestamp, bins: list | None = None) -> pd.DataFrame:
    """A live station's readings for [a, b), every bin (or ``bins``, CO-OPS) and dataset, each request inside its
    own ledger poll."""
    from . import ledger

    frames = []
    if st["src"] == "coops":
        src, ds = ledger_series(st)
        for b_ in (st["access"]["bins"] if bins is None else bins):
            with ledger.poll(src, ds, a.to_pydatetime(), b.to_pydatetime()) as p:
                raw = fetch_coops(client, st, str(b_), a, b)
                p.received(raw, key_col="bin", value_cols=["u", "v"])
            frames.append(raw)
    elif st["src"] == "cdip":
        src, ds = ledger_series(st)
        with ledger.poll(src, ds, a.to_pydatetime(), b.to_pydatetime()) as p:
            raw = fetch_cdip_recent(client, st, a, b)
            p.received(raw, key_col=None, value_cols=["u", "v"])
        frames.append(raw)
    else:
        for acc in st["access"]["datasets"]:
            if acc.get("last") and pd.Timestamp(acc["last"]) < a - pd.Timedelta(days=LIVE_DAYS):
                continue  # a dataset of the station that has ended (an OOI mooring's retired instrument)
            src, ds = ledger_series(st, acc["dataset"])
            with ledger.poll(src, ds, a.to_pydatetime(), b.to_pydatetime()) as p:
                raw = fetch_erddap(client, acc, a, b)
                p.received(raw, key_col="depth" if raw["depth"].notna().any() else None, value_cols=["u", "v"])
            frames.append(raw)
    frames = [f for f in frames if not f.empty]
    return pd.concat(frames, ignore_index=True) if frames else _empty()


def doc_frame(doc: dict | None) -> pd.DataFrame:
    """A year file back as [time, bin, a, x] (hundredths of a knot along and across the axis), missing hours dropped."""
    if not doc or not doc.get("n"):
        return pd.DataFrame({"time": pd.to_datetime([], utc=True), "bin": [], "a": [], "x": []})
    idx = pd.date_range(pd.Timestamp(doc["t0"]), periods=doc["n"], freq="h")
    frames = []
    for b, kt, xk in zip(doc["bins"], doc["kt"], doc["x_kt"]):
        f = pd.DataFrame({"time": idx, "bin": b["key"],
                          "a": np.array([np.nan if v is None else v for v in kt], dtype=float),
                          "x": np.array([np.nan if v is None else v for v in xk], dtype=float)})
        frames.append(f.dropna(subset=["a", "x"], how="all"))
    return pd.concat(frames, ignore_index=True)


def ax_frame(st: dict, hours: pd.DataFrame) -> pd.DataFrame:
    """Hourly u, v (cm/s) as [time, bin, a, x]: hundredths of a knot along and across the station's axis."""
    if hours.empty:
        return pd.DataFrame({"time": pd.to_datetime([], utc=True), "bin": [], "a": [], "x": []})
    along, across = rotate(hours["u"], hours["v"], st["axis_deg"])
    return pd.DataFrame({"time": pd.to_datetime(hours["time"], utc=True).to_numpy(), "bin": hours["bin"].astype(str).to_numpy(),
                         "a": np.round(along * CMS_TO_KT * SCALE), "x": np.round(across * CMS_TO_KT * SCALE)})


def ax_year_doc(st: dict, ax: pd.DataFrame, year: int, bins: list[dict]) -> dict | None:
    """One year of a station from an [time, bin, a, x] frame (hundredths of a knot), as year_doc writes it."""
    y = ax[(ax["time"] >= pd.Timestamp(f"{year}-01-01", tz="UTC")) & (ax["time"] < pd.Timestamp(f"{year + 1}-01-01", tz="UTC"))]
    if y.empty:
        return None
    idx = pd.date_range(y["time"].min(), y["time"].max(), freq="h")
    kt, x_kt = [], []
    for b in bins:
        s = y[y["bin"] == b["key"]].set_index("time")
        kt.append([None if not np.isfinite(v) else int(v) for v in s["a"].reindex(idx).to_numpy(dtype=float)])
        x_kt.append([None if not np.isfinite(v) else int(v) for v in s["x"].reindex(idx).to_numpy(dtype=float)])
    return {"schema": 1, "id": st["id"], "year": year, "t0": _stamp(idx[0]), "step": 3600, "n": len(idx),
            "axis_deg": st["axis_deg"], "axis": st["axis"], "scale": 1 / SCALE, "units": "kt",
            "bins": bins, "kt": kt, "x_kt": x_kt}


def latest(st: dict, ax: pd.DataFrame) -> dict | None:
    """The newest hour's reading at the real-time bin (CO-OPS) or the shallowest bin holding one: speed (kt) and the
    direction toward (degrees true)."""
    rows = ax.dropna(subset=["a", "x"])
    if rows.empty:
        return None
    newest = rows["time"].max()
    rows = rows[rows["time"] == newest]
    keys = list(rows["bin"])
    rt = str(st["access"].get("realtime_bin")) if st["src"] == "coops" and st["access"].get("realtime_bin") else None
    pick = rt if rt in keys else _bin_order(st, keys)[0]
    r = rows[rows["bin"] == pick].iloc[0]
    a, x = float(r["a"]) / SCALE, float(r["x"]) / SCALE
    return {"time": _stamp(newest), "bin": pick, "spd_kt": round(math.hypot(a, x), 2),
            "dir_deg": int(round((st["axis_deg"] + math.degrees(math.atan2(x, a))) % 360)), "kt": round(a, 2), "x_kt": round(x, 2)}


def profile_bins(st: dict, held: pd.DataFrame, end: pd.Timestamp) -> tuple[list[str] | None, pd.DataFrame]:
    """A live poll's bins (None: all) and the held hours whose newest sets its window. A PORTS profiler between
    PROFILE_EVERY_H hours: its history bin only. On those hours: every bin, from the other bins' newest held hour."""
    if st["src"] != "coops" or len(st["access"]["bins"]) < 2:
        return None, held
    hb = str(history_bin(st))
    if end.floor("h").hour % PROFILE_EVERY_H:
        return [hb], held[held["bin"].astype(str) == hb] if not held.empty else held
    others = held[held["bin"].astype(str) != hb] if not held.empty else held
    return None, others if not others.empty else held


def live(ts, end: datetime, stations: list[dict] | None = None, client: Client | None = None, prev: dict | None = None,
         budget_s: float = LIVE_BUDGET_S) -> dict:
    """Poll each live station from its newest held hour (the last LIVE_FETCH_HOURS at least, LIVE_MAX_DAYS at most),
    merge the new hours into its year files (fresh values win an hour both hold; a missing hour stays missing), and
    update its entry in stations.json. Returns the live.json part: per station, its newest reading and the poll's
    status. Starts after the station the previous run stopped at, so a slow server delays none for good."""
    stations = [s for s in (stations if stations is not None else load()) if s.get("status") == "live"]
    client = client or Client()
    prev = prev or {}
    end_ts = pd.Timestamp(end)
    end_ts = end_ts.tz_convert("UTC") if end_ts.tzinfo else end_ts.tz_localize("UTC")
    stop = end_ts.floor("h") + pd.Timedelta(hours=1)
    listing = _get_json(ts, f"{PREFIX}/stations.json") or {"schema": 1, "bbox": list(BBOX), "units": "kt", "stations": []}
    entries = {e["id"]: e for e in listing["stations"]}
    n = len(stations)
    start_at = int(prev.get("_next", 0)) % max(n, 1)
    t_begin = time.monotonic()
    out: dict = {}
    next_index = start_at
    for i in range(n):
        st = stations[(start_at + i) % n]
        before = dict(prev.get(st["id"]) or {})
        if i and time.monotonic() - t_begin > budget_s:
            if before:
                out[st["id"]] = before
            continue
        next_index = (start_at + i + 1) % n
        status = dict(before.get("status") or {})
        a = stop - pd.Timedelta(hours=LIVE_FETCH_HOURS)
        years = sorted({(a - pd.Timedelta(days=LIVE_MAX_DAYS)).year, a.year, (stop - pd.Timedelta(hours=1)).year})
        held = pd.concat([doc_frame(_get_json(ts, f"{PREFIX}/{st['id']}/{y}.json")) for y in years], ignore_index=True)
        bins, ref = profile_bins(st, held, end_ts)
        # From the newest held hour (it may have been partial), at most LIVE_MAX_DAYS back.
        a = min(a, ref["time"].max()) if not ref.empty else stop - pd.Timedelta(days=LIVE_MAX_DAYS)
        a = max(a, stop - pd.Timedelta(days=LIVE_MAX_DAYS))
        try:
            raw = fetch_window(client, st, a, stop, bins)
            h = hourly(raw)
            fresh = ax_frame(st, h)
            merged = pd.concat([held, fresh], ignore_index=True).drop_duplicates(["time", "bin"], keep="last").sort_values(["time", "bin"])
            e = entries.setdefault(st["id"], {k: st[k] for k in ("id", "src", "name", "operator", "lat", "lon", "kind", "status",
                                                                  "cadence_s", "axis_deg", "axis", "url", "project") if st.get(k) is not None})
            depths = raw.groupby("bin")["depth"].median() if not raw.empty else pd.Series(dtype=float)
            known = pd.DataFrame({"bin": [b["key"] for b in e.get("bins") or []],
                                  "depth": [b.get("depth_m", np.nan) for b in e.get("bins") or []]})
            seen = pd.DataFrame({"bin": sorted(set(merged["bin"])), "depth": [depths.get(k, np.nan) for k in sorted(set(merged["bin"]))]})
            bins = bins_meta(st, pd.concat([known, seen], ignore_index=True).drop_duplicates("bin", keep="first"))
            touched = sorted({t.year for t in fresh["time"]}) if not fresh.empty else []
            for y in touched:
                doc = ax_year_doc(st, merged, y, bins)
                if doc:
                    ts.put(f"{PREFIX}/{st['id']}/{y}.json", json.dumps(doc, separators=(",", ":")).encode(), YEAR_MAX_AGE, "application/json")
            status.update(rows=int(len(raw)), last_ok=_stamp(end_ts))
            status.pop("last_error", None)
            last = latest(st, merged) or before.get("last_obs")
            e["bins"] = bins
            e["years"] = sorted(set(e.get("years") or []) | set(touched))
            if not fresh.empty:  # the months the poll touched, counted again over the merged hours (their whole year is held)
                now = month_hours(merged.dropna(subset=["a", "x"], how="all")["time"])
                e["months"] = months_doc({**months_counts(e.get("months")),
                                          **{m: now.get(m, 0) for m in set(fresh["time"].dt.strftime("%Y-%m"))}})
            if not merged.empty:
                e["last"] = _stamp(merged["time"].max())
                e.setdefault("first", _stamp(merged["time"].min()))
            e["last_obs"] = last
            e["kind"] = "profile" if len(bins) > 1 else "point"
            out[st["id"]] = {"last_obs": last, "status": status}
        except Exception as exc:  # the held year files stay as they were; the gap shows
            log.warning("shelf currents %s live poll failed: %s", st["id"], exc)
            status["last_error"] = f"{_stamp(end_ts)} {exc.__class__.__name__}: {str(exc)[:160]}"
            out[st["id"]] = {"last_obs": before.get("last_obs"), "status": status}
    listing["generated_at"] = _stamp(end_ts)
    listing["bbox"] = list(BBOX)
    listing["stations"] = list(entries.values())
    ts.put(f"{PREFIX}/stations.json", json.dumps(listing, separators=(",", ":")).encode(), STATIONS_MAX_AGE, "application/json")
    out["_next"] = next_index
    log.info("shelf currents live: %s", client.summary())
    return out


def write_upstream(files, pass_: Pass, sources: list, fetched: str) -> int:
    """Month files in upstream.py's format for the series the first pass counts (``pass_months``,
    sources_registry.shelf_currents): readings kept per UTC day at one bin (the history bin for CO-OPS, else the first
    bin with data), from the pass's chunks, over the station's record. Written once after the pass; no night refetches
    them. A reporting PORTS meter (``coops_months``) gets the same counts for the past months a night would otherwise
    fetch (not held, older than upstream.REFRESH_DAYS), so the nights keep only its recent months and recount one past
    month at a time, as the Sound's are. Returns the months written."""
    from . import upstream

    by_id = {s["id"]: s for s in load()}
    today = date.fromisoformat(fetched[:10])
    n = 0
    for src in sources:
        if src.audit not in ("pass_months", "coops_months"):
            continue
        st = by_id.get(src.extra.get("station_id"))
        df = pass_.hours(st["id"]) if st else pd.DataFrame()
        if st is None or df.empty:
            continue
        keys = sorted(set(df["bin"].astype(str)), key=lambda k: (not k.isdigit(), int(k) if k.isdigit() else 0, k))
        pick = str(history_bin(st)) if st["src"] == "coops" else keys[0]
        if pick not in keys:
            pick = max(keys, key=lambda k: int((df["bin"].astype(str) == k).sum()))
        one = df[df["bin"].astype(str) == pick]
        per_day = one.groupby(one["time"].dt.strftime("%Y-%m-%d"))["n"].sum()
        up = src.extra["upstream"]
        lo = date.fromisoformat(up["first"])
        hi = date.fromisoformat(up.get("last") or max(per_day.index)) + timedelta(days=1)
        counted = [upstream.Counted(lo, hi, "shelf-currents pass", None, {k: int(v) for k, v in per_day.items()})]
        held = (files.read_json(upstream.index_name(src)) or {}).get("months", {})
        ms = upstream.plan(src, held, today).missing if src.audit == "coops_months" else upstream.months(lo, hi)
        n += upstream._write(files, src, counted, ms, fetched, held)
        files.write_json(upstream.index_name(src), {"months": dict(sorted(held.items()))})
    return n


def _get_json(ts, rel: str) -> dict | None:
    raw = ts.get(rel)
    return json.loads(raw) if raw else None
