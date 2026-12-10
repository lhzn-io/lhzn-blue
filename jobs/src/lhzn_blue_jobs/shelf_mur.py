"""Sea surface temperature over the Northeast U.S. Shelf for the map: NASA JPL's MUR analysis on its own 0.01 degree
grid, the same product as the Sound's and the Piscataqua Region's SST layer (fields.py), into the shelf's tile store.

The box is the shelf page's (stations/northeast-shelf.json's ``waterway.bbox``): about 1,100 by 1,050 pixels. MUR is a
gap-free analysis that also gives values over some land (Long Island, Martha's Vineyard, Nantucket and parts of Nova
Scotia carry interpolated temperatures), so each pixel is kept only where NOAA's ETOPO 2022 (15 arc-seconds, about
450 m) puts at least half of its own samples inside the pixel below 0 m: the sea, bays and sounds, not lakes. The mask
depends only on MUR's grid; it is computed once and kept in the tile store (``sst/water.npz``), and computed again if
MUR's grid over the box ever changes. The Sound's raster is cut instead to the NECOFS mesh (fields.cut_to_water).

Each run reads the last ``WINDOW_DAYS`` of MUR (fields.RASTERS's window for SST: each pixel's newest analysis, with its
age) and names the result by the newest analysis day in it. A day already in the store is not written again, so the
job's four runs a day write once a day, when MUR posts a new analysis (about a day behind).

Published layout (under ``shelf/v1/``):

- ``sst/days/<YYYYMMDD>/mur.bin``: a values blob (tiles.encode_values) over the grid's pixels, row-major from the
  south-west: ``sst`` (deg C, rounded to 0.01) as a static uint16 field (65535 where there is no value: land,
  outside the box) and ``age`` (days since the pixel's analysis) as one uint8 step. Immutable; ``KEEP_DAYS`` kept, for
  the time bar's past days later.
- ``sst-latest.json`` (5 minutes): ``{schema, generated_at, day, time, file, grid, window_days, units, products,
  source, attribution, water, days}``; ``grid`` as fields.raster's (south-west pixel center, spacing, size); ``days``
  the days held, oldest first.

R2 writes: 2 on the run that finds a new day, none otherwise; the mask's first computation 1 more. No Workers KV.
"""

from __future__ import annotations

import io
import json
import logging
from datetime import datetime

import numpy as np
import pandas as pd

from . import coastwatch_guard, outages, tiles
from .build import SCHEMA, Store, iso, now_utc
from .merlin import USER_AGENT

log = logging.getLogger(__name__)

BASE = "shelf/v1/sst"
LATEST = "shelf/v1/sst-latest.json"
MASK = "sst/water.npz"
BBOX = [-76.0, 35.0, -65.0, 45.5]  # stations/northeast-shelf.json, waterway.bbox
WINDOW_DAYS = 2  # fields.RASTERS["sst"]
SST_STEP = 0.01  # deg C, fields.RASTERS["sst"]
KEEP_DAYS = 90
LATEST_S = 300
IMMUTABLE_S = 365 * 86400
ETOPO = "https://coastwatch.pfeg.noaa.gov/erddap/griddap/ETOPO_2022_v1_15s.nc"
ETOPO_CHUNK_DEG = 1.5  # rows of the box per request (about 360 by 2,640 samples)
WATER_SHARE = 0.5  # a pixel is water when at least this share of its ETOPO samples lies below 0 m
WATER = "NOAA ETOPO 2022 (15 arc-second): pixels at least half below 0 m"


def _grid(lon: np.ndarray, lat: np.ndarray) -> dict:
    return {
        "lon0": round(float(lon[0]), 6),
        "lat0": round(float(lat[0]), 6),
        "dlon": round(float(np.diff(lon).mean()), 7),
        "dlat": round(float(np.diff(lat).mean()), 7),
        "nx": int(lon.size),
        "ny": int(lat.size),
    }


def etopo(bbox: list[float]) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """ETOPO 2022's 15 arc-second elevation over the box (m, below 0 the sea floor): lon, lat (ascending), z (lat, lon)."""
    import requests
    import xarray as xr

    x0, y0, x1, y1 = bbox
    parts, lon = [], None
    edges = np.arange(y0, y1, ETOPO_CHUNK_DEG)
    for a in edges:
        b = min(y1, a + ETOPO_CHUNK_DEG)
        q = f"z[({a:.5f}):1:({b - 1e-6:.5f})][({x0:.5f}):1:({x1:.5f})]"
        r = requests.get(f"{ETOPO}?{q}", headers={"User-Agent": USER_AGENT}, timeout=300)
        r.raise_for_status()
        with xr.open_dataset(io.BytesIO(r.content)) as ds:
            ds = ds.sortby("latitude")
            parts.append((ds["latitude"].values, ds["z"].values.astype(np.float32)))
            lon = ds["longitude"].values
    lat = np.concatenate([p[0] for p in parts])
    z = np.concatenate([p[1] for p in parts], axis=0)
    lat, keep = np.unique(lat, return_index=True)  # a row on a chunk's edge comes once
    return lon, lat, z[keep]


