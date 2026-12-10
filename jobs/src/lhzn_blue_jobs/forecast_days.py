"""Forecast runs by day, so the next-48h plots can show the forecast as it stood at a past time.

The page's forecast files in KV hold about a week (``forecast-hrrr.json``, ``forecast-gfs.json``, ``waves-nwps.json``,
``waves-necofs.json``), and the surface current plot's NECOFS runs at the HF radar cells the last 5
(``fields/necofs-at-radar.json``). Every run of the ``shelf-wind`` job (every 6 hours) copies their runs into one
file per model and UTC day of issue, in the tile store, so they outlast the KV window. ``backfill`` builds older days
from our archives (HRRR and GFS at the stations from 2024-01-01, NWPS runs from 2026-10-13, NECOFS waves from
2026-11-25). NECOFS currents runs are not archived anywhere we read (SMAST's archive holds its hindcast, not the
forecasts as issued), so the radar cells' runs begin with the KV file's.

The plot's measured side, the HF radar's hourly totals (``hfradar``), is stored by UTC day of the hour, not of issue:
``radar_days`` reads each day from the server (which holds about 92 days) and writes it whole, the last
``RADAR_REDO_DAYS`` days on each run (late totals fill in), any span in a backfill. A day without a total has no file.

Beside it, NECOFS's hindcast at the radar cells (``necofs-hindcast``), from SMAST's daily history files, which come
about a day late and not every day: ``hindcast_days`` reads each day not yet held, the last ``HINDCAST_DAYS`` on each
run and any span in a backfill. A day SMAST has not posted stays without a file; nothing stands in for it.

Published layout (tile store):

- ``forecast/index.json``: ``{schema, generated_at, days: {hrrr, gfs, nwps, necofs: ["YYYY-MM-DD", ...]}}``.
- ``forecast/<model>/YYYYMMDD.json``: the runs issued that UTC day, in the KV file's shape: HRRR and GFS
  ``{schema, generated_at, day, source, units, cycles: {issue: {leads, points: {station: {field: [...]}}}}}`` (no
  GFS ``grid``); NWPS and NECOFS ``{schema, generated_at, day, source, units, cells, runs: {issue: {steps,
  points}}}``. Older HRRR cycles carry only the backfill's leads (1, 2, 3, 6, 9, 12, 18, 24, 36, 48), older GFS
  cycles only the verification leads: each run lists its own.
- ``forecast/necofs-at-radar/YYYYMMDD.json``: ``{schema, generated_at, day, source, layer, grid, encoding, runs:
  {issued: {issued, t0, step, steps, cells, u, v}}}``, each run as in the KV file.
- ``forecast/hfradar/YYYYMMDD.json``: the HF radar map layer's form (``grid``, ``cells``, ``encoding``, ``frames``)
  for that day's hours, plus ``day``.
- ``forecast/necofs-hindcast/YYYYMMDD.json``: ``{schema, generated_at, day, source, layer, grid, encoding, t0, step,
  steps, cells, u, v}``, the hours from ``day`` 01:00 to the next 00:00 UTC (SMAST's file for the day), encoded as
  a radar cells' run.

A run already held is replaced only by a copy with more leads or steps (the KV GFS file thins its older cycles to the
verification leads; that copy never replaces the full one). Nothing is borrowed from another model or run.
"""

from __future__ import annotations

import concurrent.futures
import json
import logging
import time
from datetime import datetime, timezone

import pandas as pd

from .build import SCHEMA, iso, now_utc

log = logging.getLogger(__name__)

MODELS = ("hrrr", "gfs", "nwps", "necofs", "necofs-at-radar")
KV = {"hrrr": "v1/forecast-hrrr.json", "gfs": "v1/forecast-gfs.json", "nwps": "v1/waves-nwps.json", "necofs": "v1/waves-necofs.json",
      "necofs-at-radar": "v1/fields/necofs-at-radar.json"}
GROUP = {"hrrr": "cycles", "gfs": "cycles", "nwps": "runs", "necofs": "runs", "necofs-at-radar": "runs"}
RADAR = "hfradar"  # the HF radar's hours by day (radar_days)
RADAR_REDO_DAYS = 3  # the days read again on each run: today and the two before
HINDCAST = "necofs-hindcast"  # NECOFS's daily history at the radar cells (hindcast_days)
HINDCAST_DAYS = 4  # the days before today looked for on each run, where not yet held
DROP_TOP = ("generated_at", "archived", "grid_encoding", "cycles", "runs")  # what the day file does not copy
INDEX = "forecast/index.json"
HRRR_WORKERS = 8  # archived cycles read at once in a backfill


