"""Sea surface temperature over the Northeast U.S. Shelf for the map: NASA JPL's MUR analysis on its own 0.01 degree
grid, the same product as the Sound's and the Piscataqua Region's SST layer (fields.py), into the shelf's tile store.

The box is the shelf page's (stations/northeast-shelf.json's ``waterway.bbox``): about 1,450 by 1,100 pixels. MUR is a
gap-free analysis that also gives values over some land (Long Island, Martha's Vineyard, Nantucket and parts of Nova
Scotia carry interpolated temperatures), so each pixel is kept only where NOAA's ETOPO 2022 (15 arc-seconds, about
450 m) puts at least half of its own samples inside the pixel below 0 m: the sea, bays and sounds, not lakes. The mask
depends only on MUR's grid; it is computed once and kept in the tile store (``sst/water.npz``), and computed again if
MUR's grid over the box ever changes (a new box included). Lakes stay out: ETOPO gives most lakes' surface, above
0 m; Lake Ontario's bed lies below 0 m, so the box's corner that holds it (``FRESH_WATER``) is land here. A
day on another grid than the index's starts the days afresh: the old grid's day files are deleted, never drawn on the
new grid. The Sound's raster is cut instead to the NECOFS mesh (fields.cut_to_water).

Each run reads the last ``WINDOW_DAYS`` of MUR (fields.RASTERS's window for SST: each pixel's newest analysis, with its
age) and names the result by the newest analysis day in it. A day already in the store is not written again, so the
job's four runs a day write once a day, when MUR posts a new analysis (about a day behind).

MUR posts each day's analysis again as later observations arrive: in NASA's CMR a granule's revision id rises by
about two a day for nine days, then settles (checked 2026-12-15; the first 12-11 analysis differed from the settled one
by 0.35 C on average, up to 3.3 C). Each run asks CMR once for the revisions of the last ``REVISE_DAYS`` and reads
again, from the newest revision, each held day whose revision has moved on (at most ``REVISE_PER_RUN`` a run, the
furthest behind first). A day's file is named by its revision, so every file stays immutable and the index names the
current one; a superseded file is deleted on the next run that rewrites the index, after the index's 5 minutes have
passed for any page that read the old name. Without CMR the run writes the newest day as before, as ``mur.bin``, and
revises nothing.

Published layout (under ``shelf/v1/``):

- ``sst/days/<YYYYMMDD>/mur.r<revision>.bin`` (``mur.bin`` for a day written without a revision: the backfill's
  settled days, days written before 2026-12-15, a run without CMR): a values blob (tiles.encode_values) over the
  grid's pixels, row-major from the south-west: ``sst`` (deg C, rounded to 0.01) as a static uint16 field (65535
  where there is no value: land, outside the box) and ``age`` (days since the pixel's analysis at the run that wrote
  it) as one uint8 step. Immutable; ``KEEP_DAYS`` kept (two years). The page reads a past day's file when the time
  bar moves to it.
- ``sst-latest.json`` (5 minutes): ``{schema, generated_at, day, time, file, grid, window_days, units, products,
  source, attribution, water, days, extents, files, revisions, superseded}``; ``grid`` as fields.raster's (south-west
  pixel center, spacing, size); ``days`` the days held, oldest first; ``extents`` each held day's lowest and highest
  temperature (deg C), so the page's color range over the days held needs no day file but the one shown; ``files``
  and ``revisions`` each revised day's file and CMR revision (a day absent from ``files`` is at ``mur.bin``);
  ``superseded`` the files replaced by the last revisions, deleted by the next run that writes the index.

R2 writes: 2 on the run that finds a new day, none otherwise; 1 for each revised day and 1 for the index on a run
that revises (about nine a day, once MUR's daily reposts are in); the mask's first computation 1 more. No Workers
KV. ``backfill`` (``shelf-mur --span FIRST:LAST``, by hand) fills past days: one write a day, one for the index.
"""

from __future__ import annotations

import io
import json
import logging
from datetime import datetime

