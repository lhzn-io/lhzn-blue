#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy>=2", "contourpy>=1.3", "shapely>=2", "pillow>=10", "requests>=2.31"]
# ///
"""Build the depth contours for the Northeast Shelf observations map, apps/web/public/northeast-shelf/isobaths.geojson.

    uv run scripts/build-isobaths.py [apps/web/public/northeast-shelf/isobaths.geojson]

The source is NOAA NCEI's DEM Global Mosaic (ETOPO 2022 at 15 arc-seconds offshore, NCEI's finer coastal DEMs where
they exist), read once through NCEI's image service (gis.ngdc.noaa.gov, DEM_mosaics) on a regular grid about 1 km
apart over the page's box, the same mosaic scripts/build-shelf-relief.py reads for the ocean-models page. Contours at
DEPTHS, simplified to about SIMPLIFY_DEG; lines shorter than MIN_LEN_DEG are dropped, and so is anything in fresh
water whose bed lies below sea level (Lake Ontario, Lake Champlain, the upper St. Lawrence). The bathymetry changes
rarely, so this runs by hand, not in the scheduled jobs. Not for navigation.
"""

from __future__ import annotations

import io
import json
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import requests
from contourpy import contour_generator
from PIL import Image
from shapely.geometry import LineString

SERVICE = "https://gis.ngdc.noaa.gov/arcgis/rest/services/DEM_mosaics/DEM_global_mosaic/ImageServer/exportImage"
SOURCE = "NOAA NCEI DEM Global Mosaic (ETOPO 2022 15 arc-second, with NCEI coastal DEMs where they exist)"
BOUNDS = (-77.5, 35.0, -63.0, 46.0)  # the observations page's box (stations/northeast-shelf.json)
STEP_DEG = 0.01  # grid spacing, about 1 km
DEPTHS = (50, 100, 200, 500, 1000, 2000, 3000, 4000)
SIMPLIFY_DEG = 0.004  # about 400 m
MIN_LEN_DEG = 0.08  # about 8 km
HEADERS = {"User-Agent": "lhzn-blue isobath builder (https://longhorizon.blue)"}
DEFAULT_OUT = Path(__file__).resolve().parents[1] / "apps/web/public/northeast-shelf/isobaths.geojson"


def fresh_water(lon: float, lat: float) -> bool:
    """Lakes and river reaches whose beds the mosaic puts below sea level: everything west of the Gulf of Maine's
    western shore and north of Cape Ann's latitude (Lake Ontario, Lake Champlain, the St. Lawrence above Quebec)."""
    return lon < -71.5 and lat > 42.2


def grid() -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Elevation (m, positive up) on a lon, lat grid, row 0 at the south; NaN where the mosaic has no value."""
    w, s, e, n = BOUNDS
    nx, ny = round((e - w) / STEP_DEG) + 1, round((n - s) / STEP_DEG) + 1
    dx, dy = (e - w) / (nx - 1), (n - s) / (ny - 1)
    params = {
        "bbox": f"{w - dx / 2},{s - dy / 2},{e + dx / 2},{n + dy / 2}", "bboxSR": 4326, "imageSR": 4326,
        "size": f"{nx},{ny}", "format": "tiff", "pixelType": "F32", "noData": -99999,
        "interpolation": "RSP_BilinearInterpolation", "f": "image",
    }
    for attempt in range(4):
        r = requests.get(SERVICE, params=params, headers=HEADERS, timeout=300)
        if r.ok and r.headers.get("content-type", "").startswith("image/tiff"):
            break
        time.sleep(5 * (attempt + 1))
    else:
        raise RuntimeError(f"HTTP {r.status_code}: {r.text[:200]}")
    z = np.array(Image.open(io.BytesIO(r.content)), dtype=np.float64)
    if z.shape != (ny, nx):
        raise RuntimeError(f"got {z.shape}, asked {(ny, nx)}")
    z[(z <= -11000) | (z >= 9000) | ~np.isfinite(z)] = np.nan
    return np.linspace(w, e, nx), np.linspace(s, n, ny), z[::-1].copy()


def features(lon: np.ndarray, lat: np.ndarray, z: np.ndarray) -> list[dict]:
    gen = contour_generator(lon, lat, z)
    out = []
    for d in DEPTHS:
        for xy in gen.lines(-d):
            if len(xy) < 2:
                continue
            line = LineString(xy).simplify(SIMPLIFY_DEG, preserve_topology=False)
            if line.is_empty or line.length < MIN_LEN_DEG:
                continue
            c = line.centroid
            if fresh_water(c.x, c.y):
                continue
            coords = [[round(x, 3), round(y, 3)] for x, y in line.coords]
            out.append({"type": "Feature", "properties": {"d": d}, "geometry": {"type": "LineString", "coordinates": coords}})
    return out


def main() -> None:
    out = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_OUT
    lon, lat, z = grid()
    feats = features(lon, lat, z)
    doc = {
        "type": "FeatureCollection",
        "source": SOURCE,
        "note": f"Depth contours (m) at {', '.join(map(str, DEPTHS))}; grid {STEP_DEG} deg, simplified to {SIMPLIFY_DEG} deg. Not for navigation.",
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "features": feats,
    }
    text = json.dumps(doc, separators=(",", ":"))
    out.write_text(text + "\n")
    counts = {d: sum(f["properties"]["d"] == d for f in feats) for d in DEPTHS}
    print(f"{out}: {len(feats)} lines {counts}, {len(text) / 1e3:.0f} KB")


if __name__ == "__main__":
    main()
