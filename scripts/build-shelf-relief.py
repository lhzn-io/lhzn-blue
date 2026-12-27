#!/usr/bin/env python3
"""Build the Northeast U.S. Shelf's seabed files from NOAA NCEI's public DEM mosaics, for the ocean-models page's
sections and its 3D boxes. Run with the jobs environment (it reads the boxes from lhzn_blue_jobs.shelf_pane):

    jobs/.venv/bin/python scripts/build-shelf-relief.py --out out/tiles          # local files, for the dev server
    jobs/.venv/bin/python scripts/build-shelf-relief.py --out r2://<bucket>/      # the tile store (TILES_R2_* env)

Sources, through NCEI's image services (gis.ngdc.noaa.gov, DEM_mosaics), each read once per file:

- the DEM Global Mosaic: ETOPO 2022 (15 arc-second) offshore, NCEI's finer coastal DEMs where they exist;
- the Coastal Relief Model mosaic (CRM, US coastal waters), used inside a box wherever it has values, the global
  mosaic elsewhere.

Files, under shelf/v1/ in the tile store:

- ``relief/shelf-1km.bin`` + ``.json``: the whole page's area on a regular lon, lat grid about 1 km apart.
- ``relief/<box>-90m.bin`` + ``.json``: a 3D box on a 3 arc-second grid (about 90 m).
- ``3d/<box>/dem.bin`` + ``dem.json``: the same box for the 3D pane, on a regular grid in the box's east and north
  frame (shelf_pane.east_north), about DEM_PANE_M apart.

Every .bin is gzip of int16 little-endian, row 0 at the south, elevation = value x ``scale`` meters (positive up,
relative to the source's vertical datum, about mean sea level offshore); -32768 is no data. The .json gives the grid
(bounds or frame, nx, ny), the scale, the sources and "not for navigation". The metadata is written here and names
only the public sources.
"""

from __future__ import annotations

import argparse
import gzip
import io
import json
import math
import sys
import time
from datetime import datetime, timezone

import numpy as np
import requests
from PIL import Image

from lhzn_blue_jobs import shelf_pane, tiles

SERVICE = "https://gis.ngdc.noaa.gov/arcgis/rest/services/DEM_mosaics/{name}/ImageServer/exportImage"
GLOBAL, CRM = "DEM_global_mosaic", "CRM_mosaic"
SHELF_BOUNDS = (-76.5, 35.0, -64.5, 45.3)  # the page's OPEN_BOUNDS (shelf-page.ts)
SHELF_KM = 1.0
BOX_ARCSEC = 3.0
DEM_PANE_M = 150.0
NODATA = -32768
SOURCES = {
    GLOBAL: "NOAA NCEI DEM Global Mosaic (ETOPO 2022 15 arc-second, with NCEI coastal DEMs where they exist)",
    CRM: "NOAA NCEI Coastal Relief Model mosaic (3 arc-second and finer, US coastal waters)",
}
NOTE = "Not for navigation. Elevations in meters, positive up."
HEADERS = {"User-Agent": "lhzn-blue relief builder (https://longhorizon.blue)"}


def export(name: str, bounds, nx: int, ny: int) -> np.ndarray:
    """A float32 (ny, nx) grid, row 0 at the south, NaN where the mosaic has no value; cell centers on the grid."""
    w, s, e, n = bounds
    # exportImage's bbox is the image's outer edge: widen by half a cell so the pixels' centers fall on the grid.
    dx, dy = (e - w) / (nx - 1), (n - s) / (ny - 1)
    params = {
        "bbox": f"{w - dx / 2},{s - dy / 2},{e + dx / 2},{n + dy / 2}", "bboxSR": 4326, "imageSR": 4326,
        "size": f"{nx},{ny}", "format": "tiff", "pixelType": "F32", "noData": -99999,
        "interpolation": "RSP_BilinearInterpolation", "f": "image",
        # Without this the service widens the box to the image's own proportions wherever a pixel is not square in
        # degrees, as on the 1 km grid.
        "adjustAspectRatio": "false",
    }
    check_extent(name, params)
    for attempt in range(4):
        r = requests.get(SERVICE.format(name=name), params=params, headers=HEADERS, timeout=300)
        if r.ok and r.headers.get("content-type", "").startswith("image/tiff"):
            break
        time.sleep(5 * (attempt + 1))
    else:
        raise RuntimeError(f"{name}: HTTP {r.status_code}: {r.text[:200]}")
    a = np.array(Image.open(io.BytesIO(r.content)), dtype=np.float32)
    if a.shape != (ny, nx):
        raise RuntimeError(f"{name}: got {a.shape}, asked {(ny, nx)}")
    a[(a <= -11000) | (a >= 9000) | ~np.isfinite(a)] = np.nan
    return a[::-1].copy()