import numpy as np
import pandas as pd

from . import coastwatch_guard, outages, tiles
from .build import SCHEMA, Store, iso, now_utc, shelf_bbox
from .merlin import USER_AGENT

log = logging.getLogger(__name__)

BASE = "shelf/v1/sst"
LATEST = "shelf/v1/sst-latest.json"
MASK = "sst/water.npz"
BBOX = shelf_bbox()  # stations/northeast-shelf.json, waterway.bbox
WINDOW_DAYS = 2  # fields.RASTERS["sst"]
SST_STEP = 0.01  # deg C, fields.RASTERS["sst"]
KEEP_DAYS = 731  # two years, for the time bar's date field
LATEST_S = 300
IMMUTABLE_S = 365 * 86400
REVISE_DAYS = 10  # MUR's reposts of a day end about nine days after it (CMR revision ids, checked 2026-12-15)
REVISE_PER_RUN = 5  # days read again in one run; the job's four runs a day cover the nine reposted each day
# ETOPO 2022 on two NOAA ERDDAP servers, tried in order: NOAA OceanWatch (Pacific Islands Fisheries Science Center),
# whose copy runs 0 to 360 degrees east, then NOAA CoastWatch (West Coast Node), -180 to 180, which refuses
# connections from some cloud networks. The two return the same values (checked 2026-12-14).
ETOPO_SERVERS = (
    ("https://oceanwatch.pifsc.noaa.gov/erddap/griddap/ETOPO_2022_v1_15s.nc", 360.0),
    ("https://coastwatch.pfeg.noaa.gov/erddap/griddap/ETOPO_2022_v1_15s.nc", 0.0),
)
ETOPO_CHUNK_DEG = 1.5  # rows of the box per request (about 360 by 2,640 samples)
WATER_SHARE = 0.5  # a pixel is water when at least this share of its ETOPO samples lies below 0 m
WATER = "NOAA ETOPO 2022 (15 arc-second): pixels at least half below 0 m; Lake Ontario left out"
# Fresh water whose bed ETOPO puts below 0 m: Lake Ontario and the upper St. Lawrence, the box's north-west corner
# (west, south, east, north). No sea lies there; the Chesapeake and the Hudson are south and east of it.
FRESH_WATER = [(-78.0, 42.5, -75.0, 46.5)]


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
    """ETOPO 2022's 15 arc-second elevation over the box (m, below 0 the sea floor): lon (-180 to 180), lat
    (ascending), z (lat, lon). From the first of ETOPO_SERVERS that answers every request; the box must not cross
    the meridian where a server's longitudes wrap (0 degrees for OceanWatch's copy)."""
    errors = []
    for url, shift in ETOPO_SERVERS:
        try:
            return _etopo_from(url, shift, bbox)
        except Exception as err:  # noqa: BLE001 - any failure moves on to the next server
            log.warning("shelf sst: ETOPO from %s failed: %s", url.split("/erddap")[0], err)
            errors.append(err)
    raise RuntimeError(f"ETOPO 2022: every server failed ({len(errors)})") from errors[-1]


def _etopo_from(url: str, shift: float, bbox: list[float]) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """The box from one server, in ETOPO_CHUNK_DEG rows of latitude; ``shift`` is added to a west longitude (360 for
    a server whose longitudes run 0 to 360) and taken off again."""
    import requests
    import xarray as xr

    x0, y0, x1, y1 = bbox

    def e(x: float) -> float:
        return x + shift if x < 0 else x

    parts, lon = [], None
    edges = np.arange(y0, y1, ETOPO_CHUNK_DEG)
    for a in edges:
        b = min(y1, a + ETOPO_CHUNK_DEG)
        q = f"z[({a:.5f}):1:({b - 1e-6:.5f})][({e(x0):.5f}):1:({e(x1):.5f})]"
        r = requests.get(f"{url}?{q}", headers={"User-Agent": USER_AGENT}, timeout=300)
        r.raise_for_status()
        with xr.open_dataset(io.BytesIO(r.content)) as ds:
            ds = ds.sortby("latitude")
            parts.append((ds["latitude"].values, ds["z"].values.astype(np.float32)))
            lon = ds["longitude"].values
    lon = np.where(lon > 180, lon - 360, lon)
    lat = np.concatenate([p[0] for p in parts])
    z = np.concatenate([p[1] for p in parts], axis=0)
    lat, keep = np.unique(lat, return_index=True)  # a row on a chunk's edge comes once
    return lon, lat, z[keep]


