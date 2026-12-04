"""Satellite night sea surface temperature against the shelf models' surface temperature, for the day archive.

The satellite: ACSPO L3S-LEO (NOAA/NESDIS STAR, served by NOAA CoastWatch's THREDDS), the night files of the
mid-morning (AM_N) and afternoon (PM_N) polar orbits for each UTC day, 0.02 degrees, with gaps where cloud hid the sea
(not gap-filled). Pixels kept: quality level 5 (clear sky), water, night (the daytime flag clear). Subsets over
DOPPIO's domain come through THREDDS's NetCDF subset service, about 1.1 MB a day for the two files. (The same product
on CoastWatch's ERDDAP returned 404 in December 2026.)

Each pixel is set against the model hour nearest its own observation time, then averaged per model cell: DOPPIO's
water cell with the nearest center (within NEAR_DEG, cos-lat scaled), NECOFS's element containing it; an element
smaller than a pixel that holds no pixel's center takes the clear pixel it lies in, so the finest parts of the mesh
are not left blank between pixel centers (the median element holds 2). A day's files
are value blobs in the order of its currents files (tiles.encode_values), one step (the night), with the fields
``dsst`` (model minus satellite, deg C) and ``sat`` (the satellite, deg C): DOPPIO's whole grid, NECOFS's tiles and
its wide view (area-weighted means over the elements that hold pixels).

Measured over November 2026 (per cell): bias -0.05 C (DOPPIO) and -0.03 C (NECOFS), RMS 0.68 C for both; per pixel,
-0.04 C and 0.71 C (DOPPIO), -0.01 C and 0.81 C (NECOFS); a median 31% of
DOPPIO's cells at least half clear in each night file. DOPPIO assimilates satellite SST, so its fit is not an
independent test.
"""

from __future__ import annotations

import io
import logging
import re
from dataclasses import dataclass

import numpy as np
import pandas as pd

from . import shelf, tiles
from .merlin import USER_AGENT

log = logging.getLogger(__name__)

THREDDS = "https://coastwatch.noaa.gov/thredds"
CATALOGS = {"AM_N": "gridLEOAMNRTL3SWW00", "PM_N": "gridLEOPMNRTL3SWW00"}  # night files of the two orbits
SOURCE = "ACSPO L3S-LEO night SST (NOAA/NESDIS STAR), from NOAA CoastWatch"
VARIABLES = ("sea_surface_temperature", "quality_level", "l2p_flags", "sst_dtime")
LAND, DAYTIME = 2, 512  # l2p_flags bits
CLEAR = 5  # quality level: clear sky
NEAR_DEG = 0.05  # a pixel belongs to the nearest DOPPIO water center within this (cos-lat scaled degrees)
PIXEL_DEG = 0.02  # the satellite's grid
HOUR_TOL = pd.Timedelta(minutes=90)  # a pixel this far from every model hour of the day is left out
TIMEOUT_S = 120


@dataclass
class Night:
    """A UTC day's clear night pixels from both orbits."""

    lon: np.ndarray
    lat: np.ndarray
    sst: np.ndarray  # deg C
    when: pd.DatetimeIndex  # each pixel's observation time (UTC, naive)
    files: list[str]  # the orbit files read
    water: int  # water pixels in the files (each file counted)


def _session():
    import requests

    s = requests.Session()
    s.headers["User-Agent"] = USER_AGENT
    return s


def file_path(session, day: pd.Timestamp, orbit: str) -> str | None:
    """The THREDDS path of a day's night file for one orbit, or None if it is not out yet."""
    url = f"{THREDDS}/catalog/{CATALOGS[orbit]}/{day:%Y}/{day.dayofyear:03d}/catalog.xml"
    r = session.get(url, timeout=TIMEOUT_S)
    if r.status_code == 404:
        return None
    r.raise_for_status()
    paths = [p for p in re.findall(r'urlPath="([^"]+)"', r.text) if f"LEO_{orbit}-" in p]
    return paths[0] if paths else None


def read_pixels(raw: bytes) -> tuple[np.ndarray, np.ndarray, np.ndarray, pd.DatetimeIndex, int]:
    """One night file's subset: the clear pixels' lon, lat, SST (deg C) and times, and the count of water pixels."""
    import xarray as xr

    with xr.open_dataset(io.BytesIO(raw), engine="h5netcdf") as ds:
        sst = np.asarray(ds["sea_surface_temperature"].values[0], dtype=np.float64)
        ql = np.asarray(ds["quality_level"].values[0])
        flags = np.nan_to_num(np.asarray(ds["l2p_flags"].values[0], dtype=np.float64)).astype(np.int64)
        dt = np.asarray(ds["sst_dtime"].values[0])
        t0 = pd.Timestamp(ds["time"].values[0])
        lat, lon = np.meshgrid(ds["lat"].values, ds["lon"].values, indexing="ij")
    if np.issubdtype(dt.dtype, np.timedelta64):
        dt = dt / np.timedelta64(1, "s")
    dt = dt.astype(np.float64)
    if np.nanmax(sst, initial=-np.inf) > 200:  # kelvin
        sst = sst - 273.15
    water = (flags & LAND) == 0
    clear = water & np.isfinite(sst) & (ql == CLEAR) & ((flags & DAYTIME) == 0) & np.isfinite(dt)
    when = t0 + pd.to_timedelta(dt[clear], unit="s")
    if when.tz is not None:
        when = when.tz_localize(None)
    return lon[clear], lat[clear], sst[clear], pd.DatetimeIndex(when), int(water.sum())


