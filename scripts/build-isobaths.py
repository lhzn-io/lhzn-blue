#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy>=2", "contourpy>=1.3", "shapely>=2", "pillow>=10", "requests>=2.31"]
# ///
"""Build the depth contours for the Northeast Shelf observations map, apps/web/public/northeast-shelf/isobaths.geojson.

    uv run scripts/build-isobaths.py [apps/web/public/northeast-shelf/isobaths.geojson]

The source is NOAA NCEI's DEM Global Mosaic (ETOPO 2022 at 15 arc-seconds offshore, NCEI's finer coastal DEMs where
they exist), read through NCEI's image service (gis.ngdc.noaa.gov, DEM_mosaics), the same mosaic
scripts/build-shelf-relief.py reads for the ocean-models page. It is read in tiers, so the map never shows the
file's edge where a reader pans: each tier on a regular grid over its bounds, the finest first, and each coarser tier
kept only outside the finer ones' bounds.

The file holds two kinds of feature:

- contour lines at a tier's depths (property "d", meters), simplified; short lines are dropped;
- the water deeper than each of BANDS (property "deeper"): polygons with their holes, for the light theme's
  chart-style tints; small areas are dropped.

Anything in fresh water whose bed lies below sea level (the Great Lakes, Lake Champlain, the upper St. Lawrence) is
left out. The bathymetry changes rarely, so this runs by hand, not in the scheduled jobs. Not for navigation.
"""

from __future__ import annotations

import io
import json
import sys
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import requests
from contourpy import contour_generator
from PIL import Image
from shapely.geometry import LineString, MultiLineString, MultiPolygon, Polygon, box, mapping

SERVICE = "https://gis.ngdc.noaa.gov/arcgis/rest/services/DEM_mosaics/DEM_global_mosaic/ImageServer/exportImage"
SOURCE = "NOAA NCEI DEM Global Mosaic (ETOPO 2022 15 arc-second, with NCEI coastal DEMs where they exist)"
BANDS = (50, 200)
HEADERS = {"User-Agent": "lhzn-blue isobath builder (https://longhorizon.blue)"}
DEFAULT_OUT = Path(__file__).resolve().parents[1] / "apps/web/public/northeast-shelf/isobaths.geojson"


@dataclass(frozen=True)
class Tier:
    bounds: tuple[float, float, float, float]  # west, south, east, north
    step: float  # grid spacing, degrees
    depths: tuple[int, ...]  # contour lines
    simplify: float  # degrees
    min_len: float  # shortest line kept, degrees
    min_area: float  # smallest band polygon kept, square degrees


TIERS = (
    # The observations page's box (stations/northeast-shelf.json): about 1 km, every depth.
    Tier((-77.5, 35.0, -63.0, 46.0), 0.01, (50, 100, 200, 500, 1000, 2000, 3000, 4000), 0.004, 0.08, 0.005),
    # Around it, as far as the page's zooms show: about 2 km, the shelf break and the slope only.
    Tier((-82.0, 30.0, -55.0, 50.0), 0.02, (200, 1000), 0.01, 0.3, 0.02),
    # The rest of the western North Atlantic, for a reader who zooms out or pans away: about 10 km, the tints only.
    Tier((-100.0, 15.0, -30.0, 62.0), 0.1, (), 0.05, 1.0, 0.5),
)


def fresh_water(lon: float, lat: float) -> bool:
    """Lakes and river reaches whose beds the mosaic puts below sea level: west of the Gulf of Maine's western shore,
    between Cape Ann's latitude and James Bay's (the Great Lakes, Lake Champlain, the St. Lawrence above Quebec)."""
    return lon < -71.5 and 42.2 < lat < 50.5