def water_mask(grid: dict, lon: np.ndarray, lat: np.ndarray, z: np.ndarray) -> np.ndarray:
    """(ny, nx) bool: the pixels of ``grid`` where at least WATER_SHARE of the elevation samples whose centers fall
    inside the pixel lie below 0 m (a pixel with no sample is land), outside FRESH_WATER."""
    nx, ny = grid["nx"], grid["ny"]
    i = np.floor((lon - (grid["lon0"] - grid["dlon"] / 2)) / grid["dlon"]).astype(np.int64)
    j = np.floor((lat - (grid["lat0"] - grid["dlat"] / 2)) / grid["dlat"]).astype(np.int64)
    ii, jj = np.meshgrid(i, j)
    inside = (ii >= 0) & (ii < nx) & (jj >= 0) & (jj < ny)
    cell = (jj * nx + ii)[inside]
    total = np.bincount(cell, minlength=nx * ny)
    sea = np.bincount(cell, weights=(z[inside] < 0).astype(np.float64), minlength=nx * ny)
    share = np.divide(sea, total, out=np.zeros(nx * ny), where=total > 0)
    water = (share >= WATER_SHARE).reshape(ny, nx)
    clon = grid["lon0"] + grid["dlon"] * np.arange(nx)
    clat = grid["lat0"] + grid["dlat"] * np.arange(ny)
    for w, s, e, n in FRESH_WATER:
        water[np.ix_((clat >= s) & (clat <= n), (clon >= w) & (clon <= e))] = False
    return water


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


def _dashed(day: str) -> str:
    return f"{day[:4]}-{day[4:6]}-{day[6:]}"


def _extent(value: np.ndarray) -> list[float] | None:
    """A day's lowest and highest temperature over the water, for the page's "90 days" color range."""
    v = np.asarray(value, dtype=np.float64)
    v = v[np.isfinite(v)]
    return [round(float(v.min()), 2), round(float(v.max()), 2)] if v.size else None


def _day_file(day: str, revision: int | None = None) -> str:
    """A day's file under ``shelf/v1/``: named by its CMR revision, or ``mur.bin`` without one."""
    return f"sst/days/{day}/mur.r{revision}.bin" if revision else f"sst/days/{day}/mur.bin"


def _extents(ts: tiles.TileStore, days: list[str], known: dict, files: dict | None = None) -> dict:
    """Each held day's extent, from the index where it is already listed, else from the day's file (once)."""
    out = {}
    for d in days:
        k = _dashed(d)
        if k in known:
            out[k] = known[k]
            continue
        blob = ts.get(f"shelf/v1/{(files or {}).get(k) or _day_file(d)}")
        if blob:
            out[k] = _extent(tiles.decode_values(blob)["sst"])
    return out


