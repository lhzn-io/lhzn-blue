"""Waves by day, for the map's past and future: NWPS and NECOFS hourly frames, one file per model per UTC day.

The Waves map's own files reach 24 hours back (NWPS) or start at the present (NECOFS), and the buoys' wave sensors
are often offline, so the models' past is kept here for a week and more. Each frame is built from our archives of
the runs (NWPS: every run's GRIB2 since 2026-10-17; NECOFS: every run read since 2026-11-25, each from its run day's
00 UTC), never from the servers, so a day can be rebuilt at any time.

- Each hour comes from the newest run that holds it: for past hours the run that started nearest before them, for
  future hours the newest run. A run already folded in is not read again
  (``waves/index.json`` lists them).
- Frames reach ``AHEAD_H`` hours past the time of the step; the map's own files carry the forecast beyond.
- Day files are kept (``KEEP_DAYS = None``), so the waterway maps can go back to any day held; a number deletes
  day files and run keys older than that many days. Every frame of a run read is kept, so ``--since`` can rebuild
  any day still in the archives (NWPS since 2026-10-17, NECOFS since 2026-11-25).

Published layout (in the tile store, served from the tile bucket):

- ``waves/<model>/mesh.json``: the model's cells (NWPS: ``{nx, ny, corner_lon, corner_lat, centre_lon, centre_lat,
  land, arrow_level, version}``, as the map's NWPS file) or nodes (NECOFS: ``{type: "nodes", n, lon, lat, tri}``).
- ``waves/<model>/YYYYMMDD.json``: ``{schema, model, day, generated_at, encoding, mesh, frames}``, ``frames`` in time
  order, each ``{valid_time, cycle, lead}`` plus NWPS's ``u, v, tp`` (int8: height along the direction of travel,
  east and north, and peak period, as the map's NWPS file) or NECOFS's ``hs, dir, tp`` (uint8 per node: height,
  direction of travel, mean period T0m1, as the models page's file). ``cycle`` is the run's start; NECOFS's is the
  run day's 00 UTC.
"""

from __future__ import annotations

import base64
import json
import logging
import os
import tempfile
import time
from datetime import datetime, timedelta

import numpy as np
import pandas as pd

from . import nwps, wave_grids
from .build import SCHEMA, iso, now_utc

log = logging.getLogger(__name__)

MODELS = ("nwps", "necofs")
KEEP_DAYS: int | None = None  # day files kept: all (Daniel, 2026-12-09: rewind; 2.7 MB a day for both models)
WINDOW_DAYS = 9  # runs started this far back are folded in when missing
AHEAD_H = 72  # frames kept past the time of the step
INDEX = "waves/index.json"
NECOFS_MESH_VERSION = 1


def mesh_path(model: str) -> str:
    return f"waves/{model}/mesh.json"


def day_path(model: str, day: str) -> str:
    return f"waves/{model}/{day.replace('-', '')}.json"


def _vkey(t: datetime) -> str:
    return f"{t:%Y-%m-%dT%H:%MZ}"


# ---------------------------------------------------------------------------------------------------------------
# Frames from one run


def nwps_frames(grid: dict, issue: datetime, steps: list[int], lo: datetime, hi: datetime) -> dict[str, dict]:
    """NWPS frames between lo and hi from one run's grid (nwps.read_points' "grid"), keyed by valid time."""
    q = lambda a, k: base64.b64encode(np.clip(np.round(np.nan_to_num(a) / k), -127, 127).astype(np.int8).ravel().tobytes()).decode()  # noqa: E731
    qtp = lambda a: base64.b64encode(np.clip(np.round(np.nan_to_num(a) / nwps.FIELD_TP_STEP), 0, 127).astype(np.int8).ravel().tobytes()).decode()  # noqa: E731
    cycle = f"{issue:%Y-%m-%dT%HZ}"
    out: dict[str, dict] = {}
    for k, lead in enumerate(steps):
        valid = issue + timedelta(hours=int(lead))
        if not lo <= valid <= hi:
            continue
        hs, frm = grid["hs"][k].astype(np.float64), grid["dir"][k].astype(np.float64)
        to = np.deg2rad((frm + 180.0) % 360.0)
        out[_vkey(valid)] = {"valid_time": _vkey(valid), "cycle": cycle, "lead": int(lead),
                             "u": q(hs * np.sin(to), nwps.FIELD_STEP), "v": q(hs * np.cos(to), nwps.FIELD_STEP),
                             "tp": qtp(grid["tp"][k].astype(np.float64))}
    return out


