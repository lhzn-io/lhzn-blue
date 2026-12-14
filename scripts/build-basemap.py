#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = ["shapely>=2"]
# ///
"""Build the site's basemap styles, apps/web/public/basemap/coast-light.json and coast-dark.json.

The maps draw OpenFreeMap's hosted OpenMapTiles vector tiles (https://openfreemap.org; data from OpenStreetMap) with
a style of our own in place of OpenFreeMap's Positron and Dark, so the site hosts no tiles. The style keeps what a
reader of water conditions needs and leaves out the rest:

- land and water: in light, a paper chart's buff land and pale blue water; in dark, OpenFreeMap's Dark colors;
- a thin shoreline on the water polygons, full strength on the sea ("ocean" class) and fainter on rivers and lakes;
- rivers and canals, and streams from zoom 11;
- a faint dashed state and country line (land boundaries only);
- labels: rivers, water names (sounds, bays, harbors), islands and places.

No roads, rail, buildings, landuse or points of interest. All labels are symbol layers at the top of the style:
the pages insert their overlays beneath the first symbol layer (fields.ts `beneathLabels`, models-page.ts and
shelf-page.ts `addLayers`), so a new non-symbol layer must go above the first label layer, never after it.

Place labels are split by a coastal band, the Natural Earth 10 m coastline (public domain) buffered by BAND_KM, from
Chesapeake Bay to Nova Scotia, with the Hudson above the Harlem River left out (Natural Earth draws it as coast):

- coastal places (within the band): cities from zoom 5, towns from 7, villages from 11;
- inland places: fainter, and thinned by the tiles' `rank` (cities 1 to 10 by importance; towns and villages 11 and
  up, numbered within each grid cell of a tile): major cities only below zoom 9, the top town of each cell from
  zoom 10, villages from zoom 14. The coastal layer is placed first, so a shore town wins a collision.

The band is embedded in both place layers' `within` filters (about 28 KB each), which is most of each file's size.
Fonts are OpenFreeMap's (Noto Sans Regular and Italic); the style has no sprite. The map credit (OpenFreeMap,
OpenMapTiles, OpenStreetMap) comes from the tile source's TileJSON.

Run by hand when the style changes; the JSON files are committed, so the site build needs no Python:

    uv run scripts/build-basemap.py [ne_10m_coastline.geojson]

Without an argument the coastline is downloaded (about 10 MB) from Natural Earth's GitHub release NE_TAG. With a path
that does not exist yet, it is downloaded there and reused on the next run. Check a change headless, light and dark,
on the Sound, a station page and the models page.
"""

import json
import math
import sys
import tempfile
import urllib.request
from pathlib import Path

from shapely.affinity import scale
from shapely.geometry import box, mapping, shape
from shapely.ops import unary_union

REPO = Path(__file__).resolve().parent.parent
OUT = REPO / "apps/web/public/basemap"
NE_TAG = "v5.1.2"
NE_URL = f"https://raw.githubusercontent.com/nvkelso/natural-earth-vector/{NE_TAG}/geojson/ne_10m_coastline.geojson"
UA = {"User-Agent": "lhzn-blue/0.1 (+https://longhorizon.blue)"}

# ---------- Coastal band ----------

BAND_KM = 4.0
BAND_BOUNDS = (-78.5, 35.5, -64.5, 46.5)  # Chesapeake Bay to Nova Scotia, the pages' widest view
# Natural Earth's coastline runs up the Hudson; north of the Harlem River it is river, so it is cut out
HUDSON = (-74.3, 40.82, -73.87, 43.0)
LAT0 = 41.0  # latitude at which a degree of longitude is scaled to equal distance for the buffer


def coastal_band(coastline: Path) -> dict:
    """The band as a GeoJSON MultiPolygon, simplified to about 500 m and rounded to 0.001 degree."""
    w, s, e, n = BAND_BOUNDS
    clip = box(w - 1, s - 1, e + 1, n + 1)
    lines = [g.intersection(clip) for f in json.loads(coastline.read_text())["features"]
             if (g := shape(f["geometry"])).intersects(clip)]
    coast = unary_union(lines).difference(box(*HUDSON))
    # buffer in a frame where one unit is a degree of latitude on both axes, then back to degrees
    k = math.cos(math.radians(LAT0))
    band = scale(coast, xfact=k, yfact=1, origin=(0, 0)).buffer(BAND_KM / 111.0, resolution=4).simplify(0.01)
    band = scale(band, xfact=1 / k, yfact=1, origin=(0, 0)).intersection(box(*BAND_BOUNDS)).simplify(0.005)

    def rnd(o):
        return [rnd(x) for x in o] if isinstance(o, (list, tuple)) else round(o, 3)

    geom = mapping(band)
    return {"type": geom["type"], "coordinates": rnd(geom["coordinates"])}