def _fetch(ts: tiles.TileStore, end: datetime) -> tuple:
    """The newest MUR analysis at ``end`` over the box, cut to the water: (day YYYYMMDD, its time, value, age, grid,
    the composite). Raises on an outage or an empty read."""
    from forcingkit.fetchers import coastwatch

    t_end = pd.Timestamp(end)
    t_end = t_end.tz_localize("UTC") if t_end.tzinfo is None else t_end.tz_convert("UTC")
    ids = coastwatch.QUANTITIES["sst"]
    # CoastWatch asked once with a short timeout first (coastwatch_guard): a server that is not answering costs
    # 15 s, not three 180 s connection timeouts (9 min of the shelf-wind run, 2026-12-09).
    coastwatch_guard.require(ids)
    try:
        ds = coastwatch.composite(ids, BBOX, t_end.to_pydatetime(), WINDOW_DAYS)
    except Exception as exc:
        coastwatch_guard.failed(ids, exc)
        raise
    lon, lat = ds["lon"].values, ds["lat"].values
    value = ds["value"].values.astype(np.float64)
    age = ds["age_days"].values.astype(np.float64)
    if not np.isfinite(value).any():
        raise ValueError("MUR: no value over the box")
    newest = t_end - pd.Timedelta(days=float(np.nanmin(age)))  # the newest analysis in the composite
    return f"{newest:%Y%m%d}", newest, value, age, _grid(lon, lat), ds


def _put_day(
    ts: tiles.TileStore, day: str, value: np.ndarray, age: np.ndarray, grid: dict, revision: int | None = None
) -> tuple[np.ndarray, str]:
    """The day's file, cut to the water: (the values written, the file under ``shelf/v1/``)."""
    water = _mask(ts, grid)
    value = value.copy()
    age = age.copy()
    value[~water] = np.nan
    age[~np.isfinite(value)] = np.nan
    file = _day_file(day, revision)
    ts.put(f"shelf/v1/{file}", encode(value, age), IMMUTABLE_S, immutable=True)
    log.info(
        "shelf sst: MUR %s (revision %s), %d of %d pixels water with a value",
        day, revision or "unknown", int(np.isfinite(value).sum()), value.size,
    )
    return value, file


REVISION_KEYS = ("files", "revisions", "superseded")


def _put_latest(ts: tiles.TileStore, base: dict, held: list[str], known: dict, newest_value: np.ndarray | None = None) -> None:
    """The index: ``base`` (the newest day's fields, with any ``files``, ``revisions`` and ``superseded``) with the
    days held and each day's extent; ``files`` and ``revisions`` are kept to the days held."""
    days = sorted(held)[-KEEP_DAYS:]
    if newest_value is not None:
        known = {**known, base["day"]: _extent(newest_value)}
    keep = {_dashed(d) for d in days}
    files = {k: v for k, v in (base.get("files") or {}).items() if k in keep}
    revisions = {k: v for k, v in (base.get("revisions") or {}).items() if k in keep}
    latest = {
        **{k: v for k, v in base.items() if k not in REVISION_KEYS},
        "days": [_dashed(d) for d in days],
        "extents": _extents(ts, days, known, files),
        "files": files,
        "revisions": revisions,
        "superseded": list(base.get("superseded") or []),
    }
    ts.put(LATEST, json.dumps(latest, separators=(",", ":")).encode(), LATEST_S, "application/json")
    try:
        _cleanup(ts, days)
    except Exception as exc:  # old days stay until the next run; nothing is lost
        log.warning("shelf sst cleanup: %s", exc)


def _previous(ts: tiles.TileStore) -> dict | None:
    blob = ts.get(LATEST)
    return json.loads(blob) if blob else None


def publish(store: Store, end: datetime | None = None, ts: tiles.TileStore | None = None) -> list[str]:
    """The newest MUR day over the box into the tile store, when not there yet, then held days MUR has posted again
    (_revise). Returns faults."""
    failed: list[str] = []
    ts = ts or tiles.store_for(store.root)
    if ts is None:
        log.info("shelf sst: no tile store configured (LHZN_BLUE_TILES); skipped")
        return failed
    t_end = pd.Timestamp(end or now_utc())
    t_end = t_end.tz_localize("UTC") if t_end.tzinfo is None else t_end.tz_convert("UTC")
    try:
        revs = revisions(t_end - pd.Timedelta(days=REVISE_DAYS), t_end)
    except Exception as exc:  # the newest day is still written, as mur.bin; nothing is revised this run
        outages.record(failed, "shelf sst revisions (CMR)", exc, log)
        revs = {}
    try:
        _newest(ts, t_end, revs)
    except Exception as exc:
        outages.record(failed, "shelf sst mur", exc, log)
        return failed
    _revise(ts, revs, failed)
    return failed


