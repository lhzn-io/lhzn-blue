# Long Island Sound, 3D pane

A self-contained three.js pane (no build step) for the `/long-island-sound/currents-3d/` page: NECOFS (FVCOM GOM7)
currents on the model's own mesh, with the model's profile at the Groton current meter (NOAA CO-OPS nl0101, Thames
River, 41.39180 N, 72.09230 W), the frames' origin. The page mounts one place at a time:

| Place | Box | Data (`/data/...`) | What it holds |
| :--- | :--- | :--- | :--- |
| Whole Sound | the map's box, `[-73.9, 40.45, -71.8, 41.45]`: 16,010 elements, 10,392 nodes | `v1/lis-pane/sound/` | the surface and the bottom layer of every element; every layer of the 202 elements along the Sound's axis (`section.bin`) |
| Eastern Sound | `[-72.20, 41.15, -71.95, 41.40]`, 21 by 28 km: 1,303 elements, 862 nodes | `v1/lis-pane/` | every layer of every element |

Window: hourly NECOFS records from 5 days before the meter's latest record to 48 hours after it, rewritten daily by
the site's jobs (`jobs/src/lhzn_blue_jobs/lis_pane.py`). On longhorizon.blue the Worker serves the files from Workers
KV:

| File | Contents |
| :--- | :--- |
| `pane.js` | the module (ES module; lazy-loads three.js r170, camera-controls 3.1.2 and [vantagekit](https://github.com/lhzn-io/vantagekit) 0.8.3 from jsDelivr) |
| `ramp.js` | the currents speed ramps, the site's pair after cmocean tempo (forcingkit's `currents_tempo` and `currents_tempo_dark`): the cells take the one for the page's ground |
| `mesh.json` | counts, record times (epoch s), sigma levels (`siglev` for drawing, `model_siglev` the model's, `layer_index` the layers held), the element holding the meter (`buoy_element`), the section's geometry, file names, statistics |
| `nodes.f32` | per node: east, north (m from the meter), h (m, positive down), float32 |
| `tri.u16` | per element: three node indices, uint16, counter-clockwise |
| `window.bin` | per hour: eastward and northward velocity (layer, element; surface layer first) as int8 in steps of 2 cm/s, then surface elevation per node as int16 mm; gzipped, after "LHZF", a uint32 header length and a JSON header |
| `section.bin` | the whole Sound only: the same layout for the section's elements at every layer, with no nodes |

## Contract

```js
import { mountPane } from './pane.js';

const pane = mountPane(el, {
  dataBase: '/data/v1/lis-pane/sound/',
  title: false,                    // no heading (the page names the view)
  place: { allLayers: false, exag: 100, exagMax: 200, view: {...}, curtains: {...}, curtainNote, boxNote },
  onReady: ({ t0, t1 }) => {},     // the model's first and last hours, once the data load
});
pane.setTime(t);       // t: epoch seconds UTC; the page owns the clock
pane.setTheme(light);  // true for the light theme
pane.setUnits(u);      // 'kt', 'mph' or 'ms'
pane.dispose();
```

`place` (all optional) gives the place's curtains, default and largest exaggeration, camera (`bearing` from the box's
middle, `horiz` and `height` in metres, `far` clip, `narrow` zoom-out on a narrow pane), whether "All layers" is
offered, and two sentences for the notes. `dem`, `tracks` and `measured` (or `buoy`, a profile's records) turn on a
survey seabed, particle tracks and a measured profile; none is published for the Sound yet, so the seabed is the
model's own.

## Other places

The Northeast Shelf's 3D page (`/northeast-shelf/ocean-models/3d/`, `src/shelf-3d-page.ts`) mounts two panes, NECOFS
and DOPPIO, from the tile store's `shelf/v1/3d/<box>/<model>/` (the jobs' `shelf_pane.py`), with these `place` options
besides the ones above (without them the pane is the Sound's):

| Option | Effect |
| :--- | :--- |
| `model` | the model's name in the legend and the status line (default `NECOFS`) |
| `mast: false` | no meter at the frame's origin: no profile, mast, Focus button or profile notes |
| `curtains: {}` | no curtains (the Curtain menu and notes are left out) |
| `quads: true` | each cell is two triangles on four nodes of its own (DOPPIO): the mesh lines leave out the diagonal |
| `demDepth` | the survey seabed's shading on a log scale to this depth (m); default linear to 25 m |
| `bedRange` | `[shallow, deep]` (m): the model bed's gray range (default `[5, 100]`) |
| `bedDiff` | with Seabed "Both", the model bed colored by its depth minus the survey's under each element, full at this many meters either way |
| `credit`, `aria`, `aboutCells`, `aboutBed` | the credit line, the canvas label and the About paragraphs for the place's model and seabed |
| `volume: true` | Model cells "Volume", the default: each element over each drawn band one translucent prism in its speed's color, more opaque the faster (clear below 0.05 m/s, 35% at 1 m/s), sides and faces left out between neighbors of one color, sorted back to front as the view moves |
| `allLayers: false` | no "All layers" choice (the stacked sheets) |
| `aboutLines` | the About paragraph for the streamlines |
| `docs` | `{ cells, lines, profile, moorings, curtains, bed, exag }`: each About section's full method in the site's docs, linked as "Docs" at the section's end; a section without one has no link |
| `panelLayers: false` | the page draws the layer choices (cells, seabed, mesh, section line, streamlines) and sets them with `setState`; the view's panel keeps Vertical, the Adjust sliders (open) and Reset |
| `lineOpacity` | the streamlines' default opacity between marks (default 0.5) |

`touchScroll: true` (a mountPane option): on a touch screen, one finger scrolls the page past the view and two
fingers turn (drag) and zoom (pinch) it; a one-finger drag shows "Two fingers to move the view" for 1.5 s. Without
it, or with a mouse, the view takes every drag.

Two mountPane options and two methods go with `panelLayers: false`: `levelNote` (an element the Levels band's note
is written into), `depthMax()` (the Depth slider's top, m, once the data are in) and `hasLines()` (whether the
view can draw streamlines).

`demBase` (a mountPane option) points `dem.json` and `dem.bin` at a folder other than `dataBase`, so two models share
one survey seabed. The window's sigma levels may vary by node (`sigma_uniform: false` and a `siglev` file), as both
shelf models' do.

Streamlines: when `mesh.json`'s `files` name `w` (`w.bin`: "LHZW", a JSON header, then per record w int16 per layer
and element in steps of `w_step_um_s`) and `siglay` (`siglay.f32`: per layer and node, the sigma of the layer's
center), the panel offers Streamlines and Line color. Lines are traced in 3D at the record shown (`setupLines` in
`pane.js`): u, v and w averaged to the cells' corners and interpolated linearly in each triangle, linearly in depth
between the layer centers, midpoint steps of 300 s, 6 h each way from seeds 7 km apart at 15, 50 and 85% of the
depth. With Model cells on Levels or Depth, the lines are traced in the plane shown instead (the band's top face,
or the depth plane, ending where the model's bed rises above it) from u and v alone, from one set of seeds, and
re-traced 150 ms after the slider rests. Colored by w on a signed square-root scale to 1 mm/s, or by speed; marks move with the flow (still under
prefers-reduced-motion). Without the files the pane draws none.

## Station meters

A station's page (`src/waterway/station-3d.ts`, registry `stations/station-3d.json`) mounts the pane on the tile
store's `stations/v1/3d/<id>/` (the jobs' `station_pane.py` writes the NECOFS window, `scripts/build-station-relief.py`
the seabed), with its meter at the frame's origin, given as `place.meter`:

| Field | Effect |
| :--- | :--- |
| `orientation` | `down` (a profiler on a buoy: bins stacked below it) or `side` (a pier meter: bins along a horizontal beam at the sensor's depth) |
| `depths` / `dists` | each bin's depth below the surface (m), or its distance along the beam (m) |
| `depth`, `beam` | for `side`: the sensor's depth (m) and the beam's bearing (degrees true) |
| `bed` | optional: the depth (m) the mast's foot reaches; default the model's bed at the meter |
| `label`, `modelLabel` | the measured and model profiles' names in the legend and the labels |
| `focus` | `{ bearing, dist, el }`: the Focus button's view of the middle bin; with `view.openOnMeter` also the opening view |
| `maxAge` | seconds a record holds after its hour; past it the status line says "no record this hour" |
| `about` | the About section's "Measured" paragraph |

Measured records come in `buoy` as before. A bin with no value that hour has no arrow, and its difference row reads
"no value"; nothing is filled in. `cellsNow()` returns the hour's rows for a page table: `{ tModel, tMeas, rows:
[{ cell, depth, meas, model, layer, layerTop, layerBot }] }`, with `meas` and `model` as `[u, v]` (east and north,
m/s) or null, `layer` numbered from 1 at the surface (0 for none), and `layerTop` and `layerBot` the layer's depths
(m) or null. A page table can draw one model value across neighboring bins that share a layer.

## Tide gauges

A tide gauge's page (registry kind `level`) passes `place.level` instead of `place.meter`: `label`, `modelLabel`, `focus`
and `about` as above. The page gives the levels for each time it sets, `setLevel({ obs, pred })` (m above local mean sea
level, the seabed's zero; null for none) before `setTime(t)`:

- `obs`: a gold surface at that height across the box, and a gold line where it meets the survey (`waterline`, marching
  squares on the survey's grid, laid on the water side of the bank).
- `pred`: the predicted level's waterline alone, thinner, in the page's ink.
- The model's surface is interpolated between its hourly records to `t` (a cubic through four), so the three heights stand
  at one instant: at mid-tide the western Sound rises about 0.3 m in half an hour. The currents hold their hourly record.

The gauge measures one point, so the flat surface is not a map of the water away from it, and it outlines low ground
whether or not water reaches it. `surfaceNow()` returns the model's surface at the element holding the gauge at `t`, and
its top layer's `[u, v]` with the record they are from, or null outside the model's window. The panel's Water level menu
draws both levels, either, or neither.

## Curtains

- Eastern Sound: named lines through a point, coloured by the current toward a flood bearing (`CURTAINS` in
  `pane.js`): across The Race (a line at 19 deg through 41.2350 N, 72.0600 W, flow toward 289 deg) and along the
  Thames (337 deg through the meter). Each flood bearing is the principal axis of the model's depth-mean flow over the
  first window's hours at the line's middle element, rounded to a degree (2026-10-28 to 11-04: 289 deg at the Race,
  standard deviations 0.84 m/s along and 0.04 across; 337 deg at the meter).
- Whole Sound: the section along the Sound's axis (Throgs Neck, Execution Rocks, the western, central and eastern
  basins, The Race), each element's stretch of the line drawn at every layer, its surface and bed interpolated from
  the element's nodes, coloured by the current along the stretch, positive toward Throgs Neck (flood).

The scale is +-1.25 m/s, just above the 1.21 m/s 99th percentile of the flow through the Race section (56 elements
within 400 m of the line; its maximum 2.25 m/s); along the whole axis the 99th percentile of speed is 1.29 m/s.

## Navigation

vantagekit 0.8.3, orbit only: a drag turns the view, a right drag or two fingers pan along the ground, the wheel or a
pinch zooms (stopping 400 m from the orbit point), and the keys and a gamepad work while the view has focus. A
double-click or double-tap on the water's surface or the bed turns the view about that point (no marker is drawn
there). Changing the exaggeration keeps the orbit point on the surface or bed it was at.

With a survey seabed, land has an exaggeration of its own: a tenth of the water's until the panel's Land slider (under
Vertical exaggeration, with Water) sets it, from 1x to the water's. `getState().land` is 0 until chosen. Land is what
stands above 2.5 m MSL (`LAND_KNEE`). `place.shore` { top, bottom } (m MSL; the tide gauges, -1.5 and -3) puts the change
under water instead: land's scale above `top`, easing to the water's at `bottom`, so the bank is not drawn as a cliff.
Seabeds, model layers, profile arrows and levels all pass through `drawnZ`, so a waterline is at its true place.

## Scale

- Whole Sound: vertical exaggeration 100x by default (1 to 200), the camera steeply from the south-south-east.
- Eastern Sound: 40x by default (1 to 80; typical 40 m depths stand about 1.6 km in a 25 km box), the camera from the
  west-north-west at about 31 km, looking across the Race's line.
- Profile arrows 2,500 m per m/s.

## Caveats

- Element sides are about 160 m in the Thames and at the Race's edges and 1 to 1.5 km in open water, so the Race's
  jets and eddies are resolved only coarsely.
- The whole Sound draws only the surface layer's top face and the bed (plain gray, lighter with depth); "All layers" is
  for the eastern Sound. An hour without a section (a read that failed, filled on a later run) draws no curtain.
- Velocities are stored in steps of 2 cm/s and stop at 2.54 m/s; `mesh.json`'s `stats` gives each window's maximum.
- NECOFS bed and surface are relative to the model's own mean sea level.
- three.js (jsDelivr's `+esm` build), camera-controls and vantagekit load from jsDelivr, so a site Content Security Policy must allow cdn.jsdelivr.net.