# ---------- Style ----------

CLS = ["get", "class"]
RANK = ["get", "rank"]
NAME = ["coalesce", ["get", "name_en"], ["get", "name"]]
POLY = ["match", ["geometry-type"], ["MultiPolygon", "Polygon"], True, False]
LINE = ["match", ["geometry-type"], ["LineString", "MultiLineString"], True, False]
POINT = ["match", ["geometry-type"], ["MultiPoint", "Point"], True, False]


def is_(c: str) -> list:
    return ["==", CLS, c]


def ranked(c: str, r: int) -> list:
    return ["all", is_(c), ["<=", RANK, r]]


# Filters step on the tile's zoom. Coastal: cities from zoom 5, towns from 7, villages from 11.
COASTAL = ["step", ["zoom"], is_("city"), 7, ["any", is_("city"), is_("town")], 11,
           ["match", CLS, ["city", "town", "village"], True, False]]
# Inland: the major cities first, then the top-ranked towns (rank 11 is the first of each grid cell in a tile),
# villages only close in. Lower the ranks to thin further, raise them to show more.
INLAND = ["step", ["zoom"], ranked("city", 8),
          9, ranked("city", 10),
          10, ["any", ranked("city", 11), ranked("town", 11)],
          12, ["any", is_("city"), ranked("town", 12)],
          13, ["any", is_("city"), ranked("town", 14)],
          14, ["any", is_("city"), is_("town"), ranked("village", 12)]]
PLACE_SIZE = ["interpolate", ["linear"], ["zoom"],
              5, ["match", CLS, "city", 11, 10],
              10, ["match", CLS, "city", 14, "town", 12, 10],
              14, ["match", CLS, "city", 16, "town", 13, 12]]

PAL = {
    # Light: in the manner of a paper chart, without its symbols: buff land and pale blue water (the chart's shallow
    # tint; a page with bathymetry lightens its deeper water above this, see map.ts isobaths), both faint enough that
    # the data's color scales keep their contrast. Dark: as OpenFreeMap's Dark draws it.
    "light": {
        "land": "rgb(246,241,225)", "water": "rgb(214,229,240)", "shore": "#7f8f9b",
        "river": "rgb(190,212,228)", "admin": "hsl(35,14%,72%)",
        "water_text": "#3f5f8a", "island_text": "#5c6470", "city": "#2f3640", "town": "#434b55", "village": "#5f6873",
        "halo": "rgba(246,241,225,0.85)",
    },
    "dark": {
        "land": "rgb(12,12,12)", "water": "rgb(27,27,29)", "shore": "#4d5662",
        "river": "rgb(36,38,42)", "admin": "hsl(0,0%,20%)",
        "water_text": "#6f80a3", "island_text": "#767b82", "city": "#9a9fa6", "town": "#82878e", "village": "#6c7178",
        "halo": "rgba(0,0,0,0.75)",
    },
}