def day_path(model: str, day: str) -> str:
    return f"forecast/{model}/{day.replace('-', '')}.json"


def _size(entry: dict) -> int:
    n = entry.get("leads") or entry.get("steps") or []
    return n if isinstance(n, int) else len(n)  # the radar cells' runs give their step count


def _entry(model: str, entry: dict) -> dict:
    return {k: v for k, v in entry.items() if k != "grid"} if model == "gfs" else entry


class Days:
    """One model's day files: read when first touched, written once per change."""

    def __init__(self, ts, model: str):
        self.ts, self.model, self.group = ts, model, GROUP[model]
        self.docs: dict[str, dict] = {}
        self.changed: set[str] = set()

    def load(self, day: str) -> dict:
        if day not in self.docs:
            raw = self.ts.get(day_path(self.model, day))
            self.docs[day] = json.loads(raw) if raw else {}
        return self.docs[day]

    def held(self, day: str) -> dict:
        return self.load(day).get(self.group, {})

    def add(self, doc: dict) -> None:
        """Fold a KV-shaped doc (its cycles or runs, cells, source and units) into the day files."""
        for key, entry in (doc.get(self.group) or {}).items():
            day = key[:10]
            held = self.load(day)
            runs = held.setdefault(self.group, {})
            entry = _entry(self.model, entry)
            if key in runs and _size(runs[key]) >= _size(entry):
                continue
            runs[key] = entry
            for k, v in doc.items():
                if k not in DROP_TOP and k != "cells":
                    held[k] = v
            if "cells" in doc:
                held["cells"] = {**held.get("cells", {}), **doc["cells"]}
            self.changed.add(day)

    def flush(self) -> list[str]:
        written = []
        for day in sorted(self.changed):
            doc = self.docs[day]
            body = {"schema": SCHEMA, **{k: v for k, v in doc.items() if k not in ("schema", "generated_at", "day", self.group)},
                    "generated_at": iso(now_utc()), "day": day, self.group: dict(sorted(doc[self.group].items()))}
            self.ts.put(day_path(self.model, day), json.dumps(body, separators=(",", ":")).encode(), max_age=3600,
                        content_type="application/json")
            written.append(day)
        self.changed.clear()
        _index(self.ts, self.model, written)
        return written


def _index(ts, model: str, days: list[str]) -> None:
    if not days:
        return
    raw = ts.get(INDEX)
    index = json.loads(raw) if raw else {}
    held = index.setdefault("days", {})
    held[model] = sorted(set(held.get(model, [])) | set(days))
    index.update({"schema": SCHEMA, "generated_at": iso(now_utc())})
    ts.put(INDEX, json.dumps(index, separators=(",", ":")).encode(), max_age=300, content_type="application/json")


def publish(ts, store) -> list[str]:
    """Copy the runs in the KV forecast files into the day files. Returns faults."""
    failed: list[str] = []
    if ts is None:
        log.info("forecast days: no tile store configured (LHZN_BLUE_TILES); skipped")
        return failed
    for model in MODELS:
        try:
            doc = store.read_json(KV[model])
            if not doc:
                raise FileNotFoundError(KV[model])
            if isinstance(doc.get("runs"), list):  # the radar cells' runs: a list, each with its issue time
                doc = {**doc, "runs": {r["issued"]: r for r in doc["runs"]}}
            days = Days(ts, model)
            days.add(doc)
            log.info("forecast days %s: written %s", model, days.flush() or "none")
        except Exception as exc:  # one model's file never stops the others
            log.warning("forecast days %s: not copied (%s)", model, exc)
            failed.append(f"forecast days {model}")
    try:
        log.info("forecast days hfradar: %s", radar_days(ts, *_redo_span()))
    except Exception as exc:
        log.warning("forecast days hfradar: not read (%s)", exc)
        failed.append("forecast days hfradar")
    try:
        today = pd.Timestamp(now_utc()).tz_localize(None).normalize()
        span = (f"{today - pd.Timedelta(days=HINDCAST_DAYS):%Y-%m-%d}", f"{today - pd.Timedelta(days=1):%Y-%m-%d}")
        log.info("forecast days necofs hindcast: %s", hindcast_days(ts, store, *span))
    except Exception as exc:
        log.warning("forecast days necofs hindcast: not read (%s)", exc)
        failed.append("forecast days necofs hindcast")
    return failed


