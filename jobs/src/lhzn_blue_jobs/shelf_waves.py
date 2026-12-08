"""Waves over the Northeast U.S. Shelf: NOAA's GFS-Wave (WAVEWATCH III) on its own 0.16 degree Atlantic grid, into the
shelf's tile store (tiles.py).

The domain is the shelf page's, as for the wind (shelf_wind.py): the GFS-Wave cells within ``NEAR_DEG`` of DOPPIO's
water that are sea in the wave grid (a value in the newest cycle's analysis), each kept as its own cell, nothing
regridded. NOAA posts each cycle (00, 06, 12, 18 UTC) on the public bucket ``noaa-gfs-bdp-pds``
(``gfs.YYYYMMDD/HH/wave/gridded/gfswave.tHHz.atlocn.0p16.fFFF.grib2``), hourly leads to 120 h, one GRIB2 file per
lead with an index, so only three messages are read per hour: significant height of combined wind waves and swell
(HTSGW), primary wave direction (DIRPW, where the waves come from) and primary wave mean period (PERPW).

Hourly frames from ``HOURS_BACK`` before the run to ``HOURS_AHEAD`` after (the currents' and wind's window). Each
hour comes from GFS's newest cycle at or before it (never past the newest cycle whose leads reach the window's end),
then the one 6 hours earlier, as the wind's GFS hours do (shelf_wind.gfs_plan). Nothing is carried over from the
previous run.

Published layout (under ``shelf/v1/``):

- ``waves/runs/<run>/gfswave.bin``: the cells and per hour the height along the direction of travel (east and
  north, m, in tiles.encode's int8 steps, cm units), as the map's waves layers carry it; ``gfswave-ts.bin`` the
  period (``tp``, s) in a values blob (tiles.encode_values), same element order. Immutable.
- ``waves-latest.json`` (5 minutes): ``{schema, generated_at, base_zoom, models: {gfswave}}``, the model
  ``{source, run, wide, ts, times, cycles, cells}`` as ``wind-latest.json``'s GFS entry. A run that fails keeps the
  previous entry and files.

Runs inside the ``shelf-wind`` job (every 6 hours) after the wind: about 300 hours of three messages, a few MB of
byte-range reads; R2 writes 3 a run; no Workers KV.
"""

from __future__ import annotations

import json
import logging
import time
from datetime import datetime

import numpy as np
import pandas as pd

from . import fields, gfs, outages, shelf, shelf_wind, tiles
from .build import SCHEMA, Store, iso

log = logging.getLogger(__name__)

BASE = "shelf/v1/waves"
LATEST = "shelf/v1/waves-latest.json"
NEAR_DEG = 0.16  # a GFS-Wave cell is kept within this of DOPPIO water (cos-lat scaled degrees: one wave cell)
MESSAGES = {"hs": ":HTSGW:surface:", "dir": ":DIRPW:surface:", "tp": ":PERPW:surface:"}
LAST_LEAD = 120  # hourly leads to here
TIME_BUDGET_S = 8 * 60
KEEP_RUNS = 3
LATEST_S = 300
IMMUTABLE_S = 365 * 86400
SOURCE = "NOAA GFS-Wave (WAVEWATCH III, noaa-gfs-bdp-pds), significant wave height, primary wave direction and mean period on the 0.16 degree Atlantic grid"


def key(cycle: pd.Timestamp, lead: int) -> str:
    return f"{gfs.BUCKET}/gfs.{cycle:%Y%m%d}/{cycle:%H}/wave/gridded/gfswave.t{cycle:%H}z.atlocn.0p16.f{lead:03d}.grib2"


def _has_lead(cycle: pd.Timestamp, lead: int) -> bool:
    from forcingkit.fetchers.hrrr import fs

    if lead > LAST_LEAD:
        return False
    try:
        return fs.exists(key(cycle, lead) + ".idx")
    except Exception as exc:  # treat as not yet
        log.warning("GFS-Wave %s f%03d: could not check: %s", cycle, lead, exc)
        return False