def water_mask(grid: dict, lon: np.ndarray, lat: np.ndarray, z: np.ndarray) -> np.ndarray:
    """(ny, nx) bool: the pixels of ``grid`` where at least WATER_SHARE of the elevation samples whose centers fall
    inside the pixel lie below 0 m (a pixel with no sample is land)."""
    nx, ny = grid["nx"], grid["ny"]
    i = np.floor((lon - (grid["lon0"] - grid["dlon"] / 2)) / grid["dlon"]).astype(np.int64)
    j = np.floor((lat - (grid["lat0"] - grid["dlat"] / 2)) / grid["dlat"]).astype(np.int64)
    ii, jj = np.meshgrid(i, j)
    inside = (ii >= 0) & (ii < nx) & (jj >= 0) & (jj < ny)
    cell = (jj * nx + ii)[inside]
    total = np.bincount(cell, minlength=nx * ny)
    sea = np.bincount(cell, weights=(z[inside] < 0).astype(np.float64), minlength=nx * ny)
    share = np.divide(sea, total, out=np.zeros(nx * ny), where=total > 0)
    return (share >= WATER_SHARE).reshape(ny, nx)


def _mask(ts: tiles.TileStore, grid: dict) -> np.ndarray:
    """The water mask for MUR's grid, from the tile store, else computed from ETOPO and kept there."""
    blob = ts.get(f"shelf/v1/{MASK}")
    if blob:
        with np.load(io.BytesIO(blob)) as f:
            if json.loads(str(f["grid"])) == grid:
                return f["water"]
        log.info("shelf sst: MUR's grid changed; computing the water mask again")
    water = water_mask(grid, *etopo(BBOX))
    buf = io.BytesIO()
    np.savez_compressed(buf, water=water, grid=json.dumps(grid, sort_keys=True))
    ts.put(f"shelf/v1/{MASK}", buf.getvalue(), 86400)
    log.info("shelf sst: water mask %d of %d pixels", int(water.sum()), water.size)
    return water


def encode(value: np.ndarray, age: np.ndarray) -> bytes:
    """The day's file: sst (static, uint16) and age (one step, uint8) per pixel, row-major from the south. The
    temperature is rounded to SST_STEP first, the Sound's raster step (fields.RASTERS): 0.40 MB a day against 1.2 MB
    at MUR's 0.001 C."""
    sst = np.round(np.asarray(value, dtype=np.float64).ravel() / SST_STEP) * SST_STEP
    return tiles.encode_values({"age": np.asarray(age, dtype=np.float64).reshape(1, -1), "sst": sst})


def _cleanup(ts: tiles.TileStore, keep: list[str]) -> None:
    for day in ts.runs(f"{BASE}/days"):
        if day not in keep:
            ts.delete_run(f"{BASE}/days", day)


def publish(store: Store, end: datetime | None = None, ts: tiles.TileStore | None = None) -> list[str]:
    """The newest MUR day over the box into the tile store, when not there yet. Returns faults."""
    from forcingkit.fetchers import coastwatch

    failed: list[str] = []
    ts = ts or tiles.store_for(store.root)
    if ts is None:
        log.info("shelf sst: no tile store configured (LHZN_BLUE_TILES); skipped")
        return failed
    end = end or now_utc()
    t_end = pd.Timestamp(end)
    t_end = t_end.tz_localize("UTC") if t_end.tzinfo is None else t_end.tz_convert("UTC")
    ids = coastwatch.QUANTITIES["sst"]
    try:
        # CoastWatch asked once with a short timeout first (coastwatch_guard): a server that is not answering costs
        # 15 s, not three 180 s connection timeouts (9 min of the shelf-wind run, 2026-12-09).
        coastwatch_guard.require(ids)
        try:
            ds = coastwatch.composite(ids, BBOX, end, WINDOW_DAYS)
        except Exception as exc:
            coastwatch_guard.failed(ids, exc)
            raise
        lon, lat = ds["lon"].values, ds["lat"].values
        value = ds["value"].values.astype(np.float64)
        age = ds["age_days"].values.astype(np.float64)
        if not np.isfinite(value).any():
            raise ValueError("MUR: no value over the box")
        grid = _grid(lon, lat)
        newest = t_end - pd.Timedelta(days=float(np.nanmin(age)))  # the newest analysis in the composite
        day = f"{newest:%Y%m%d}"
        held = ts.runs(f"{BASE}/days")
        if day in held and ts.get(LATEST):
            log.info("shelf sst: MUR %s already held", day)
            return failed
        water = _mask(ts, grid)
        value[~water] = np.nan
        age[~np.isfinite(value)] = np.nan
        rel = f"sst/days/{day}/mur.bin"
        ts.put(f"shelf/v1/{rel}", encode(value, age), IMMUTABLE_S, immutable=True)
    except Exception as exc:
        outages.record(failed, "shelf sst mur", exc, log)
        return failed
    days = sorted(set(held) | {day})[-KEEP_DAYS:]
    products = str(ds.attrs.get("products", "")).split(",")
    latest = {
        "schema": SCHEMA,
        "generated_at": iso(t_end),
        "day": f"{day[:4]}-{day[4:6]}-{day[6:]}",
        "time": iso(newest),
        "file": rel,
        "grid": grid,
        "window_days": WINDOW_DAYS,
        "units": ds["value"].attrs.get("units", "degC"),
        "products": products,
        "source": [coastwatch.PRODUCTS[p].dataset for p in products if p in coastwatch.PRODUCTS],
        "attribution": ds.attrs.get("attribution", ""),
        "water": WATER,
        "days": [f"{d[:4]}-{d[4:6]}-{d[6:]}" for d in days],
    }
    ts.put(LATEST, json.dumps(latest, separators=(",", ":")).encode(), LATEST_S, "application/json")
    log.info("shelf sst: MUR %s, %d of %d pixels water with a value", day, int(np.isfinite(value).sum()), value.size)
    try:
        _cleanup(ts, days)
    except Exception as exc:  # old days stay until the next run; nothing is lost
        log.warning("shelf sst cleanup: %s", exc)
    return failed
