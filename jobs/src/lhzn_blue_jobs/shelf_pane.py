"""The Northeast U.S. Shelf in 3D, for the /northeast-shelf/ocean-models/3d/ page: each model's own grid in a box, with
its own seabed, side by side over a measured seabed. Two boxes of the New England shelf break: at Veatch Canyon
(``VEATCH``, the page's default) and at the OOI Pioneer Array's moorings (``PIONEER``).

Per model, under ``shelf/v1/3d/<box>/<model>/`` in the tile store (tiles.py; never Workers KV), in the format of the
3D pane (apps/web/public/long-island-sound/currents-3d/pane/README.md):

- ``window.bin``: the run's 2-hourly forecast, as the 2D page's (lis_pane.encode: per step u and v int8 per layer and
  element, zeta int16 mm per node).
- ``nodes.f32``: per node east and north meters from the box's origin and the model's depth (m, positive down).
- ``tri.u16``: per element three node indices.
- ``siglev.f32``: per drawn level and node, the level's sigma (surface first); both models' levels vary with depth.
- ``siglay.f32``: per drawn layer and node, the sigma of the layer's center, where its velocities are.
- ``w.bin``: the vertical velocity (upward, in z) for each step of ``window.bin``, per drawn layer and element, as int16
  in steps of ``W_STEP_UM`` micrometers per second (``encode_w``), for the pane's streamlines. NECOFS: FVCOM's
  ``ww``; DOPPIO: ROMS's ``w`` averaged from its interfaces to the layer centers (forcingkit's read_volume).
- ``mesh.json``: counts, times, files, the frame and the layers drawn.

An archived week (``publish_week``, the one-off ``shelf-week`` command) writes the same files under
``shelf/v1/3d/<box>/weeks/<first day>/<model>/``, from the models' archives (NECOFS: SMAST's hindcast files; DOPPIO:
the reanalysis), and ``moorings.json`` beside them: the OOI Pioneer moorings' measured profiles, hourly, each on its
own bins (``moorings_doc``). w.bin is the largest file of a NECOFS week (9.3 MB of 15 MB gzipped, Aug 11 to 18, 2022),
so the page loads it only when the reader turns streamlines on.

NECOFS (FVCOM GOM7): the elements whose centers lie in the box, on their own nodes and depths. DOPPIO (ROMS, 7 km):
each water cell centered in the box as two triangles on four corners of its own, all at the cell's one depth, so its
seabed is drawn as the model has it, one flat depth per cell (a step at every cell edge), not a slope between cell
centers. Both models' velocities are one value per element (DOPPIO's on both halves of a cell).

Layers: the surface layer, every ``LAYER_STRIDE``-th layer below it and the bottom layer. Each is drawn as a band from
its own top down to the next drawn layer's top (the bottom one to the bed), in that layer's color; the About text says
so. All 45 NECOFS layers for 49 steps would be about 15 MB gzipped.

Also ``shelf/v1/geom/necofs-h.bin`` for the 2D page's seabed sections: NECOFS's whole published mesh (node lon and lat,
depth, triangles) and its sigma levels as a function of depth (``sigma_by_depth``; GOM7's levels depend on the
node's depth only: uniform to about 225 m, then thin surface and bottom layers of fixed thickness), written when the
mesh changes. See ``geometry_blob``.
"""

from __future__ import annotations

import gzip
import hashlib
import json
import logging
import math
import struct
import time
from dataclasses import dataclass
from datetime import datetime, timezone

import numpy as np
import pandas as pd

from . import lis_pane, model_server, outages, shelf, tiles
from .build import SCHEMA, iso

log = logging.getLogger(__name__)

EARTH_M = lis_pane.EARTH_M
LAYER_STRIDE = 4
PANE_BUDGET_S = 16 * 60  # the boxes' reads, after the run's surface and depths (shelf.RUN_BUDGET_S caps the whole job)
GEOM_REL = f"{shelf.BASE}/geom/necofs-h.bin"
GEOM_MAGIC = b"LHZG"
W_STEP_UM = 10  # w steps of 0.01 mm/s, to +-327 mm/s (NECOFS's largest in the box on 2026-12-01: 306 mm/s)
W_MAGIC = b"LHZW"
SIGMA_BINS = 96  # depths of the sigma-by-depth table, log spaced (max depth error 0.34 m in the Pioneer box)