def components(hs: np.ndarray, dir_from: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Height along the direction of travel, east and north (m): DIRPW names where the waves come from."""
    to = np.radians((np.asarray(dir_from, dtype=np.float64) + 180.0) % 360.0)
    hs = np.asarray(hs, dtype=np.float64)
    return (hs * np.sin(to)).astype(np.float32), (hs * np.cos(to)).astype(np.float32)


def _grid(cycle: pd.Timestamp, water_lon, water_lat, box):
    """The wave grid's rows and columns over the box, the kept cells (flat, in that cut) and their 2D centers and mask:
    sea in the cycle's analysis and near DOPPIO's water."""
    a = gfs.read_messages(cycle, 0, {"hs": MESSAGES["hs"]}, coords=True, path=key(cycle, 0))
    lon180 = ((a["lon"] + 180.0) % 360.0) - 180.0
    pad = 0.5
    cols = np.flatnonzero((lon180 >= box[0] - pad) & (lon180 <= box[2] + pad))
    rows = np.flatnonzero((a["lat"] >= box[1] - pad) & (a["lat"] <= box[3] + pad))
    glon, glat = np.meshgrid(lon180[cols], a["lat"][rows])
    sea = np.isfinite(a["hs"][np.ix_(rows, cols)])
    keep = sea & shelf_wind.near_water(glon, glat, water_lon, water_lat, NEAR_DEG)
    return rows, cols, np.flatnonzero(keep.ravel()), glon, glat, keep


def _hour(cands, rows: np.ndarray, cols: np.ndarray, cells: np.ndarray):
    """(cycle, lead, u, v, tp) for one hour on the kept cells; None if no candidate is posted."""
    for c, lead in cands:
        if lead > LAST_LEAD:
            continue
        try:
            m = gfs.read_messages(c, lead, MESSAGES, path=key(c, lead))
        except Exception as exc:
            log.warning("GFS-Wave %s f%03d: %s", f"{c:%Y-%m-%dT%HZ}", lead, exc)
            continue
        cut = lambda a: a[np.ix_(rows, cols)].ravel()[cells]  # noqa: E731
        u, v = components(cut(m["hs"]), cut(m["dir"]))
        return c, lead, u, v, cut(m["tp"]).astype(np.float32)
    return None


def files(glon, glat, keep, u, v, tp) -> dict[str, bytes]:
    nodes, quad = shelf.quads(glon, glat, keep)
    levels = fields.arrow_levels(glon[keep] / 2, glat[keep] / 2)
    return {"gfswave.bin": tiles.encode(nodes, quad, levels, u, v), "gfswave-ts.bin": tiles.encode_values({"tp": tp})}


def _cleanup(ts: tiles.TileStore, latest: dict) -> None:
    named = {m.get("run", "").rsplit("/", 1)[-1] for m in latest.get("models", {}).values()}
    for run in ts.runs(f"{BASE}/runs")[:-KEEP_RUNS]:
        if run not in named:
            ts.delete_run(f"{BASE}/runs", run)


def publish(store: Store, end: datetime | None = None, ts: tiles.TileStore | None = None, *, has_lead=None) -> list[str]:
    """The run's window of GFS-Wave into the tile store. Returns faults."""
    failed: list[str] = []
    ts = ts or tiles.store_for(store.root)
    if ts is None:
        log.info("shelf waves: no tile store configured (LHZN_BLUE_TILES); skipped")
        return failed
    has_lead = has_lead or _has_lead
    now = shelf_wind._hour(end)
    rel = f"waves/runs/{now:%Y%m%dT%HZ}"
    deadline = time.monotonic() + TIME_BUDGET_S
    try:
        water_lon, water_lat, box = shelf_wind._domain(ts)
        hours = shelf_wind._window(now)
        plan = shelf_wind.gfs_plan(hours, shelf_wind.gfs_newest(now, hours[-1], has_lead))
        if not plan:
            raise RuntimeError("GFS-Wave: no cycle reaches the window")
        newest = max(cands[0][0] for cands in plan.values())
        rows, cols, cells, glon, glat, keep = _grid(newest, water_lon, water_lat, box)
        held, cyc, u, v, tp = shelf_wind._gather(plan, lambda cands: _hour(cands, rows, cols, cells), deadline, "GFS-Wave")
        for name, blob in files(glon, glat, keep, u, v, tp).items():
            ts.put(f"shelf/v1/{rel}/{name}", blob, IMMUTABLE_S, immutable=True)
    except Exception as exc:
        outages.record(failed, "shelf waves gfswave", exc, log)
        return failed
    entry = {"source": SOURCE, "run": rel, "wide": f"{rel}/gfswave.bin", "ts": f"{rel}/gfswave-ts.bin", "times": [iso(t.tz_localize("UTC")) for t in held], "cycles": cyc, "cells": int(cells.size)}
    prev = json.loads(ts.get(LATEST) or b"{}")
    latest = {"schema": SCHEMA, "generated_at": iso(now.tz_localize("UTC")), "base_zoom": tiles.BASE_ZOOM, "models": {**prev.get("models", {}), "gfswave": entry}}
    ts.put(LATEST, json.dumps(latest, separators=(",", ":")).encode(), LATEST_S, "application/json")
    log.info("shelf waves: GFS-Wave %d hours, %d cells", len(held), cells.size)
    try:
        _cleanup(ts, latest)
    except Exception as exc:  # old runs stay until the next run; nothing is lost
        log.warning("shelf waves cleanup: %s", exc)
    return failed