def revisions(first: pd.Timestamp, last: pd.Timestamp) -> dict[str, int]:
    """Each MUR granule's revision id in NASA's CMR for the analysis days FIRST to LAST: ``{YYYYMMDD: revision}``.
    One request, no login."""
    import requests
    from forcingkit.fetchers import coastwatch

    p = coastwatch.PRODUCTS[coastwatch.QUANTITIES["sst"][0]]
    params = {
        "collection_concept_id": p.collection,
        "temporal": f"{first:%Y-%m-%dT00:00:00Z},{last:%Y-%m-%dT23:59:59Z}",
        "page_size": 2 * REVISE_DAYS,
    }
    r = requests.get(f"{coastwatch.CMR}/granules.umm_json", params=params, headers={"User-Agent": USER_AGENT}, timeout=60)
    r.raise_for_status()
    return {it["umm"]["GranuleUR"][:8]: int(it["meta"]["revision-id"]) for it in r.json().get("items", [])}


def _newest(ts: tiles.TileStore, t_end: pd.Timestamp, revs: dict[str, int]) -> None:
    """The newest MUR day into the store when not held yet, named by its revision in ``revs``. Raises on an outage."""
    from forcingkit.fetchers import coastwatch

    day, newest, value, age, grid, ds = _fetch(ts, t_end)
    held = ts.runs(f"{BASE}/days")
    prev = _previous(ts)
    if prev and prev.get("grid") != grid:
        # A new grid (the box grew, or MUR's changed): the held days are on the old one; start afresh.
        log.info("shelf sst: MUR's grid differs from the index's; %d held days deleted", len(held))
        for d in held:
            ts.delete_run(f"{BASE}/days", d)
        held, prev = [], None
    if day in held and prev:
        if prev.get("extents") is not None:
            log.info("shelf sst: MUR %s already held", day)
            return
        _put_latest(ts, {k: v for k, v in prev.items() if k not in ("days", "extents")}, held, {})  # extents added
        log.info("shelf sst: MUR %s already held; day extents added to the index", day)
        return
    revision = revs.get(day)
    value, file = _put_day(ts, day, value, age, grid, revision)
    products = str(ds.attrs.get("products", "")).split(",")
    kept = {k: dict((prev or {}).get(k) or {}) for k in ("files", "revisions")}
    if revision:
        kept["files"][_dashed(day)] = file
        kept["revisions"][_dashed(day)] = revision
    base = {
        "schema": SCHEMA,
        "generated_at": iso(t_end),
        "day": _dashed(day),
        "time": iso(newest),
        "file": file,
        "grid": grid,
        "window_days": WINDOW_DAYS,
        "units": ds["value"].attrs.get("units", "degC"),
        "products": products,
        "source": [coastwatch.PRODUCTS[p].dataset for p in products if p in coastwatch.PRODUCTS],
        "attribution": ds.attrs.get("attribution", ""),
        "water": WATER,
        **kept,
        "superseded": list((prev or {}).get("superseded") or []),
    }
    _put_latest(ts, base, sorted(set(held) | {day}), (prev or {}).get("extents") or {}, value)