def fetch_night(day, bbox, session=None) -> Night | None:
    """A UTC day's clear night pixels in `bbox` (west, south, east, north) from both orbits, or None while neither
    file is out."""
    day = pd.Timestamp(day).normalize()
    session = session or _session()
    W, S, E, N = (float(x) for x in bbox)
    parts, files, water = [], [], 0
    for orbit in CATALOGS:
        path = file_path(session, day, orbit)
        if path is None:
            continue
        q = "&".join(f"var={v}" for v in VARIABLES)
        r = session.get(f"{THREDDS}/ncss/grid/{path}?{q}&north={N}&south={S}&west={W}&east={E}&accept=netcdf4", timeout=TIMEOUT_S)
        r.raise_for_status()
        lon, lat, sst, when, n_water = read_pixels(r.content)
        parts.append((lon, lat, sst, when))
        files.append(path.rsplit("/", 1)[-1])
        water += n_water
    if not parts:
        return None
    return Night(
        np.concatenate([p[0] for p in parts]),
        np.concatenate([p[1] for p in parts]),
        np.concatenate([p[2] for p in parts]),
        pd.DatetimeIndex(np.concatenate([p[3].values for p in parts])),
        files,
        water,
    )


def _hours(times: pd.DatetimeIndex, when: pd.DatetimeIndex) -> np.ndarray:
    """Each pixel's nearest model hour, or -1 beyond HOUR_TOL of all of them."""
    return pd.DatetimeIndex(times).get_indexer(when, method="nearest", tolerance=HOUR_TOL)


def _cell_means(idx: np.ndarray, model: np.ndarray, sat: np.ndarray, n: int) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Per cell: model minus satellite and the satellite, averaged over its pixels (NaN where none), and the counts."""
    ok = (idx >= 0) & np.isfinite(model) & np.isfinite(sat)
    cnt = np.bincount(idx[ok], minlength=n).astype(np.float64)
    d = np.bincount(idx[ok], weights=model[ok] - sat[ok], minlength=n)
    s = np.bincount(idx[ok], weights=sat[ok], minlength=n)
    with np.errstate(invalid="ignore", divide="ignore"):
        return np.where(cnt > 0, d / cnt, np.nan), np.where(cnt > 0, s / cnt, np.nan), cnt


def doppio_compare(night: Night, lon: np.ndarray, lat: np.ndarray, wet: np.ndarray, times, temp: np.ndarray) -> dict:
    """DOPPIO's water cells (in the order of its files) against the night: dsst, sat, n."""
    from scipy.spatial import cKDTree

    dist, cell = cKDTree(shelf._scaled(lon[wet], lat[wet])).query(shelf._scaled(night.lon, night.lat), distance_upper_bound=NEAR_DEG)
    n = int(wet.sum())
    cell = np.where(np.isfinite(dist), cell, -1)
    hour = _hours(times, night.when)
    keep = (cell >= 0) & (hour >= 0)
    model = np.full(night.sst.shape, np.nan)
    model[keep] = temp[hour[keep], cell[keep]]
    d, s, cnt = _cell_means(np.where(keep, cell, -1), model, night.sst, n)
    return {"dsst": d, "sat": s, "n": cnt, "px": _pixel_diffs(model, night.sst)}


def necofs_compare(night: Night, nodes: np.ndarray, tri: np.ndarray, times, temp: np.ndarray, centers: np.ndarray | None = None) -> dict:
    """NECOFS's elements (in the order of its files) against the night: dsst, sat, n. With `centers`, an element
    holding no pixel's center takes the clear pixel whose 0.02 degree square holds its own center (n = 1)."""
    from scipy.spatial import cKDTree

    elem = shelf.containing(nodes, tri, night.lon, night.lat)
    hour = _hours(times, night.when)
    keep = (elem >= 0) & (hour >= 0)
    model = np.full(night.sst.shape, np.nan)
    model[keep] = temp[hour[keep], elem[keep]]
    d, s, cnt = _cell_means(np.where(keep, elem, -1), model, night.sst, len(tri))
    px_diffs = _pixel_diffs(model, night.sst)  # before the pixel-square fill, which reuses pixels
    empty = np.flatnonzero(cnt == 0)
    if centers is not None and empty.size and night.sst.size:
        dist, px = cKDTree(np.c_[night.lon, night.lat]).query(centers[empty], p=np.inf, distance_upper_bound=PIXEL_DEG / 2)
        ok = np.isfinite(dist)
        ids, px = empty[ok], px[ok]
        h = hour[px]
        ids, px, h = ids[h >= 0], px[h >= 0], h[h >= 0]
        m = temp[h, ids]
        good = np.isfinite(m)
        ids, px, m = ids[good], px[good], m[good]
        d[ids], s[ids], cnt[ids] = m - night.sst[px], night.sst[px], 1.0
    return {"dsst": d, "sat": s, "n": cnt, "px": px_diffs}


