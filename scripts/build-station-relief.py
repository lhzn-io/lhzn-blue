#!/usr/bin/env python3
"""Build each station's seabed for its 3D tab (stations/station-3d.json) from NOAA NCEI's public DEM mosaics. Run with
the jobs environment:

    jobs/.venv/bin/python scripts/build-station-relief.py --out out/tiles             # local files, for the dev server
    jobs/.venv/bin/python scripts/build-station-relief.py --out r2://<bucket>/         # the tile store (TILES_R2_* env)
    jobs/.venv/bin/python scripts/build-station-relief.py --out out/tiles --only GANG  # one station

Sources, through NCEI's image services (gis.ngdc.noaa.gov, DEM_mosaics), each read once per station:

- the DEM tiles mosaic: NCEI's tiled coastal DEMs (Continuously Updated DEM, CUDEM, at 1/9 and 1/3 arc-second, about
  3 and 10 m), merged topography and bathymetry relative to NAVD88;
- the Coastal Relief Model mosaic (CRM), wherever the tiles have no value.

Files, under ``stations/v1/3d/<id>/`` in the tile store, as the 3D pane reads them (the Sound's pane README):

- ``dem.bin``: int16 little-endian, row 0 at the south, west to east, on a regular grid in the station's east and north
  frame (station_pane: equirectangular about the station), ``step_m`` apart over the station's box; elevation =
  value x ``scale`` meters, positive up, relative to local mean sea level: the survey's NAVD88 heights raised by the
  station entry's ``navd88_above_msl_m`` (NOAA CO-OPS datums, 1983 to 2001 epoch, at its ``datum_station``).
- ``dem.json``: the frame (x0, x1, y0, y1 meters), nx, ny, scale, the sources and the datum, and "not for navigation".

A cell neither mosaic covers takes its nearest covered neighbor's value (the pane draws a continuous surface); the
count is printed and recorded in dem.json as ``filled``.
"""

from __future__ import annotations

import argparse
import io
import json
import math
import sys
import time
from datetime import datetime, timezone

import numpy as np
import requests
from PIL import Image

from lhzn_blue_jobs import station_pane, tiles

SERVICE = "https://gis.ngdc.noaa.gov/arcgis/rest/services/DEM_mosaics/{name}/ImageServer/exportImage"
TILES_MOSAIC, CRM = "DEM_tiles_mosaic", "CRM_mosaic"
SOURCES = {
    TILES_MOSAIC: "NOAA NCEI DEM tiles mosaic (Continuously Updated DEM, 1/9 and 1/3 arc-second, NAVD88)",
    CRM: "NOAA NCEI Coastal Relief Model mosaic",
}
NOTE = "Not for navigation. Elevations in meters, positive up, relative to local mean sea level."
HEADERS = {"User-Agent": "lhzn-blue relief builder (https://longhorizon.blue)"}


def export(name: str, bounds, nx: int, ny: int) -> np.ndarray:
    """A float32 (ny, nx) grid, row 0 at the south, NaN where the mosaic has no value; cell centers on the grid."""
    w, s, e, n = bounds
    dx, dy = (e - w) / (nx - 1), (n - s) / (ny - 1)
    params = {
        "bbox": f"{w - dx / 2},{s - dy / 2},{e + dx / 2},{n + dy / 2}", "bboxSR": 4326, "imageSR": 4326,
        "size": f"{nx},{ny}", "format": "tiff", "pixelType": "F32", "noData": -99999,
        "interpolation": "RSP_BilinearInterpolation", "f": "image",
        # Without this the service widens the box to the image's own proportions: a box square in meters is not square
        # in degrees, and its terrain came back squeezed north to south by a quarter.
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


def nearest_fill(z: np.ndarray) -> tuple[np.ndarray, int]:
    """NaN cells take the nearest finite cell's value; returns the grid and how many were filled."""
    bad = ~np.isfinite(z)
    if not bad.any():
        return z, 0
    from scipy.ndimage import distance_transform_edt

    idx = distance_transform_edt(bad, return_distances=False, return_indices=True)
    return z[tuple(idx)], int(bad.sum())


def quantise(z: np.ndarray) -> tuple[np.ndarray, float]:
    """int16 at the finest of 0.01, 0.02, 0.05 or 0.1 m that holds the grid's range."""
    top = float(np.max(np.abs(z)))
    scale = next(s for s in (0.01, 0.02, 0.05, 0.1, 0.5, 1.0) if top / s < 32767)
    return np.round(z / scale).astype("<i2"), scale


def station_grid(ts: tiles.TileStore, st: dict) -> None:
    box = station_pane.bbox(st)
    half, step = st["half_m"], st["dem"]["step_m"]
    n = int(round(2 * half / step)) + 1
    # The frame is equirectangular about the station, so a regular lon, lat grid over the box is regular in it too.
    z = export(TILES_MOSAIC, box, n, n)
    used = [SOURCES[TILES_MOSAIC]] if np.isfinite(z).any() else []
    print(f"{st['id']}: tiles mosaic covers {np.isfinite(z).mean() * 100:.1f}% of the box")
    if not np.isfinite(z).all():
        crm = export(CRM, box, n, n)
        took = ~np.isfinite(z) & np.isfinite(crm)
        if took.any():
            used.append(SOURCES[CRM])
            z = np.where(took, crm, z)
            print(f"{st['id']}: CRM fills {took.mean() * 100:.1f}%")
    z, filled = nearest_fill(z)
    z = z + float(st["dem"]["navd88_above_msl_m"])
    q, scale = quantise(z)
    w, s, e, nn = box
    x0 = math.radians(w - st["lon"]) * station_pane.lis_pane.EARTH_M * math.cos(math.radians(st["lat"]))
    x1 = math.radians(e - st["lon"]) * station_pane.lis_pane.EARTH_M * math.cos(math.radians(st["lat"]))
    y0 = math.radians(s - st["lat"]) * station_pane.lis_pane.EARTH_M
    y1 = math.radians(nn - st["lat"]) * station_pane.lis_pane.EARTH_M
    meta = {
        "x0": round(x0, 1), "x1": round(x1, 1), "y0": round(y0, 1), "y1": round(y1, 1), "nx": n, "ny": n,
        "scale": scale, "grid": f"east and north meters from {st['lat']} N, {abs(st['lon'])} W", "bounds": list(box),
        "datum": f"local mean sea level: NAVD88 heights raised {st['dem']['navd88_above_msl_m']} m ({st['dem']['datum_station']}, 1983 to 2001 epoch)",
        "sources": used, "filled": filled, "note": NOTE,
        "order": "int16 little-endian, row 0 south, west to east; elevation = value x scale (m, positive up)",
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    prefix = station_pane.PREFIX.format(id=st["id"])
    ts.put(f"{prefix}dem.bin", q.tobytes(), 86400)  # read as it is; the tile host compresses in transit
    ts.put(f"{prefix}dem.json", json.dumps(meta, separators=(",", ":")).encode(), 86400, "application/json")
    print(f"{prefix}dem.bin: {n} x {n}, scale {scale} m, {q.nbytes / 1e6:.2f} MB, {filled} cells filled, "
          f"{float(z.min()):.1f} to {float(z.max()):.1f} m MSL")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--out", required=True, help="a local folder (the tile store's root) or r2://<bucket>/<prefix>")
    ap.add_argument("--only", help="one station's id")
    args = ap.parse_args()
    ts = tiles.TileStore(args.out)
    for st in station_pane.load():
        if args.only in (None, st["id"]):
            station_grid(ts, st)


if __name__ == "__main__":
    sys.exit(main())