@dataclass(frozen=True)
class Box:
    key: str
    name: str
    bbox: tuple[float, float, float, float]  # west, south, east, north
    origin: tuple[float, float]  # lon, lat: the frame's (0, 0)

    @property
    def prefix(self) -> str:
        return f"{shelf.BASE}/3d/{self.key}/"


VEATCH = Box("veatch", "New England shelf break (Veatch Canyon)", (-69.89, 39.66, -69.26, 40.14), (-69.575, 39.9))
PIONEER = Box("pioneer", "New England shelf break (Pioneer Array)", (-71.4, 39.7, -70.2, 40.6), (-70.8, 40.15))
BOXES = (VEATCH, PIONEER)  # in order of the read budget: the default box first
# Archive-only boxes: archived periods (shelf-week) only, never the daily forecast read. Same files and frame.
SLOPE = Box("slope", "New England slope south of the shelf break", (-70.95, 38.2, -69.6, 40.0), (-70.275, 39.1))
ARCHIVE_BOXES = (SLOPE,)


def box_for(key: str) -> Box | None:
    """A box by key, daily or archive-only."""
    return next((b for b in BOXES + ARCHIVE_BOXES if b.key == key), None)


def east_north(lon, lat, origin: tuple[float, float]) -> tuple[np.ndarray, np.ndarray]:
    """Equirectangular east and north meters from `origin` (as lis_pane, about another point)."""
    lon0, lat0 = origin
    return (np.radians(np.asarray(lon, dtype=np.float64) - lon0) * EARTH_M * math.cos(math.radians(lat0)),
            np.radians(np.asarray(lat, dtype=np.float64) - lat0) * EARTH_M)


def drawn_layers(n_layers: int, stride: int = LAYER_STRIDE) -> list[int]:
    """The surface layer, every `stride`-th below it, and the bottom layer (model indices, surface first)."""
    return sorted(set(range(0, n_layers, stride)) | {n_layers - 1})


def band_levels(siglev: np.ndarray, layers: list[int]) -> np.ndarray:
    """The drawn bands' interfaces per node: each drawn layer's top, then the bed. siglev: (levels, nodes)."""
    return np.vstack([siglev[layers], siglev[-1:]])


# ---- NECOFS in the box ----

def necofs_box(box: Box, start: pd.Timestamp, hours: int, deadline: float, reader=None, src: str = "forecast") -> dict:
    """NECOFS's elements centered in the box at the drawn layers, 2-hourly over the window. src: window.bin's label
    for every step ("forecast", or "hindcast" for an archived week)."""
    from forcingkit.fetchers import necofs as fk

    read = reader or model_server.guarded("necofs", fk.read_volume)
    pieces = shelf._necofs_pieces(start, hours)
    if src == "hindcast":
        # An archived period: forcingkit names the rolling forecast's file for an hour SMAST's archive does not hold
        # (2026-07-03 00 UTC). Those hours at the start are skipped, so the model begins at its first archived hour,
        # on the period's 2-hour grid; the page shows "no record yet" before it.
        while pieces and pieces[0][2] == fk.NECOFS_GOM7_URL:
            pieces = pieces[1:]
        if not pieces:
            raise ValueError("no archived NECOFS hours in the period")
        if pieces[0][0] != start:
            log.warning("shelf pane %s necofs: archive starts at %s, not %s", box.key, pieces[0][0], start)
    # The first hour's file: the rolling forecast's (None) within its reach, else SMAST's archive file for the hour.
    first = read(list(box.bbox), pieces[0][0], 1, pieces[0][2], variables=["zeta"], layers=[0])
    n_layers = int(first["siglev"].shape[0]) - 1  # siglev keeps every interface whatever the layers read
    layers = drawn_layers(n_layers)
    steps: dict = {}
    geo = first
    for t0, n, url in pieces:
        if time.monotonic() > deadline:
            log.warning("shelf pane %s necofs: budget spent at %s", box.key, t0)
            break
        try:
            ds = shelf._read_tries(lambda: read(list(box.bbox), t0, n, url, variables=["u", "v", "ww", "zeta"], layers=layers), f"pane necofs {t0}", deadline)
        except RuntimeError as exc:  # hours past the forecast's end
            if steps and "none of" in str(exc):
                break
            raise
        _take(steps, ds, start, lambda a: a, src=src)
        geo = ds
    if not steps:
        raise ValueError("no NECOFS hours in the box")
    e, n = east_north(geo["node_lon"].values, geo["node_lat"].values, box.origin)
    h = geo["h"].values.astype(np.float64)
    return {
        "nodes": np.stack([e, n, h], axis=1).astype("<f4"),
        "tri": geo["triangles"].values.astype("<u2"),
        "siglev": band_levels(np.asarray(geo["siglev"].values, dtype=np.float64), layers).astype("<f4"),
        "siglay": np.asarray(geo["siglay"].values, dtype="<f4") if "siglay" in geo else None,  # (drawn layers, nodes)
        "layers": layers, "model_layers": n_layers, "steps": steps, "url": geo.attrs.get("url"),
    }