def hindcast_days(ts, store, first: str, last: str, read=None, exists=None) -> dict:
    """Write NECOFS's hindcast at the radar cells for the days from `first` to `last` (inclusive) not yet held, each
    from SMAST's daily history file where SMAST has posted it. The cells are the radar layer's (KV hfradar.json)."""
    from . import hfradar

    radar = store.read_json("v1/fields/hfradar.json")
    if not radar:
        raise RuntimeError("no HF radar layer to take the cells from")
    raw = ts.get(INDEX)
    held = set((json.loads(raw) if raw else {}).get("days", {}).get(HINDCAST, []))
    written, unposted, failed = [], [], []
    for d in pd.date_range(pd.Timestamp(first), pd.Timestamp(last), freq="D"):
        day = f"{d:%Y-%m-%d}"
        if day in held:
            continue
        try:
            doc = hfradar.hindcast_doc(radar, day, read, exists)
        except Exception as exc:  # one damaged file never stops the rest
            log.warning("forecast days necofs hindcast %s: not read (%s)", day, exc)
            failed.append(day)
            continue
        if doc is None:
            unposted.append(day)
            continue
        ts.put(day_path(HINDCAST, day), json.dumps({"schema": SCHEMA, "generated_at": iso(now_utc()), **doc}, separators=(",", ":")).encode(),
               max_age=3600, content_type="application/json")
        written.append(day)
    _index(ts, HINDCAST, written)
    return {"written": written, "not_posted": unposted, "failed": failed}


def _redo_span(now: datetime | None = None) -> tuple[str, str]:
    now = now or now_utc()
    first = pd.Timestamp(now).tz_localize(None).normalize() - pd.Timedelta(days=RADAR_REDO_DAYS - 1)
    return f"{first:%Y-%m-%d}", f"{now:%Y-%m-%d}"


def radar_days(ts, first: str, last: str, load=None) -> dict:
    """Write the HF radar day files from `first` to `last` (UTC days, inclusive), each read whole from the server and
    replacing the file held. `load(day)` returns that day's 1 km totals (forcingkit's reader by default)."""
    from . import hfradar

    def server(day: str):  # the reader's end is exclusive: to the next day's 00 UTC
        end = pd.Timestamp(day) + pd.Timedelta(days=1)
        return hfradar.hfradar.load(hfradar.BBOX, f"{day}T00", f"{end:%Y-%m-%dT%H}", grid="1km", session=hfradar._session())

    load = load or server
    written, empty, failed = [], [], []
    for d in pd.date_range(pd.Timestamp(first), pd.Timestamp(last), freq="D"):
        day = f"{d:%Y-%m-%d}"
        try:
            doc = hfradar.day_doc(load(day), day, now_utc())
        except Exception as exc:  # one day the server will not give never stops the rest
            log.warning("forecast days hfradar %s: not read (%s)", day, exc)
            failed.append(day)
            continue
        if doc is None:
            empty.append(day)
            continue
        ts.put(day_path(RADAR, day), json.dumps({"schema": SCHEMA, **doc}, separators=(",", ":")).encode(), max_age=3600,
               content_type="application/json")
        written.append(day)
    _index(ts, RADAR, written)
    return {"written": written, "no_totals": empty, "failed": failed}


# ---------------------------------------------------------------------------------------------------------------
# Backfill from the archives


def _issues(model: str, day: pd.Timestamp) -> list[pd.Timestamp]:
    step = {"hrrr": 1, "gfs": 6}[model]
    return list(pd.date_range(day, day + pd.Timedelta(hours=23), freq=f"{step}h"))


def _csv_day(model: str, root: str, day: pd.Timestamp, held: dict) -> tuple[dict | None, list[str]]:
    """A day of HRRR or GFS cycles from the CSV archive, in the KV file's shape; the cycles not found."""
    from . import forecast, gfs

    arch_root = gfs._gfs_root(root) if model == "gfs" else root
    page = gfs.page_file if model == "gfs" else forecast.page_file
    want = [c for c in _issues(model, day) if f"{c:%Y-%m-%dT%HZ}" not in held]

    def one(c: pd.Timestamp):
        try:
            return forecast.read_cycle(arch_root, c)
        except Exception as exc:  # not archived (a cycle NOAA never posted, or a gap in the job's record)
            log.debug("forecast days %s %s: %s", model, c, exc)
            return None

    with concurrent.futures.ThreadPoolExecutor(max_workers=HRRR_WORKERS) as ex:
        frames = list(ex.map(one, want))
    got = [f for f in frames if f is not None and not f.empty]
    missing = [f"{c:%Y-%m-%dT%HZ}" for c, f in zip(want, frames) if f is None or f.empty]
    if not got:
        return None, missing
    df = pd.concat(got, ignore_index=True)
    doc = page(None, df, (day + pd.Timedelta(hours=23)).tz_localize("UTC"))
    return doc, missing