def necofs_frames(ds, lo: datetime, hi: datetime) -> tuple[str, dict[str, dict]]:
    """NECOFS frames between lo and hi from one archived run (hs, wdir coming from, tpeak as the mean period)."""
    held = pd.DatetimeIndex(ds.time.values)
    run0 = held[-1] - pd.Timedelta(hours=wave_grids.NECOFS_RUN_H)
    cycle = f"{run0:%Y-%m-%dT%HZ}"
    out: dict[str, dict] = {}
    for k, t in enumerate(held):
        valid = t.to_pydatetime()
        if not lo <= valid <= hi:
            continue
        hs = ds["hs"].values[k].astype(np.float64)
        to = (ds["wdir"].values[k].astype(np.float64) + 180.0) % 360.0
        b = wave_grids._b64
        out[_vkey(valid)] = {"valid_time": _vkey(valid), "cycle": cycle, "lead": int((t - run0) / pd.Timedelta(hours=1)),
                             "hs": b(wave_grids._bytes(hs, wave_grids.HS_STEP)),
                             "dir": b(wave_grids._bytes(np.where(hs > 0, to, np.nan), wave_grids.DIR_STEP, 360.0)),
                             "tp": b(wave_grids._bytes(ds["tpeak"].values[k], wave_grids.TP_STEP))}
    return cycle, out


def necofs_mesh(ds) -> dict:
    r4 = lambda a: np.round(np.asarray(a, dtype=np.float64), 4).tolist()  # noqa: E731
    return {"type": "nodes", "n": int(ds.sizes["node"]), "lon": r4(ds["node_lon"].values), "lat": r4(ds["node_lat"].values),
            "tri": np.asarray(ds["triangles"].values, dtype=np.int64).ravel().tolist(), "version": NECOFS_MESH_VERSION}


ENCODING = {
    "nwps": {"type": "int8 base64", "step": nwps.FIELD_STEP, "tp_step": nwps.FIELD_TP_STEP,
             "u, v": "significant height along the direction the waves travel, east and north", "tp": "peak period"},
    "necofs": {"type": "uint8 base64", "hs_step": wave_grids.HS_STEP, "dir_step": wave_grids.DIR_STEP, "tp_step": wave_grids.TP_STEP,
               "none": wave_grids.NONE, "dir": "direction of travel, degrees clockwise from north", "tp": "mean period (T0m1)"},
}
SOURCE = {"nwps": wave_grids.NWPS_SOURCE, "necofs": wave_grids.NECOFS_SOURCE}
ATTRIBUTION = {"nwps": "NWS NWPS (NOAA NOMADS)", "necofs": "NECOFS/UMASSD"}


# ---------------------------------------------------------------------------------------------------------------
# Day files


def merge(days: dict[str, dict], frames: dict[str, dict]) -> set[str]:
    """Fold frames into {day: {valid_time: frame}}, each hour keeping the newest run's; the days changed."""
    changed: set[str] = set()
    for vkey, f in frames.items():
        day = vkey[:10]
        held = days.setdefault(day, {})
        have = held.get(vkey)
        if have is None or have["cycle"] < f["cycle"]:
            held[vkey] = f
            changed.add(day)
    return changed


