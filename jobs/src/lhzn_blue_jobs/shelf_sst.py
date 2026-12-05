"""Satellite night sea surface temperature against the shelf models' surface temperature, for the day archive.

The satellite: ACSPO L3S-LEO (NOAA/NESDIS STAR, served by NOAA CoastWatch's THREDDS), the night files of the
mid-morning (AM_N) and afternoon (PM_N) polar orbits for each UTC day, 0.02 degrees, with gaps where cloud hid the sea
(not gap-filled). Pixels kept: quality level 5 (clear sky), water, night (the daytime flag clear). Subsets over
DOPPIO's domain come through THREDDS's NetCDF subset service, about 1.1 MB a day for the two files. (The same product
on CoastWatch's ERDDAP returned 404 in December 2026.) That catalog keeps about a year; an older night comes from NASA
PO.DAAC's archive of the same product (collections L3S_LEO_AM-STAR-v2.80 and L3S_LEO_PM-STAR-v2.81, found through CMR,
subset over OPeNDAP), which needs an Earthdata user token (EARTHDATA_TOKEN, from the environment or
~/.config/lhzn/earthdata.env) or an Earthdata login in ~/.netrc, so it is a backfill path, not the nightly job's.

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
SOURCE_PODAAC = "ACSPO L3S-LEO night SST (NOAA/NESDIS STAR), from NASA PO.DAAC"
CMR = "https://cmr.earthdata.nasa.gov/search/granules.umm_json"
PODAAC = {"AM_N": "L3S_LEO_AM-STAR-v2.80", "PM_N": "L3S_LEO_PM-STAR-v2.81"}  # the archive's collections, by night file
EARTHDATA = "urs.earthdata.nasa.gov"
EARTHDATA_ENV = "~/.config/lhzn/earthdata.env"  # EARTHDATA_TOKEN=..., a user token from urs.earthdata.nasa.gov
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
    source: str = SOURCE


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
        return fetch_night_podaac(day, bbox) if has_earthdata() else None
    return _night(parts, files, water, SOURCE)


def _night(parts, files: list[str], water: int, source: str) -> Night:
    return Night(
        np.concatenate([p[0] for p in parts]),
        np.concatenate([p[1] for p in parts]),
        np.concatenate([p[2] for p in parts]),
        pd.DatetimeIndex(np.concatenate([p[3].values for p in parts])),
        files,
        water,
        source,
    )


def earthdata_token() -> str | None:
    """The Earthdata user token: $EARTHDATA_TOKEN, else EARTHDATA_TOKEN= in EARTHDATA_ENV; None without one."""
    import os

    tok = os.environ.get("EARTHDATA_TOKEN", "").strip()
    if tok:
        return tok
    path = os.path.expanduser(EARTHDATA_ENV)
    try:
        with open(path) as f:
            for line in f:
                key, _, val = line.strip().removeprefix("export ").partition("=")
                if key.strip() == "EARTHDATA_TOKEN" and val.strip():
                    return val.strip().strip("'\"")
    except FileNotFoundError:
        pass
    return None


def has_earthdata() -> bool:
    """Whether an Earthdata token or a ~/.netrc (or $NETRC) login is there; only their presence is checked."""
    import netrc

    if earthdata_token():
        return True
    try:
        return netrc.netrc().authenticators(EARTHDATA) is not None
    except (FileNotFoundError, netrc.NetrcParseError):
        return False


def podaac_granules(session, day: pd.Timestamp) -> dict[str, str]:
    """The day's night granules in the PO.DAAC archive: orbit -> OPeNDAP URL (CMR's record; day granules left out)."""
    out: dict[str, str] = {}
    for orbit, short in PODAAC.items():
        r = session.get(CMR, params={"short_name": short, "temporal": f"{day:%Y-%m-%d}T00:00:00Z,{day:%Y-%m-%d}T23:59:59Z", "page_size": 20}, timeout=TIMEOUT_S)
        r.raise_for_status()
        for item in r.json().get("items", []):
            umm = item.get("umm", {})
            if f"LEO_{orbit}-" not in umm.get("GranuleUR", ""):
                continue
            urls = [u["URL"] for u in umm.get("RelatedUrls", []) if "opendap.earthdata.nasa.gov" in u.get("URL", "")]
            if urls:
                out[orbit] = urls[0]
                break
    return out


_GRID: dict[str, tuple[np.ndarray, np.ndarray]] = {}  # collection -> its lat, lon (fixed 0.02 degree grid)


def index_range(coord: np.ndarray, lo: float, hi: float) -> tuple[int, int]:
    """The first and last index of `coord` (ascending or descending) inside [lo, hi], widened by one cell each way."""
    inside = np.flatnonzero((coord >= lo) & (coord <= hi))
    if not inside.size:
        raise ValueError(f"no grid point in {lo}..{hi}")
    return max(0, int(inside[0]) - 1), min(len(coord) - 1, int(inside[-1]) + 1)


def _dap4(session, url: str, ce: str) -> bytes:
    tok = earthdata_token()  # sent to the OPeNDAP server only, not to CMR's public search
    headers = {"Authorization": f"Bearer {tok}"} if tok else None
    r = session.get(f"{url}.dap.nc4", params={"dap4.ce": ce}, headers=headers, timeout=TIMEOUT_S)
    r.raise_for_status()
    return r.content


def fetch_night_podaac(day, bbox, session=None) -> Night | None:
    """As fetch_night, from PO.DAAC's archive: each orbit's night granule subset to `bbox` over OPeNDAP (DAP4)."""
    import xarray as xr

    day = pd.Timestamp(day).normalize()
    session = session or _session()  # a token goes in _dap4's header; without one, requests applies ~/.netrc on the
    # redirect to Earthdata login and keeps its cookie
    W, S, E, N = (float(x) for x in bbox)
    parts, files, water = [], [], 0
    for orbit, url in podaac_granules(session, day).items():
        coll = PODAAC[orbit]
        if coll not in _GRID:
            with xr.open_dataset(io.BytesIO(_dap4(session, url, "/lat;/lon")), engine="h5netcdf") as ds:
                _GRID[coll] = (np.asarray(ds["lat"].values), np.asarray(ds["lon"].values))
        lat, lon = _GRID[coll]
        i0, i1 = index_range(lat, S, N)
        j0, j1 = index_range(lon, W, E)
        box = f"[0][{i0}:1:{i1}][{j0}:1:{j1}]"
        ce = ";".join([f"/lat[{i0}:1:{i1}]", f"/lon[{j0}:1:{j1}]", "/time", *(f"/{v}{box}" for v in VARIABLES)])
        lon_c, lat_c, sst, when, n_water = read_pixels(_dap4(session, url, ce))
        keep = (lon_c >= W) & (lon_c <= E) & (lat_c >= S) & (lat_c <= N)  # the one-cell margin back off
        parts.append((lon_c[keep], lat_c[keep], sst[keep], when[keep]))
        files.append(url.rsplit("/", 1)[-1])
        water += n_water
    if not parts:
        return None
    return _night(parts, files, water, SOURCE_PODAAC)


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


def necofs_files(grid, nodes, tri, centers, cells, res: dict) -> tuple[bytes, dict, bytes, int]:
    """The NECOFS value pack by the currents' tiles (same keys and element order), its index, and the wide blob. The
    wide view averages over the elements with pixels only: wide_view's area-weighted means of the value times "has
    pixels" and of "has pixels", divided. The fourth value is the wide blob's element count."""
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
    return b"".join(blobs), index, _blob(wd, ws), int(wd.size)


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
        pack, index, wide, n_wide = necofs_files(grid, nodes, tri, centers, cells, res)
        if models["necofs"].get("wide_cells") not in (None, n_wide):
            # The page draws the wide blob only over a currents file with as many elements.
            raise ValueError(f"NECOFS wide view has {n_wide} cells, the day's wide currents {models['necofs']['wide_cells']}")
        put("necofs-sst.bin", pack)
        put("necofs-wide-sst.bin", wide)
        models["necofs"]["sst"] = {"wide": f"{rel}/necofs-wide-sst.bin", "pack": f"{rel}/necofs-sst.bin", "tiles": index, **summary(res)}
        done = True
    if not done:
        return None
    return {
        "source": night.source,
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