def check_extent(name: str, params: dict) -> None:
    """Stop unless the service's image covers the box asked for, to half a cell."""
    r = requests.get(SERVICE.format(name=name), params={**params, "f": "json"}, headers=HEADERS, timeout=120)
    r.raise_for_status()
    got = [r.json()["extent"][k] for k in ("xmin", "ymin", "xmax", "ymax")]
    want = [float(v) for v in params["bbox"].split(",")]
    nx, ny = (int(v) for v in params["size"].split(","))
    half = ((want[2] - want[0]) / nx / 2, (want[3] - want[1]) / ny / 2) * 2
    if any(abs(g - w) > h for g, w, h in zip(got, want, half)):
        raise RuntimeError(f"{name}: the image covers {got}, asked {want}")


def quantise(z: np.ndarray) -> tuple[np.ndarray, float]:
    """int16 at the finest of 0.1, 0.2, 0.5 or 1 m that holds the grid's range."""
    top = float(np.nanmax(np.abs(z))) if np.isfinite(z).any() else 0.0
    scale = next(s for s in (0.1, 0.2, 0.5, 1.0) if top / s < 32767)
    q = np.where(np.isfinite(z), np.round(z / scale), NODATA).astype("<i2")
    return q, scale


def lonlat_grid(bounds, nx: int, ny: int):
    w, s, e, n = bounds
    return np.linspace(w, e, nx), np.linspace(s, n, ny)