def _take(steps: dict, ds, start: pd.Timestamp, per_node, per_elem=None, src: str = "forecast") -> None:
    """The read's 2-hourly steps (on the run's step grid) into `steps`: {time: {u, v, zeta}, and w when read}."""
    times = pd.DatetimeIndex(ds["time"].values)
    for i, t in enumerate(times):
        t = lis_pane._naive(t)
        if int((t - start) / pd.Timedelta(hours=1)) % shelf.STEP_HOURS:
            continue
        u, v = ds["u"].values[i], ds["v"].values[i]  # (layers, elements or cells)
        steps[t] = {
            "u": lis_pane.quantise_uv(per_elem(u) if per_elem else u),
            "v": lis_pane.quantise_uv(per_elem(v) if per_elem else v),
            "zeta": lis_pane.quantise_zeta(per_node(ds["zeta"].values[i])),
            "from": src,
        }
        if "ww" in ds:
            w = ds["ww"].values[i]
            steps[t]["w"] = quantise_w(per_elem(w) if per_elem else w)


def quantise_w(a: np.ndarray) -> np.ndarray:
    """m/s to int16 steps of W_STEP_UM micrometers per second (NaN, a dry or missing value, to 0)."""
    um = np.where(np.isfinite(a), np.asarray(a, dtype=np.float64) * 1e6, 0.0)
    return np.clip(np.round(um / W_STEP_UM), -32767, 32767).astype("<i2")


def encode_w(header: dict, steps: dict) -> bytes:
    """w.bin: "LHZW", the header's length (uint32), a JSON header, then per step (window.bin's order) w int16
    (layer, element)."""
    ts = sorted(steps)
    head = dict(header, times=[lis_pane._epoch(t) for t in ts], w_step_um_s=W_STEP_UM,
                order="per step: w int16 (layer, element), upward in z")
    body = b"".join(steps[t]["w"].astype("<i2").tobytes() for t in ts)
    blob = json.dumps(head, separators=(",", ":")).encode()
    return gzip.compress(W_MAGIC + struct.pack("<I", len(blob)) + blob + body, compresslevel=9, mtime=0)


def decode_w(blob: bytes) -> tuple[dict, np.ndarray]:
    """w.bin to its header and w in m/s, (steps, layers, elements)."""
    raw = gzip.decompress(blob)
    if raw[:4] != W_MAGIC:
        raise ValueError("not a w file")
    n = struct.unpack("<I", raw[4:8])[0]
    head = json.loads(raw[8:8 + n])
    w = np.frombuffer(raw[8 + n:], dtype="<i2").reshape(len(head["times"]), head["layers"], head["elements"])
    return head, w.astype(np.float64) * head["w_step_um_s"] * 1e-6


# ---- DOPPIO in the box ----