def day_doc(model: str, day: str, frames: dict[str, dict], mesh_version, end: datetime) -> dict:
    return {
        "schema": SCHEMA, "model": model, "day": day, "generated_at": iso(end),
        "source": SOURCE[model], "attribution": ATTRIBUTION[model],
        "encoding": ENCODING[model], "mesh": mesh_version,
        "frames": [frames[k] for k in sorted(frames)],
    }


class Days:
    """The day files of one model, read from the tile store when first touched and written back when changed."""

    def __init__(self, ts, model: str):
        self.ts, self.model = ts, model
        self.days: dict[str, dict] = {}
        self.changed: set[str] = set()

    def load(self, day: str) -> None:
        if day in self.days:
            return
        raw = self.ts.get(day_path(self.model, day))
        doc = json.loads(raw) if raw else None
        self.days[day] = {f["valid_time"]: f for f in (doc or {}).get("frames", [])}

    def add(self, frames: dict[str, dict]) -> None:
        for day in {k[:10] for k in frames}:
            self.load(day)
        self.changed |= merge(self.days, frames)

    def flush(self, mesh_version, end: datetime) -> list[str]:
        written = []
        for day in sorted(self.changed):
            body = json.dumps(day_doc(self.model, day, self.days[day], mesh_version, end), separators=(",", ":")).encode()
            self.ts.put(day_path(self.model, day), body, max_age=1800, content_type="application/json")
            written.append(day)
        self.changed.clear()
        return written


# ---------------------------------------------------------------------------------------------------------------
# The step


def _runs(arch, lo: datetime, hi: datetime, parse) -> list[tuple[datetime, str]]:
    """Archived runs started between lo and hi, oldest first: [(run start, name)]."""
    months = sorted({f"{d:%Y/%m}" for d in pd.date_range(lo, hi, freq="D")})
    out = []
    for name in arch.names(months):
        run = parse(name)
        if run is not None and lo <= run <= hi:
            out.append((run, name))
    return sorted(out)


def _parse_nwps(name: str) -> datetime | None:
    try:
        return datetime.strptime(name.rsplit("_CG1_", 1)[1][:13], "%Y%m%d_%H%M")
    except (IndexError, ValueError):
        return None


def _parse_necofs(name: str) -> datetime | None:
    try:
        return datetime.strptime(name.rsplit("_gom7_", 1)[1][:11], "%Y%m%d_%H")
    except (IndexError, ValueError):
        return None


def _open_nc(data: bytes):
    import xarray as xr

    with tempfile.NamedTemporaryFile(suffix=".nc", delete=False) as f:
        f.write(data)
        path = f.name
    try:
        return xr.open_dataset(path, engine="h5netcdf").load()
    finally:
        os.unlink(path)