def _pixel_diffs(model: np.ndarray, sat: np.ndarray) -> np.ndarray:
    """Model minus satellite at each pixel matched to a cell and an hour."""
    ok = np.isfinite(model) & np.isfinite(sat)
    return model[ok] - sat[ok]


def summary(res: dict) -> dict:
    """Cells with a value, and the bias and RMS over the clear pixels (deg C, each pixel once, against the cell holding
    it), so the figures do not lean toward where a mesh is dense."""
    cells = int(np.isfinite(res["dsst"]).sum())
    d = res["px"]
    if not d.size:
        return {"cells": cells, "pixels": 0}
    return {"cells": cells, "pixels": int(d.size), "bias": round(float(d.mean()), 3), "rms": round(float(np.sqrt((d**2).mean())), 3)}


def _blob(d: np.ndarray, s: np.ndarray) -> bytes:
    return tiles.encode_values({"dsst": d[None, :], "sat": s[None, :]})


def doppio_files(res: dict) -> bytes:
    return _blob(res["dsst"], res["sat"])


def necofs_files(grid, nodes, tri, centers, cells, res: dict) -> tuple[bytes, dict, bytes]:
    """The NECOFS value pack by the currents' tiles (same keys and element order), its index, and the wide blob. The
    wide view averages over the elements with pixels only: wide_view's area-weighted means of the value times "has
    pixels" and of "has pixels", divided."""
    d, s = res["dsst"], res["sat"]
    blobs, index, off = [], {}, 0
    for key, members in sorted(tiles.pyramid(centers[:, 0], centers[:, 1]).items()):
        blob = _blob(d[members], s[members])
        index[key] = [off, len(blob), int(members.size)]
        blobs.append(blob)
        off += len(blob)
    has = np.isfinite(d)
    a = np.vstack([np.where(has, d, 0.0), np.where(has, s, 0.0)])
    b = np.vstack([has, has]).astype(np.float64)
    wa, wb = shelf.wide_view(grid, nodes, tri, centers, cells, a, b)[3:5]
    with np.errstate(invalid="ignore", divide="ignore"):
        wd, ws = (np.where(wb[k] > 0, wa[k] / wb[k], np.nan) for k in (0, 1))
    return b"".join(blobs), index, _blob(wd, ws)


def add_day(put, rel: str, models: dict, night: Night, doppio=None, necofs=None) -> dict | None:
    """The night against each model read for the day: writes its files (put(name, blob)) and an ``sst`` entry into
    each model's index entry; returns the day's ``sst`` entry, or None when no model was compared.
    `doppio`: (lon, lat, wet, times, temp); `necofs`: (grid, nodes, tri, centers, cells, times, temp)."""
    done = False
    if doppio is not None and "doppio" in models:
        lon, lat, wet, times, temp = doppio
        res = doppio_compare(night, lon, lat, wet, times, temp)
        put("doppio-sst.bin", doppio_files(res))
        models["doppio"]["sst"] = {"wide": f"{rel}/doppio-sst.bin", **summary(res)}
        done = True
    if necofs is not None and "necofs" in models:
        grid, nodes, tri, centers, cells, times, temp = necofs
        res = necofs_compare(night, nodes, tri, times, temp, centers)
        pack, index, wide = necofs_files(grid, nodes, tri, centers, cells, res)
        put("necofs-sst.bin", pack)
        put("necofs-wide-sst.bin", wide)
        models["necofs"]["sst"] = {"wide": f"{rel}/necofs-wide-sst.bin", "pack": f"{rel}/necofs-sst.bin", "tiles": index, **summary(res)}
        done = True
    if not done:
        return None
    return {
        "source": SOURCE,
        "files": night.files,
        "night": [f"{night.when.min():%Y-%m-%dT%H:%MZ}", f"{night.when.max():%Y-%m-%dT%H:%MZ}"] if len(night.when) else None,
        "clear": int(night.sst.size),
        "water": night.water,
    }


def domain_bbox() -> list[float]:
    """DOPPIO's domain (west, south, east, north), rounded outward to the satellite's 0.02 degrees."""
    from forcingkit.fetchers import doppio as fk

    w, s, e, n = fk.DOMAIN_BBOX
    return [float(np.floor(w * 50) / 50), float(np.floor(s * 50) / 50), float(np.ceil(e * 50) / 50), float(np.ceil(n * 50) / 50)]