def put_grid(ts: tiles.TileStore, rel: str, z: np.ndarray, meta: dict) -> dict:
    q, scale = quantise(z)
    meta = {**meta, "nx": int(z.shape[1]), "ny": int(z.shape[0]), "scale": scale, "nodata": NODATA,
            "order": "int16 little-endian, row 0 south, west to east; elevation = value x scale (m, positive up)",
            "note": NOTE, "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}
    blob = gzip.compress(q.tobytes(), compresslevel=9, mtime=0)
    ts.put(f"shelf/v1/{rel}.bin", blob, 86400)
    ts.put(f"shelf/v1/{rel}.json", json.dumps(meta, separators=(",", ":")).encode(), 86400, "application/json")
    print(f"{rel}: {z.shape[1]} x {z.shape[0]}, scale {scale} m, {len(blob) / 1e6:.2f} MB gzipped, "
          f"{np.isfinite(z).mean() * 100:.1f}% with data, {float(np.nanmin(z)):.0f} to {float(np.nanmax(z)):.0f} m")
    return meta


def shelf_grid(ts: tiles.TileStore) -> None:
    w, s, e, n = SHELF_BOUNDS
    mid = math.radians((s + n) / 2)
    nx = int(round((e - w) * 111.32 * math.cos(mid) / SHELF_KM)) + 1
    ny = int(round((n - s) * 111.32 / SHELF_KM)) + 1
    z = export(GLOBAL, SHELF_BOUNDS, nx, ny)
    put_grid(ts, "relief/shelf-1km", z, {"bounds": list(SHELF_BOUNDS), "grid": "lon, lat", "sources": [SOURCES[GLOBAL]]})


def box_grids(ts: tiles.TileStore, box: shelf_pane.Box) -> None:
    from scipy.interpolate import RegularGridInterpolator

    w, s, e, n = box.bbox
    step = BOX_ARCSEC / 3600
    nx, ny = int(round((e - w) / step)) + 1, int(round((n - s) / step)) + 1
    crm = export(CRM, box.bbox, nx, ny)
    glob = export(GLOBAL, box.bbox, nx, ny)
    z = np.where(np.isfinite(crm), crm, glob)
    used = [SOURCES[CRM]] if np.isfinite(crm).any() else []
    if (~np.isfinite(crm) & np.isfinite(glob)).any():
        used.append(SOURCES[GLOBAL])
    print(f"{box.key}: CRM covers {np.isfinite(crm).mean() * 100:.1f}% of the box")
    put_grid(ts, f"relief/{box.key}-90m", z, {"bounds": list(box.bbox), "grid": "lon, lat", "sources": used})

    # The pane's grid: regular in the box's east and north meters, sampled from the 90 m grid.
    lon, lat = lonlat_grid(box.bbox, nx, ny)
    ex, ny_m = shelf_pane.east_north(np.array([w, e]), np.array([s, n]), box.origin)
    # The box's corners in the frame (equirectangular: the frame's axes follow lon and lat).
    x0, x1, y0, y1 = float(ex[0]), float(ex[1]), float(ny_m[0]), float(ny_m[1])
    px, py = int(round((x1 - x0) / DEM_PANE_M)) + 1, int(round((y1 - y0) / DEM_PANE_M)) + 1
    xs, ys = np.linspace(x0, x1, px), np.linspace(y0, y1, py)
    lon0, lat0 = box.origin
    lons = lon0 + np.degrees(xs / (shelf_pane.EARTH_M * math.cos(math.radians(lat0))))
    lats = lat0 + np.degrees(ys / shelf_pane.EARTH_M)
    filled = np.where(np.isfinite(z), z, np.nanmean(z))  # the interpolator needs values everywhere; gaps put back below
    f = RegularGridInterpolator((lat, lon), filled, bounds_error=False, fill_value=np.nan)
    g = RegularGridInterpolator((lat, lon), np.isfinite(z).astype(np.float32), bounds_error=False, fill_value=0.0)
    LA, LO = np.meshgrid(lats, lons, indexing="ij")
    pz = f((LA, LO)).astype(np.float32)
    pz[g((LA, LO)) < 0.5] = np.nan
    meta = {"x0": x0, "x1": x1, "y0": y0, "y1": y1, "grid": f"east and north meters from {lat0} N, {abs(lon0)} W",
            "bounds": list(box.bbox), "sources": used}
    q, scale = quantise(pz)
    meta = {**meta, "nx": px, "ny": py, "scale": scale, "nodata": NODATA, "note": NOTE,
            "order": "int16 little-endian, row 0 south, west to east; elevation = value x scale (m, positive up)"}
    # The pane reads dem.bin as it is (no gzip layer; the tile host may compress in transit).
    ts.put(f"{box.prefix}dem.bin", q.tobytes(), 86400)
    ts.put(f"{box.prefix}dem.json", json.dumps(meta, separators=(",", ":")).encode(), 86400, "application/json")
    print(f"{box.prefix}dem.bin: {px} x {py}, scale {scale} m, {q.nbytes / 1e6:.2f} MB")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--out", required=True, help="a local folder (the tile store's root) or r2://<bucket>/<prefix>")
    ap.add_argument("--only", choices=["shelf", "boxes"], help="build one part")
    ap.add_argument("--box", choices=[b.key for b in shelf_pane.BOXES + shelf_pane.ARCHIVE_BOXES], help="with --only boxes: one box")
    args = ap.parse_args()
    ts = tiles.TileStore(args.out)
    if args.only in (None, "shelf"):
        shelf_grid(ts)
    if args.only in (None, "boxes"):
        for box in shelf_pane.BOXES + shelf_pane.ARCHIVE_BOXES:
            if args.box in (None, box.key):
                box_grids(ts, box)


if __name__ == "__main__":
    sys.exit(main())