def doppio_cells(lon: np.ndarray, lat: np.ndarray, cells: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Each chosen cell's four corners as nodes of its own (4 per cell, in row-major cell order) and two triangles per
    cell (2 per cell, the same order). The corners are shelf.quads's, so they meet the 2D page's cells exactly; the
    triangles turn the same way as NECOFS's (clockwise in east and north)."""
    corners, quad = shelf.quads(lon, lat, cells)
    nodes = corners[quad].reshape(-1, 2)  # (cells*4, lon/lat)
    k = np.arange(quad.shape[0], dtype=np.int64)[:, None] * 4
    tri = np.concatenate([k + [0, 1, 2], k + [0, 2, 3]], axis=1).reshape(-1, 3)
    x, y = nodes[:, 0] * math.cos(math.radians(float(np.mean(nodes[:, 1])))), nodes[:, 1]
    a = (x[tri[:, 1]] - x[tri[:, 0]]) * (y[tri[:, 2]] - y[tri[:, 0]]) - (x[tri[:, 2]] - x[tri[:, 0]]) * (y[tri[:, 1]] - y[tri[:, 0]])
    flip = a > 0
    tri[flip] = tri[flip][:, [0, 2, 1]]
    return nodes, tri


def doppio_box(box: Box, start: pd.Timestamp, hours: int, deadline: float, reader=None, src: str = "forecast") -> dict:
    """DOPPIO's water cells centered in the box at the drawn layers, 2-hourly over the window (src as necofs_box)."""
    from forcingkit.fetchers import doppio as fk

    read = reader or model_server.guarded("doppio", fk.read_volume)
    first = read(list(box.bbox), start, 1, variables=["zeta"], layers=[0])
    n_layers = int(first["siglev"].shape[0]) - 1
    layers = drawn_layers(n_layers)
    wet = first["mask"].values.astype(bool) & first["in_bbox"].values.astype(bool)
    if not wet.any():
        raise ValueError("no DOPPIO water cells in the box")
    lon, lat = first["lon"].values.astype(np.float64), first["lat"].values.astype(np.float64)
    nodes_ll, tri = doppio_cells(lon, lat, wet)
    per_node = lambda a: np.repeat(np.asarray(a)[wet], 4)  # noqa: E731 (a cell's value on its four corners)
    per_elem = lambda a: np.repeat(np.asarray(a)[:, wet], 2, axis=1)  # noqa: E731 (layers, cells) to both halves
    steps: dict = {}
    last = None
    for t0, n in shelf._pieces(start, hours):
        if time.monotonic() > deadline:
            log.warning("shelf pane %s doppio: budget spent at %s", box.key, t0)
            break
        try:
            ds = shelf._read_tries(lambda: read(list(box.bbox), t0, n, variables=["u", "v", "ww", "zeta"], layers=layers), f"pane doppio {t0}", deadline)
        except RuntimeError as exc:  # a piece past the forecast's end
            if steps and "none of" in str(exc):
                break
            raise
        _take(steps, ds, start, per_node, per_elem, src=src)
        last = ds
    if not steps:
        raise ValueError("no DOPPIO hours in the box")
    siglay = None
    if last is not None and "siglay" in last:
        siglay = np.repeat(np.asarray(last["siglay"].values, dtype=np.float64)[:, wet], 4, axis=1).astype("<f4")
    e, n = east_north(nodes_ll[:, 0], nodes_ll[:, 1], box.origin)
    h = np.repeat(first["h"].values.astype(np.float64)[wet], 4)
    sig = np.asarray(first["siglev"].values, dtype=np.float64)[:, wet]  # (levels, cells)
    return {
        "nodes": np.stack([e, n, h], axis=1).astype("<f4"),
        "tri": tri.astype("<u2"),
        "siglev": np.repeat(band_levels(sig, layers), 4, axis=1).astype("<f4"),
        "siglay": siglay,
        "layers": layers, "model_layers": n_layers, "steps": steps, "url": first.attrs.get("url"), "cells": int(wet.sum()),
    }


# ---- publishing ----

SOURCES = {"necofs": shelf.NECOFS_SOURCE, "doppio": shelf.DOPPIO_SOURCE}


def model_files(box: Box, key: str, got: dict, end: datetime, note: str = "the latest forecast") -> dict[str, bytes]:
    """The pane's files for one model in a box. note: where the steps come from, for mesh.json's source."""
    nodes, tri, steps = got["nodes"], got["tri"], got["steps"]
    if nodes.shape[0] > 65535:
        raise ValueError(f"{nodes.shape[0]} nodes: tri.u16 holds 65,535")
    L = len(got["layers"])
    header = {"schema": SCHEMA, "source": SOURCES[key], "elements": int(tri.shape[0]), "nodes": int(nodes.shape[0]), "layers": L}
    window = lis_pane.encode(header, steps)
    ts = sorted(steps)
    mesh = {
        "schema": SCHEMA,
        "place": {"key": box.key, "name": box.name, "model": key},
        "source": f"{SOURCES[key]}: {note}, 2-hourly",
        "generated_at": iso(end),
        "elements": int(tri.shape[0]), "nodes": int(nodes.shape[0]), "layers": L,
        "sigma_uniform": False,
        "siglev": [],  # per node: siglev.f32
        "layer_index": [int(k) for k in got["layers"]],
        "model_layers": int(got["model_layers"]),
        "buoy_element": -1,  # no meter in this box
        "times": [lis_pane._epoch(t) for t in ts],
        "files": {"nodes": "nodes.f32", "tri": "tri.u16", "window": "window.bin", "siglev": "siglev.f32"},
        "stats": {"h_m": [round(float(nodes[:, 2].min()), 1), round(float(nodes[:, 2].max()), 1)], **lis_pane.stats(steps)},
        "frame": f"east and north meters from {box.origin[1]:.4f} N, {abs(box.origin[0]):.4f} W (equirectangular); z up, meters",
        "bbox": list(box.bbox),
        "origin": {"name": box.name, "lon": box.origin[0], "lat": box.origin[1]},
    }
    if "cells" in got:
        mesh["cells"] = got["cells"]
    out = {"nodes.f32": nodes.tobytes(), "tri.u16": tri.tobytes(), "siglev.f32": got["siglev"].tobytes(), "window.bin": window}
    # Streamlines need w at every step and the layer centers; without either the pane draws none.
    siglay = got.get("siglay")
    if siglay is not None and siglay.shape == (L, nodes.shape[0]) and all("w" in s for s in steps.values()):
        out["w.bin"] = encode_w(header, steps)
        out["siglay.f32"] = np.asarray(siglay, dtype="<f4").tobytes()
        mesh["files"].update({"w": "w.bin", "siglay": "siglay.f32"})
        w = np.abs(np.concatenate([s["w"].ravel() for s in steps.values()]).astype(np.float64)) * W_STEP_UM / 1000
        mesh["stats"]["w_mm_s_p99"] = round(float(np.percentile(w, 99)), 3)
        mesh["stats"]["w_mm_s_max"] = round(float(w.max()), 2)
    out["mesh.json"] = json.dumps(mesh, separators=(",", ":")).encode()
    return out


def publish_box(ts: tiles.TileStore, box: Box, end: datetime, deadline: float, readers: dict | None = None, only: str | None = None, at: datetime | None = None) -> dict:
    """Both models in one box, or the one named by `only`, for the window about `at` (default `end`); a model that fails keeps its previous files. Returns a summary per model;
    an ``error`` with ``outage`` means its server had no data for us, not a fault (time running out is a fault)."""
    readers = readers or {}
    start, hours = shelf.window(at or end)
    out = {}
    for key, fn in (("necofs", necofs_box), ("doppio", doppio_box)):
        if only not in (None, key):
            continue
        try:
            if time.monotonic() > deadline:
                raise TimeoutError("shelf pane time budget spent")
            got = fn(box, start, hours, deadline, readers.get(key))
            files = model_files(box, key, got, end)
            for name, blob in files.items():
                ts.put(f"{box.prefix}{key}/{name}", blob, 3600, "application/json" if name.endswith(".json") else "application/octet-stream")
            out[key] = {"elements": int(got["tri"].shape[0]), "nodes": int(got["nodes"].shape[0]), "steps": len(got["steps"]),
                        "window_bytes": len(files["window.bin"])}
            log.info("shelf pane %s %s: %s", box.key, key, out[key])
        except Exception as exc:
            log.warning("shelf pane %s %s: not updated (%s)", box.key, key, exc)
            out[key] = {"error": f"{exc.__class__.__name__}: {str(exc)[:200]}"}
            if outages.is_outage(exc) and time.monotonic() <= deadline:
                out[key]["outage"] = True
    return out


def faults(summary: dict) -> list[str]:
    """What in publish's summary fails the job: every error but an outage."""
    return [f"shelf pane {box} {key}: {s['error']}" for box, models in summary.items() for key, s in models.items() if "error" in s and not s.get("outage")]


def behind(ts: tiles.TileStore, box: Box, key: str, now: pd.Timestamp, hours: float) -> bool:
    """Whether a model's files in a box are missing or were written more than `hours` ago."""
    raw = ts.get(f"{box.prefix}{key}/mesh.json")
    return raw is None or now - pd.Timestamp(json.loads(raw)["generated_at"]) > pd.Timedelta(hours=hours)


def publish(ts: tiles.TileStore, end: datetime, readers: dict | None = None, run_deadline: float = math.inf) -> dict:
    deadline = min(time.monotonic() + PANE_BUDGET_S, run_deadline)
    return {box.key: publish_box(ts, box, end, deadline, readers) for box in BOXES}


# ---- an archived week in a box, with the moorings ----

WEEK_MAX_DAYS = 10  # an archived period, at most (the name is the first one's: a week)
WEEK_BUDGET_S = 45 * 60  # both models' reads (NECOFS's hindcast week in the Pioneer box: about 10 minutes)
WEEK_S = 86400  # an archived week's files do not change once written
MOOR_STEP = 0.02  # m/s per int8 step of a mooring's u and v (window.bin's step)
MOOR_NONE = -128
ARCHIVE_NOTES = {"necofs": "SMAST's archive", "doppio": "the archive"}  # when the read names no file


def archive_note(key: str, url: str | None) -> str:
    """Where an archived period's records come from, for mesh.json's source: the product of the file read (DOPPIO's
    reanalysis ends 2024-12-31; later periods read the real-time system's best time series)."""
    if not url:
        return ARCHIVE_NOTES[key]
    if key == "necofs":
        from forcingkit.fetchers.necofs import necofs_product

        return f"SMAST's {necofs_product(url)}"
    from forcingkit.fetchers.doppio import doppio_product

    return f"the {doppio_product(url)}"


def week_prefix(box: Box, first: pd.Timestamp) -> str:
    return f"{box.prefix}weeks/{pd.Timestamp(first):%Y-%m-%d}/"


def _short(name: str) -> str:
    """'Pioneer central inshore profiler mooring' to 'Central inshore profiler'."""
    s = name.removeprefix("Pioneer ").removesuffix(" mooring")
    return s[:1].upper() + s[1:]


def moorings_doc(box: Box, start: pd.Timestamp, hours: int, server=None) -> dict:
    """moorings.json: the moorings in the box (stations/shelf-obs.json) with data over the hours from `start` (naive
    UTC). Each profiler's rows are screened as for the day archive (shelf_obs.screen) and averaged to the hour on its
    own bins (shelf_obs.hourly_profiles); u and v are int8 in steps of MOOR_STEP, MOOR_NONE where the hour has none,
    per record, per bin (depths), u then v. Positions also in the box's frame (e, n: east and north meters)."""
    from . import shelf_obs

    w, s, e, n = box.bbox
    t0 = pd.Timestamp(start).tz_localize("UTC")
    t1 = t0 + pd.Timedelta(hours=hours)
    server = server or shelf_obs._server()
    out, skipped = [], {}
    for m in shelf_obs.moorings():
        if not (w <= m["lon"] <= e and s <= m["lat"] <= n):
            continue
        id_ = m["id"].split("-")[0].upper()
        if pd.Timestamp(m["last"], tz="UTC") < t0 or pd.Timestamp(m["first"], tz="UTC") >= t1:
            skipped[id_] = "no record in the span"
            continue
        try:
            raw = shelf_obs.fetch(server, m["id"], t0 - pd.Timedelta(minutes=30), t1 + pd.Timedelta(minutes=30))
            kept, counts = shelf_obs.screen(raw)
        except Exception as exc:
            log.warning("shelf week moorings %s: %s", id_, exc)
            skipped[id_] = f"{exc.__class__.__name__}: {str(exc)[:120]}"
            continue
        uv, depths, dz = shelf_obs.hourly_profiles(kept, t0, hours)
        held = np.isfinite(uv).all(axis=2).any(axis=0)  # bins with a value in any hour
        if not held.any():
            skipped[id_] = "no good bins in the span"
            continue
        uv, depths = uv[:, held], depths[held]
        q = np.where(np.isfinite(uv), np.clip(np.round(uv / MOOR_STEP), -127, 127), MOOR_NONE).astype(np.int8)
        x, y = east_north(m["lon"], m["lat"], box.origin)
        out.append({
            "id": id_, "name": m["name"], "label": _short(m["name"]), "lon": m["lon"], "lat": m["lat"],
            "e": round(float(x)), "n": round(float(y)), "bin_m": round(dz, 2), "top_m": counts.get("top_m"),
            "depths": [round(float(d), 2) for d in depths],
            "hours": int(np.isfinite(uv).all(axis=2).any(axis=1).sum()),
            "uv": q.ravel().tolist(),
        })
    return {
        "schema": SCHEMA, "source": shelf_obs.SOURCE, "url": shelf_obs.ERDDAP_URL,
        "t0": lis_pane._epoch(pd.Timestamp(start)), "step": 3600, "records": hours, "uv_step_m_s": MOOR_STEP, "none": MOOR_NONE,
        "order": "uv: per record, per bin (depths, m below the surface), u then v (east, north)",
        "screens": f"bins within the surface reflection's reach (top_m), faster than {shelf_obs.MAX_SPEED} m/s or with an "
                   f"error velocity over {shelf_obs.EVL_MAX} m/s are left out; hourly means, centered (+-30 min)",
        "frame": f"east and north meters from {box.origin[1]:.4f} N, {abs(box.origin[0]):.4f} W (equirectangular)",
        "moorings": out, "skipped": skipped,
    }


def publish_week(ts: tiles.TileStore, box: Box, first: str, days: int = WEEK_MAX_DAYS, readers: dict | None = None,
                 server=None) -> dict:
    """An archived period in a box (the one-off shelf-week command): both models' pane files, 2-hourly from 00 UTC on
    `first` to 00 UTC `days` days later, and the moorings' profiles, under week_prefix. A model or the moorings that
    fail leave the others. Returns a summary per part."""
    if not 1 <= days <= WEEK_MAX_DAYS:
        raise ValueError(f"shelf week: {days} days is not 1 to {WEEK_MAX_DAYS}")
    start = pd.Timestamp(first).normalize()
    hours = days * 24 + 1
    prefix = week_prefix(box, start)
    readers = readers or {}
    deadline = time.monotonic() + WEEK_BUDGET_S
    out: dict = {}
    for key, fn in (("necofs", necofs_box), ("doppio", doppio_box)):
        t = time.monotonic()
        try:
            got = fn(box, start, hours, deadline, readers.get(key), src="hindcast")
            files = model_files(box, key, got, datetime.now(timezone.utc), archive_note(key, got.get("url")))
            for name, blob in files.items():
                ts.put(f"{prefix}{key}/{name}", blob, WEEK_S, "application/json" if name.endswith(".json") else "application/octet-stream")
            out[key] = {"elements": int(got["tri"].shape[0]), "steps": len(got["steps"]), "read_s": round(time.monotonic() - t),
                        "bytes": {name: len(blob) for name, blob in files.items()}}
            log.info("shelf week %s %s: %s", box.key, key, out[key])
        except Exception as exc:
            log.warning("shelf week %s %s: not written (%s)", box.key, key, exc)
            out[key] = {"error": f"{exc.__class__.__name__}: {str(exc)[:200]}"}
    try:
        doc = moorings_doc(box, start, hours, server)
        blob = json.dumps(doc, separators=(",", ":")).encode()
        ts.put(f"{prefix}moorings.json", blob, WEEK_S, "application/json")
        out["moorings"] = {"written": [m["id"] for m in doc["moorings"]], "skipped": doc["skipped"], "bytes": len(blob)}
    except Exception as exc:
        log.warning("shelf week %s moorings: not written (%s)", box.key, exc)
        out["moorings"] = {"error": f"{exc.__class__.__name__}: {str(exc)[:200]}"}
    return out


# ---- NECOFS's whole mesh, for the 2D page's sections ----

def sigma_by_depth(h: np.ndarray, siglev: np.ndarray, bins: int = SIGMA_BINS) -> tuple[np.ndarray, np.ndarray, float]:
    """GOM7's sigma levels as a function of depth: `bins` depths (log spaced over the mesh's) and the levels at each,
    interpolated from the nodes sorted by depth; and the largest depth error (m) at any node's level."""
    h = np.asarray(h, dtype=np.float64)
    o = np.argsort(h)
    depths = np.geomspace(max(float(h.min()), 0.5), float(h.max()), bins)
    table = np.array([np.interp(depths, h[o], siglev[k, o]) for k in range(siglev.shape[0])])  # (levels, bins)
    back = np.array([np.interp(h, depths, table[k]) for k in range(siglev.shape[0])])
    err = float(np.max(np.abs((back - siglev) * h[None, :]))) if h.size else 0.0
    return depths, table, err


DOPPIO_LEVELS_REL = f"{shelf.BASE}/geom/doppio-levels.json"


def levels_file(h: np.ndarray, siglev: np.ndarray, source: str) -> dict:
    """A model's s-levels at rest as a function of depth, for the 2D page's sections (DOPPIO: ROMS's levels depend
    on the cell's depth alone). h: per cell (m); siglev: (levels, cells), surface first."""
    h = np.asarray(h, dtype=np.float64)
    sig = np.asarray(siglev, dtype=np.float64)
    ok = np.isfinite(h) & (h > 0) & np.isfinite(sig).all(axis=0)
    depths, table, err = sigma_by_depth(h[ok], sig[:, ok])
    return {"schema": SCHEMA, "source": source, "levels_n": int(sig.shape[0]),
            "sigma_by_depth": {"depths_m": [round(float(d), 2) for d in depths],
                               "levels": [[round(float(x), 5) for x in row] for row in table.T],  # per depth, surface first
                               "max_error_m": round(err, 2)}}


def geometry_blob(nodes: np.ndarray, tri: np.ndarray, h: np.ndarray, siglev: np.ndarray | None) -> tuple[bytes, str]:
    """gzip of ``LHZG``, a uint32 header length, a JSON header {nodes, elements, h_scale, sigma_by_depth}, then node lon,
    lat float32 pairs, depth uint16 (dm, positive down; 65535 none), triangles uint32. Returns it and its mesh hash."""
    lonlat = np.asarray(nodes, dtype="<f4").reshape(-1, 2)
    tri32 = np.asarray(tri, dtype="<u4").reshape(-1, 3)
    hq = np.where(np.isfinite(h), np.clip(np.round(np.asarray(h, dtype=np.float64) * 10), 0, 65534), 65535).astype("<u2")
    digest = hashlib.sha256(lonlat.tobytes() + tri32.tobytes() + hq.tobytes()).hexdigest()[:16]
    head = {"schema": SCHEMA, "source": shelf.NECOFS_SOURCE, "nodes": int(lonlat.shape[0]), "elements": int(tri32.shape[0]),
            "h_scale": 0.1, "hash": digest,
            "order": "node lon, lat float32 pairs; depth uint16 dm (65535 none); triangles uint32 (three nodes each)"}
    if siglev is not None and siglev.size:
        depths, table, err = sigma_by_depth(h, np.asarray(siglev, dtype=np.float64))
        head["sigma_by_depth"] = {"depths_m": [round(float(d), 2) for d in depths],
                                  "levels": [[round(float(x), 5) for x in row] for row in table.T],  # per depth, surface first
                                  "max_error_m": round(err, 2)}
    blob = json.dumps(head, separators=(",", ":")).encode()
    raw = GEOM_MAGIC + struct.pack("<I", len(blob)) + blob + lonlat.tobytes() + hq.tobytes() + tri32.tobytes()
    return gzip.compress(raw, compresslevel=9, mtime=0), digest


def read_geometry(blob: bytes) -> dict:
    raw = gzip.decompress(blob)
    if raw[:4] != GEOM_MAGIC:
        raise ValueError("not a geometry file")
    (n,) = struct.unpack("<I", raw[4:8])
    head = json.loads(raw[8:8 + n])
    N, E = head["nodes"], head["elements"]
    off = 8 + n
    lonlat = np.frombuffer(raw, "<f4", 2 * N, off).reshape(N, 2)
    off += 8 * N
    h = np.frombuffer(raw, "<u2", N, off)
    off += 2 * N
    tri = np.frombuffer(raw, "<u4", 3 * E, off).reshape(E, 3)
    return {"head": head, "lonlat": lonlat, "h_dm": h, "tri": tri}


def publish_geometry(ts: tiles.TileStore, nodes, tri, h, siglev) -> bool:
    """NECOFS's published mesh with its depths, when it differs from the stored one. Returns whether it was written."""
    blob, digest = geometry_blob(nodes, tri, h, siglev)
    prev = ts.get(GEOM_REL)
    if prev is not None:
        try:
            if read_geometry(prev)["head"].get("hash") == digest:
                return False
        except Exception:
            pass
    ts.put(GEOM_REL, blob, 86400)
    return True