def _revise(ts: tiles.TileStore, revs: dict[str, int], failed: list[str]) -> None:
    """Read again each held day whose CMR revision is newer than its file's (at most REVISE_PER_RUN, the furthest
    behind first), and delete the files the last revisions superseded. One index write when anything changed."""
    prev = _previous(ts)
    if not prev:
        return
    held = {d.replace("-", "") for d in prev.get("days") or []}
    files = dict(prev.get("files") or {})
    have = dict(prev.get("revisions") or {})
    known = dict(prev.get("extents") or {})
    gone = list(prev.get("superseded") or [])
    for f in gone:  # replaced on an earlier run, so past the index's 5 minutes
        try:
            ts.delete(f"shelf/v1/{f}")
        except Exception as exc:  # tried again on the next run that writes the index
            log.warning("shelf sst: superseded %s not deleted: %s", f, exc)
    superseded: list[str] = []
    revised = 0
    behind = sorted(
        ((d, r) for d, r in revs.items() if d in held and r > have.get(_dashed(d), 0)),
        key=lambda dr: have.get(_dashed(dr[0]), 0) - dr[1],
    )
    for day, revision in behind[:REVISE_PER_RUN]:
        k = _dashed(day)
        try:
            got, _, value, age, grid, _ = _fetch(ts, pd.Timestamp(day, tz="UTC") + pd.Timedelta(hours=9))
            if got != day:
                raise ValueError(f"MUR {day} read as {got}")
            if grid != prev["grid"]:
                raise ValueError(f"MUR's grid on {day} differs from the index's")
            old = files.get(k) or _day_file(day)
            value, file = _put_day(ts, day, value, age, grid, revision)
        except Exception as exc:
            outages.record(failed, f"shelf sst revision {k}", exc, log)
            continue
        if old != file:
            superseded.append(old)
        files[k], have[k], known[k] = file, revision, _extent(value)
        revised += 1
    if not revised and not gone:
        return
    base = {k: v for k, v in prev.items() if k not in ("days", "extents")}
    if prev.get("day") in files:
        base["file"] = files[prev["day"]]
    base.update(files=files, revisions=have, superseded=superseded)
    _put_latest(ts, base, sorted(held), known)
    log.info("shelf sst: %d days revised, %d superseded files deleted", revised, len(gone))


def backfill(store: Store, first: str, last: str, ts: tiles.TileStore | None = None) -> list[str]:
    """Past MUR days into the store, for the time bar: each UTC day FIRST to LAST (YYYY-MM-DD, inclusive) read as at
    09:00 UTC, the time of its analysis (ERDDAP takes the time step nearest a requested time, so a later hour can bring
    the next day's), a day already held skipped. Days older than the newest held day's KEEP_DAYS window, or not before it, are
    left out; the newest day and the index's own fields stay as the regular run wrote them. Returns faults."""
    failed: list[str] = []
    ts = ts or tiles.store_for(store.root)
    if ts is None:
        log.info("shelf sst backfill: no tile store configured (LHZN_BLUE_TILES); skipped")
        return failed
    prev = _previous(ts)
    if not prev:
        log.info("shelf sst backfill: no index yet; run shelf-mur first")
        return ["shelf sst backfill: no sst-latest.json"]
    newest = pd.Timestamp(prev["day"], tz="UTC")
    lo = max(pd.Timestamp(first, tz="UTC"), newest - pd.Timedelta(days=KEEP_DAYS - 1))
    hi = min(pd.Timestamp(last, tz="UTC"), newest - pd.Timedelta(days=1))
    held = set(ts.runs(f"{BASE}/days"))
    known = dict(prev.get("extents") or {})
    added = 0
    for d in pd.date_range(lo, hi, freq="D"):
        if f"{d:%Y%m%d}" in held:
            continue
        try:
            day, _, value, age, grid, _ = _fetch(ts, d + pd.Timedelta(hours=9))
            if day in held:
                log.info("shelf sst backfill: %s gives MUR %s, already held", f"{d:%Y-%m-%d}", day)
                continue
            if grid != prev["grid"]:
                raise ValueError(f"MUR's grid on {day} differs from the index's")
            value, _ = _put_day(ts, day, value, age, grid)
        except Exception as exc:
            outages.record(failed, f"shelf sst backfill {d:%Y-%m-%d}", exc, log)
            continue
        held.add(day)
        known[_dashed(day)] = _extent(value)
        added += 1
    if added or prev.get("extents") is None:
        _put_latest(ts, {k: v for k, v in prev.items() if k not in ("days", "extents")}, sorted(held), known)
    log.info("shelf sst backfill: %d days added, %d held", added, len(held))
    return failed