def publish(ts, nwps_root: str | None, necofs_root: str | None, end: datetime | None = None, since: datetime | None = None,
            read_nwps=None, open_necofs=None) -> list[str]:
    """Fold the archived runs not yet in the day files into them, prune days older than KEEP_DAYS (if set).
    Returns faults."""
    failed: list[str] = []
    if ts is None:
        log.info("waves days: no tile store configured (LHZN_BLUE_TILES); skipped")
        return failed
    t0 = time.monotonic()
    stamp = pd.Timestamp(end or now_utc())
    stamp = stamp.tz_localize("UTC") if stamp.tzinfo is None else stamp  # for the files' generated_at
    now = stamp.tz_convert("UTC").tz_localize(None).to_pydatetime().replace(minute=0, second=0, microsecond=0)
    lo = since or now - timedelta(days=WINDOW_DAYS)
    hi_frames = now + timedelta(hours=AHEAD_H)
    lo_frames = now - timedelta(days=KEEP_DAYS) if KEEP_DAYS else datetime.min  # all of a run read, when kept
    raw = ts.get(INDEX)
    index = json.loads(raw) if raw else {}
    index.setdefault("runs", {m: [] for m in MODELS})
    index.setdefault("days", {m: [] for m in MODELS})
    read_nwps = read_nwps or (lambda data: nwps.read_points(data, {}))
    open_necofs = open_necofs or _open_nc
    summary: dict = {}

    roots = {"nwps": nwps_root, "necofs": necofs_root}
    for model in MODELS:
        root = roots[model]
        if not root:
            log.info("waves days: no %s archive given; skipped", model)
            continue
        try:  # a model whose archive cannot be listed (e.g. no read access) leaves the other to run
            if model == "nwps":
                arch = nwps.Archive(root)
                runs = _runs(arch, lo, now, _parse_nwps)
            else:
                arch = nwps.Archive(root, name=wave_grids.archive_name, pattern=wave_grids.ARCHIVE_NAME)
                runs = _runs(arch, lo, now, _parse_necofs)
        except Exception as exc:
            log.warning("waves days: %s archive not listed (%s)", model, exc)
            failed.append(f"waves days {model} archive")
            continue
        done = set(index["runs"].get(model, []))
        days = Days(ts, model)
        mesh_version = None
        read = []
        for run, name in runs:
            key = f"{run:%Y-%m-%dT%HZ}"
            if key in done:
                continue
            try:
                data = arch.get(name)
                if model == "nwps":
                    pts = read_nwps(data)
                    g = pts["grid"]
                    if ts.get(mesh_path(model)) is None:
                        ts.put(mesh_path(model), json.dumps(nwps.field_mesh(g), separators=(",", ":")).encode(), max_age=86400,
                               content_type="application/json")
                    mesh_version = nwps.FIELD_MESH_VERSION
                    days.add(nwps_frames(g, run, pts["steps"], lo_frames, hi_frames))
                else:
                    ds = open_necofs(data)
                    mesh = necofs_mesh(ds)
                    held = ts.get(mesh_path(model))
                    if held is None or json.loads(held).get("n") != mesh["n"]:
                        ts.put(mesh_path(model), json.dumps(mesh, separators=(",", ":")).encode(), max_age=86400,
                               content_type="application/json")
                    mesh_version = {"version": NECOFS_MESH_VERSION, "n": mesh["n"]}
                    days.add(necofs_frames(ds, lo_frames, hi_frames)[1])
            except Exception as exc:  # one damaged run never stops the rest; it is tried again next time
                log.warning("waves days: %s %s not folded in (%s)", model, key, exc)
                failed.append(f"waves days {model} {key}")
                continue
            read.append(key)
            # Written after each run, so a step cut off by its timeout keeps what it read.
            written = days.flush(mesh_version, stamp)
            index["runs"][model] = sorted(set(index["runs"].get(model, [])) | {key})
            index["days"][model] = sorted(set(index["days"].get(model, [])) | set(written))
            ts.put(INDEX, json.dumps(index, separators=(",", ":")).encode(), max_age=300, content_type="application/json")
        # Prune: day files and run keys older than KEEP_DAYS, when set.
        cut = f"{lo_frames:%Y-%m-%d}" if KEEP_DAYS else ""
        old = [d for d in index["days"].get(model, []) if d < cut]
        for d in old:
            ts.delete(day_path(model, d))
        index["days"][model] = [d for d in index["days"].get(model, []) if d >= cut]
        index["runs"][model] = [k for k in index["runs"].get(model, []) if k[:10] >= cut]
        summary[model] = {"read": read, "pruned": old, "days": len(index["days"][model])}
    index["generated_at"] = iso(stamp)
    ts.put(INDEX, json.dumps(index, separators=(",", ":")).encode(), max_age=300, content_type="application/json")
    log.info("waves days: %s (%.0f s)", summary, time.monotonic() - t0)
    return failed


__all__ = ["publish", "merge", "nwps_frames", "necofs_frames", "day_path", "mesh_path", "INDEX"]
