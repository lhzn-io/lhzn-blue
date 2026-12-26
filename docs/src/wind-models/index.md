# Wind models compared

[Wind models compared](https://longhorizon.blue/northeast-shelf/wind-models/) sets two atmospheric models' 10 m
wind over the Northeast U.S. Shelf side by side, each on its own grid. The shelf's ocean models are on
[Ocean models compared](../ocean-models/index.md).

Sources: NOAA HRRR and NOAA GFS, read from the NOAA Open Data Dissemination Program's copies
({ref}`GFS on AWS <ref-noaa2026gfsaws>`). Full list: [Where the data come from](../sources.md).

(wm-models)=
## The models

- **HRRR:** NOAA's High-Resolution Rapid Refresh, a 3 km Lambert conformal grid, hourly cycles to 18 hours and
  00/06/12/18 UTC cycles to 48 hours ({ref}`Dowell et al., 2022 <ref-dowell2022hrrr>`). Winds are rotated from the
  grid's axes to east and north.
- **GFS:** NOAA's Global Forecast System, a 0.25 degree latitude-longitude grid, four cycles a day
  ({ref}`NOAA EMC <ref-noaa2026gfs>`).
- **Area:** the cells within about one cell of the ocean models' water (DOPPIO's water cells, the same area as the
  ocean models page): about 92,000 HRRR cells and 1,900 GFS cells. Each cell is drawn as its own quadrilateral,
  corners halfway between neighboring centers; nothing is regridded, smoothed or blended.
- **HRRR's edge:** HRRR's grid ends near 61° W in the north and 72° W in the south, so it misses the Scotian Shelf
  and the farthest offshore water. About 1,600 of the GFS cells have centers inside HRRR's grid; the rest are
  outlined with a dashed line (**Outside HRRR** in Show).

(wm-values)=
## Values

- **Wind:** 10 m wind speed in knots, from each model's east and north components.
- **Gust:** each model's surface wind gust (GRIB "GUST"), in knots. The two models compute gust differently, so the
  field compares their products, not one quantity.
- **Readout:** a hover or tap gives both models' wind, direction (toward) and gust at that point, from the cells
  each map draws.
- **Storage:** speeds are stored as two bytes per component, in steps chosen per file from its strongest wind, so storm
  winds are not clipped; gusts as one byte over each file's own range.

(wm-direction)=
## Direction

- **Streamlines:** evenly spaced on screen, traced through each model's own cells, as on the ocean models page and
  the Sound's map. Method: [Drawing flow and waves](../layers/drawing-flow.md).
- **Animate:** the marks move at the wind's speed; 10 m/s crosses the map in 20 s. Off by default for a reader who
  asks for reduced motion.
- **Arrows**, if chosen: one per cell, pointing where the wind blows toward, longer for stronger wind, thinned where
  they would overlap.
- The lines show the wind at one hour, not a path.

(wm-zoom)=
## Zoom

From map zoom 7, HRRR's own cells in view, fetched by tile. Below zoom 7, where a 3 km cell is a pixel or two
across, HRRR draws one cell in about 25 (one every 0.16 degree), each its own 3 km cell, with an arrow in place of
streamlines. GFS draws all its cells at every zoom.

(wm-colors)=
## Color scale

One fixed scale, 0 to 50 kt: the Sound's wind scale (pale lavender to deep violet on the light map, the reverse on the
dark one) with the same stops to 35 kt, extended to 50 kt (storm force). Wind and gust share it.

(wm-time)=
## Time

- **Latest forecast:** hourly, from 24 hours before the run to 72 hours after; HRRR to 48 hours. Updated every 6 hours.
- **Hours:** a past hour comes from the cycle 1 hour before it (2 or 3 where that one is missing); a later hour from
  the newest complete cycle that reaches it. Each map's caption names the cycle and lead of the hour shown.
- **Past days:** hourly, by UTC day, each hour from the cycle just before it. The period menu lists the last 30
  days held; a day with hours missing is marked partial.
- The address holds the day and hour, so a copied link opens the same view.

## Limits

Model output; not for navigation. Neither model is compared with measured wind on this page.