def style(theme: str, band: dict) -> dict:
    p = PAL[theme]
    src = "openmaptiles"

    def label(id_, layer, flt, font, size, color, minzoom=None, **layout):
        lay = {"id": id_, "type": "symbol", "source": src, "source-layer": layer, "filter": flt}
        if minzoom is not None:
            lay["minzoom"] = minzoom
        lay["layout"] = {"text-field": NAME, "text-font": [font], "text-size": size, "text-max-width": 8, **layout}
        lay["paint"] = {"text-color": color, "text-halo-color": p["halo"], "text-halo-width": 1.2}
        return lay

    place_color = ["match", CLS, "city", p["city"], "town", p["town"], p["village"]]
    return {
        "version": 8,
        "name": f"longhorizon.blue coast {theme}",
        "metadata": {
            "about": "Water, shoreline, rivers, water names, islands and place names over OpenFreeMap's OpenMapTiles "
                     "vector tiles; no roads, rail, buildings, landuse or points of interest."
        },
        "sources": {
            # OpenFreeMap's hosted planet, as its own styles reference it; the TileJSON carries the credit
            src: {"type": "vector", "url": "https://tiles.openfreemap.org/backup_planet"},
        },
        "glyphs": "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
        "layers": [
            {"id": "land", "type": "background", "paint": {"background-color": p["land"]}},
            {"id": "water", "type": "fill", "source": src, "source-layer": "water",
             "filter": ["all", POLY, ["!=", ["get", "brunnel"], "tunnel"], ["!=", CLS, "swimming_pool"]],
             "paint": {"fill-color": p["water"], "fill-antialias": False}},
            {"id": "waterway", "type": "line", "source": src, "source-layer": "waterway",
             "filter": ["all", LINE, ["!=", ["get", "brunnel"], "tunnel"],
                        ["match", CLS, ["river", "canal"], True, ["stream"], [">=", ["zoom"], 11], False]],
             "layout": {"line-cap": "round", "line-join": "round"},
             "paint": {"line-color": p["river"],
                       "line-width": ["interpolate", ["linear"], ["zoom"], 8,
                                      ["match", CLS, "stream", 0.3, 0.6], 14,
                                      ["match", CLS, "stream", 1.2, 3]]}},
            # Full strength on the sea's edge (class "ocean" covers the Sound and its bays); fainter on rivers, lakes
            # and ponds, so a river polygon does not read as a double line.
            {"id": "shoreline", "type": "line", "source": src, "source-layer": "water",
             "filter": ["all", POLY, ["!=", ["get", "brunnel"], "tunnel"], ["!=", CLS, "swimming_pool"]],
             "layout": {"line-join": "round"},
             "paint": {"line-color": p["shore"],
                       "line-opacity": ["match", CLS, "ocean", 1, 0.4],
                       "line-width": ["interpolate", ["linear"], ["zoom"], 6, 0.4, 10, 0.7, 14, 1.2]}},
            {"id": "admin_state", "type": "line", "source": src, "source-layer": "boundary", "minzoom": 5,
             "filter": ["all", ["match", ["get", "admin_level"], [2, 4], True, False],
                        ["!=", ["get", "maritime"], 1], ["!=", ["get", "disputed"], 1]],
             "layout": {"line-cap": "round", "line-join": "round"},
             "paint": {"line-color": p["admin"], "line-dasharray": [3, 2],
                       "line-width": ["interpolate", ["linear"], ["zoom"], 5, 0.5, 12, 1]}},
            # Labels from here on, all symbol layers; a later layer is placed first and wins a collision.
            label("river_label", "waterway", ["all", LINE, is_("river")], "Noto Sans Italic", 12, p["water_text"],
                  minzoom=11, **{"symbol-placement": "line", "symbol-spacing": 400, "text-letter-spacing": 0.1}),
            label("water_name_line", "water_name", LINE, "Noto Sans Italic", 13, p["water_text"],
                  **{"symbol-placement": "line", "symbol-spacing": 400, "text-letter-spacing": 0.15}),
            label("island_label", "place", ["all", POINT, is_("island")], "Noto Sans Italic",
                  ["interpolate", ["linear"], ["zoom"], 10, 10, 14, 12], p["island_text"], minzoom=10),
            {**label("inland_places", "place", ["all", POINT, ["!", ["within", band]], INLAND], "Noto Sans Regular",
                     PLACE_SIZE, place_color, minzoom=5, **{"symbol-sort-key": RANK}),
             "paint": {"text-color": place_color, "text-opacity": 0.75,
                       "text-halo-color": p["halo"], "text-halo-width": 1.2}},
            label("coastal_places", "place", ["all", POINT, ["within", band], COASTAL], "Noto Sans Regular",
                  PLACE_SIZE, place_color, minzoom=5, **{"symbol-sort-key": RANK}),
            # Sounds, bays and harbors on top, so a town label gives way to the water's name
            label("water_name_point", "water_name", POINT, "Noto Sans Italic",
                  ["interpolate", ["linear"], ["zoom"], 5, 11, 9, 14], p["water_text"],
                  **{"text-letter-spacing": 0.15, "text-max-width": 6}),
        ],
    }


def write(theme: str, band: dict) -> None:
    s = style(theme, band)
    # one layer per line keeps the file short and its diffs readable
    body = ",\n".join("    " + json.dumps(layer, separators=(", ", ": ")) for layer in s["layers"])
    head = {k: v for k, v in s.items() if k != "layers"}
    text = json.dumps(head, indent=2)[:-2] + ',\n  "layers": [\n' + body + "\n  ]\n}\n"
    json.loads(text)
    path = OUT / f"coast-{theme}.json"
    path.write_text(text)
    print(f"{path.relative_to(REPO)}: {len(text):,} bytes")


def main() -> None:
    given = Path(sys.argv[1]) if len(sys.argv) > 1 else None
    coastline = given or Path(tempfile.mkdtemp()) / "ne_10m_coastline.geojson"
    if not coastline.exists():
        print(f"downloading {NE_URL}")
        with urllib.request.urlopen(urllib.request.Request(NE_URL, headers=UA), timeout=120) as r:
            coastline.write_bytes(r.read())
    band = coastal_band(coastline)
    print(f"coastal band: {len(band['coordinates'])} polygons, {len(json.dumps(band, separators=(',', ':'))):,} bytes")
    OUT.mkdir(parents=True, exist_ok=True)
    for theme in ("light", "dark"):
        write(theme, band)


if __name__ == "__main__":
    main()