def _wave_runs(model: str, root: str, lo: datetime, hi: datetime):
    from . import nwps, wave_grids, waves_days

    if model == "nwps":
        arch = nwps.Archive(root)
        return arch, waves_days._runs(arch, lo, hi, waves_days._parse_nwps)
    arch = nwps.Archive(root, name=wave_grids.archive_name, pattern=wave_grids.ARCHIVE_NAME)
    return arch, waves_days._runs(arch, lo, hi, waves_days._parse_necofs)


def _wave_doc(model: str, data: bytes, run: datetime, read_nwps=None, open_necofs=None) -> dict | None:
    from . import nwps, wave_grids, waves_days

    key = f"{run:%Y-%m-%dT%HZ}"
    if model == "nwps":
        pts = (read_nwps or (lambda d: nwps.read_points(d, nwps.buoys())))(data)
        return nwps.page_file(None, {key: {k: v for k, v in pts.items() if k != "grid"}}, [], run.replace(tzinfo=timezone.utc))
    ds = (open_necofs or waves_days._open_nc)(data)
    return wave_grids.buoy_file(None, ds, nwps.buoys(), pd.Timestamp(run))


def backfill(ts, model: str, first: str, last: str, root: str, read_nwps=None, open_necofs=None) -> dict:
    """Build the day files from `first` to `last` (UTC days of issue, inclusive) from our archive of `model`: the
    forecast archive (HRRR, GFS) or the wave archives (NWPS, NECOFS). Runs already held are not read again; each day
    is written when read, so a run cut off by its timeout can be run again to finish."""
    if ts is None:
        raise RuntimeError("no tile store configured (LHZN_BLUE_TILES)")
    if model == RADAR:  # from the server, not an archive of ours
        return radar_days(ts, first, last)
    if model == HINDCAST:  # from SMAST's daily history files; needs the KV radar layer for the cells
        return hindcast_days(ts, root, first, last)
    if not root:
        raise RuntimeError(f"forecast days {model}: no archive given")
    t0 = time.monotonic()
    days = Days(ts, model)
    summary: dict = {"model": model, "days_written": [], "runs_read": 0, "not_archived": [], "failed": []}
    span = pd.date_range(pd.Timestamp(first), pd.Timestamp(last), freq="D")
    if model in ("hrrr", "gfs"):
        for day in span:
            key = f"{day:%Y-%m-%d}"
            doc, missing = _csv_day(model, root, day, days.held(key))
            summary["not_archived"] += missing
            if doc:
                summary["runs_read"] += len(doc["cycles"])
                days.add(doc)
                summary["days_written"] += days.flush()
            log.info("forecast days %s %s: %d cycles, %d not archived (%.0f s)", model, key,
                     len((doc or {}).get("cycles", {})), len(missing), time.monotonic() - t0)
    else:
        lo, hi = span[0].to_pydatetime(), (span[-1] + pd.Timedelta(hours=23)).to_pydatetime()
        arch, runs = _wave_runs(model, root, lo, hi)
        for run, name in runs:
            key = f"{run:%Y-%m-%dT%HZ}"
            if key in days.held(key[:10]):
                continue
            try:
                doc = _wave_doc(model, arch.get(name), run, read_nwps, open_necofs)
            except Exception as exc:  # one damaged run never stops the rest
                log.warning("forecast days %s %s: not read (%s)", model, key, exc)
                summary["failed"].append(key)
                continue
            if doc:
                summary["runs_read"] += 1
                days.add(doc)
                summary["days_written"] += days.flush()
            log.info("forecast days %s %s read (%.0f s)", model, key, time.monotonic() - t0)
    summary["days_written"] = sorted(set(summary["days_written"]))
    summary["seconds"] = round(time.monotonic() - t0, 1)
    log.info("forecast days backfill: %s", summary)
    return summary


__all__ = ["publish", "backfill", "radar_days", "hindcast_days", "day_path", "INDEX", "MODELS"]