def grid(t: Tier) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Elevation (m, positive up) on the tier's lon, lat grid, row 0 at the south; NaN where the mosaic has no value."""
    w, s, e, n = t.bounds
    nx, ny = round((e - w) / t.step) + 1, round((n - s) / t.step) + 1
    dx, dy = (e - w) / (nx - 1), (n - s) / (ny - 1)
    params = {
        "bbox": f"{w - dx / 2},{s - dy / 2},{e + dx / 2},{n + dy / 2}", "bboxSR": 4326, "imageSR": 4326,
        "size": f"{nx},{ny}", "format": "tiff", "pixelType": "F32", "noData": -99999,
        "interpolation": "RSP_BilinearInterpolation", "f": "image",
    }
    for attempt in range(4):
        r = requests.get(SERVICE, params=params, headers=HEADERS, timeout=600)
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


def rounded(geom) -> dict:
    """GeoJSON geometry with coordinates rounded to 0.001 degree (about 100 m)."""
    g = json.loads(json.dumps(mapping(geom), default=list))

    def rnd(o):
        return [round(o[0], 3), round(o[1], 3)] if isinstance(o[0], (int, float)) else [rnd(x) for x in o]

    g["coordinates"] = rnd(g["coordinates"])
    return g


def parts(geom, kind):
    """The single geometries in a result of difference() that are of the kind wanted."""
    if geom.is_empty:
        return []
    if isinstance(geom, kind):
        return [geom]
    return [g for g in getattr(geom, "geoms", []) if isinstance(g, kind)]


def tier_features(t: Tier, inner) -> list[dict]:
    """The tier's lines and bands, less anything inside the finer tiers' bounds (inner, a polygon or None)."""
    lon, lat, z = grid(t)
    out = []
    gen = contour_generator(lon, lat, z)
    for d in t.depths:
        for xy in gen.lines(-d):
            if len(xy) < 2:
                continue
            line = LineString(xy).simplify(t.simplify, preserve_topology=False)
            if inner is not None:
                line = line.difference(inner)
            for ln in parts(line, LineString) + [g for m in parts(line, MultiLineString) for g in m.geoms]:
                if ln.length < t.min_len:
                    continue
                c = ln.centroid
                if fresh_water(c.x, c.y):
                    continue
                out.append({"type": "Feature", "properties": {"d": d}, "geometry": rounded(ln)})
    gen = contour_generator(lon, lat, z, fill_type="OuterOffset")
    for d in BANDS:
        points, offsets = gen.filled(-12000.0, -float(d))
        for pts, off in zip(points, offsets):
            rings = [pts[off[i]:off[i + 1]] for i in range(len(off) - 1)]
            poly = Polygon(rings[0], [r for r in rings[1:] if len(r) >= 4])
            if not poly.is_valid:
                poly = poly.buffer(0)
            poly = poly.simplify(t.simplify, preserve_topology=True)
            if inner is not None:
                poly = poly.difference(inner)
            for pg in parts(poly, Polygon) + [g for m in parts(poly, MultiPolygon) for g in m.geoms]:
                if pg.area < t.min_area:
                    continue
                c = pg.representative_point()
                if fresh_water(c.x, c.y):
                    continue
                out.append({"type": "Feature", "properties": {"deeper": d}, "geometry": rounded(pg)})
    return out


def main() -> None:
    out = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_OUT
    feats, inner = [], None
    for t in TIERS:
        feats += tier_features(t, inner)
        b = box(*t.bounds)
        inner = b if inner is None else inner.union(b)
    tiers = "; ".join(f"{t.step} deg over {t.bounds}, lines at {', '.join(map(str, t.depths))} m" for t in TIERS)
    doc = {
        "type": "FeatureCollection",
        "source": SOURCE,
        "note": f"Depth contours and the water deeper than {' and '.join(map(str, BANDS))} m, by tier ({tiers}). "
                "Not for navigation.",
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "features": feats,
    }
    text = json.dumps(doc, separators=(",", ":"))
    out.write_text(text + "\n")
    lines = sum("d" in f["properties"] for f in feats)
    print(f"{out}: {lines} lines, {len(feats) - lines} band polygons, {len(text) / 1e3:.0f} KB")


if __name__ == "__main__":
    main()
