# Ocean models compared

[Ocean models compared](https://longhorizon.blue/northeast-shelf/ocean-models/) sets two ocean models of the
Northeast U.S. Shelf side by side, each on its own grid. The other pages in this section cover the
[3D views](3d.md) and the [model seabeds against the survey](seabed.md); the moorings are under Data, in
[Measured currents](../processing/measured-currents.md). The shelf's wind models: [Wind models compared](../wind-models/index.md).

Sources: NECOFS/UMASSD (FVCOM GOM7, UMass Dartmouth School for Marine Science and Technology); DOPPIO (ROMS, Rutgers
University, for MARACOOS); OOI Coastal Pioneer Array (U.S. National Science Foundation); NOAA/NESDIS STAR ACSPO sea
surface temperature, from NOAA CoastWatch and NASA PO.DAAC. Full list: [Where the data come from](../sources.md).

(om-models)=
## The models

- **NECOFS:** FVCOM on the GOM7 triangular mesh, elements 80 m to 37 km across, 45 sigma layers
  ({ref}`Chen et al., 2006 <ref-chen2006fvcom>`; {ref}`NECOFS <ref-necofs_thredds>`).
- **DOPPIO:** ROMS on a 7 km curvilinear grid, 40 s-levels ({ref}`López et al., 2020 <ref-lopez2020doppio>`;
  {ref}`Shchepetkin and McWilliams, 2005 <ref-shchepetkin2005roms>`).
- Each model is drawn on its own grid; nothing is regridded. Area: DOPPIO's water cells and the NECOFS elements
  centered in them.

(om-values)=
## Values

- **Surface:** each model's top layer. **Depth:** a fixed depth below the surface, interpolated between the model's
  own layers; cells shallower than that depth are left out.
- **Fields:** current speed, temperature (°C) and salinity (practical salinity scale, no unit). A NECOFS element takes
  the mean of its three nodes.
- **Readout:** a hover or tap gives a cell's values on both maps, its center, and the model's depth there. The depth
  maps and cell readouts follow 3DSeaVizKit ({ref}`Gao et al., 2027 <ref-gao2027seavizkit>`), kept on each model's
  own grid.

(om-direction)=
## Direction

- **Streamlines:** evenly spaced on screen ({ref}`Jobard and Lefer, 1997 <ref-jobard1997evenly>`), traced through
  each model's own cells, with marks evenly spaced in travel time, so they close up where the current is slow. They
  stop at the edge of the model's water. Method: [Drawing flow and waves](../layers/drawing-flow.md).
- **Animate:** the marks move at the flow's speed; 1 m/s crosses the map in 20 s. Off by default for a reader who
  asks for reduced motion.
- **Arrows**, if chosen: one per cell, fixed length.
- **Gray lines:** each model's own depth contours, 100 to 3000 m (50 m apart from zoom 7).
- The lines show the flow at one hour, not where the water goes over the following hours.

(om-zoom)=
## Zoom

Below map zoom 7, NECOFS is the area-weighted mean of its elements in each DOPPIO cell; offshore, where its elements
are larger than a cell, the elements themselves. Its streamlines start at zoom 7. From zoom 7, its own elements in
view.

(om-colors)=
## Color scales

Scales are fixed: a color means one value every day.

| Field | Scale |
| :--- | :--- |
| Current speed | the site's currents scale: cmocean tempo, logarithmic |
| Temperature | 0 to 30 °C, cmocean thermal |
| Salinity | 29 to 37, cmocean haline |
| Model minus satellite | -3 to +3 °C, teal through pale butter to plum; seven one-degree steps, or blended |

cmocean: {ref}`Thyng et al., 2016 <ref-thyng2016cmocean>`. Show: color, streamlines, arrows, grid (cell outlines) and
depth lines, each on or off on both maps; with the color off, the two grids and their depths compare alone.

(om-time)=
## Time

- **Latest forecast:** every 2 hours, from 24 hours before the latest daily run to 72 hours after (DOPPIO: about
  48 hours).
- **Past days:** hourly, by UTC day, up to 7 at a time. At depth from 2026-11-20, the first day the daily run archived
  them; at the surface from each model's archive: NECOFS's {ref}`hindcast and GOM7 archive <ref-necofs_archive>`,
  DOPPIO's {ref}`reanalysis <ref-wilkin2022doppio>` (to 2024) and forecast history.
- The address holds the period, hour and map area, so a copied link opens the same view.

(om-measured)=
## Measured currents

On some past days the map shows the OOI Pioneer Array's moorings on the New England shelf break (2013 to 2022): gold
rings filled by measured speed on the currents scale, with a gold arrow for the direction.

- Hour means at the page's depths, interpolated between the profiler's bins and never beyond them. No profiler
  reaches the models' top layer.
- Under each map: that model's vector RMS difference from the moorings over the day's hours at the chosen depth, from
  the cells the map draws.
- A click on a mooring opens its time series under the maps: the current along the shelf (toward 260°) and across it
  (toward 350°, onshore), measured and both models, hourly over the days shown.
- Period menu: Pioneer moorings, Aug 2022.

Quality checks: {ref}`Measured currents <meas-pioneer-qc>`.

(om-satellite)=
## Satellite sea surface temperature

On past days, the field "vs satellite SST" sets each model's surface temperature against the night's ACSPO L3S-LEO
sea surface temperature ({ref}`NOAA/NESDIS STAR <ref-acspo_l3s_leo>`, from NOAA CoastWatch; nights more than a year
old from {ref}`NASA PO.DAAC's archive <ref-acspo_l3s_leo_podaac>` of the same product).

- Night passes of two polar orbits, 2 km, clear-sky pixels only. A cell with no clear pixel gets a flat gray cloud tint.
- Each pixel is compared with the model hour nearest its own time, then averaged in the model cell holding it
  (DOPPIO's nearest cell; NECOFS's triangle). A NECOFS element smaller than a pixel takes the pixel it lies in.
- Color: model minus satellite, teal where the model is cooler, plum where it is warmer, -3 to +3 °C. Seven flat
  classes by default, the zero from -0.5 to +0.5 °C; **Steps** (in Show) off blends between them. Under each
  map: the mean and RMS of the difference over the night's clear pixels.
- DOPPIO assimilates satellite SST, so its fit is not an independent test.

(om-satellite-nights)=
### Cloud and missing nights

Cloud and missing data look different on the page:

| State | Strip bar | Maps | Note |
| :--- | :--- | :--- | :--- |
| Clear night | tall bar | colored cells, some cloud tint | none |
| Mostly cloud: under 40% of the shelf's water clear | short bar | mostly cloud tint | "Mostly cloud", with the clear share |
| No satellite night on file | x at the baseline, data-problem color | no cells; label "missing data, not cloud" | none |
| Newest day, night not processed yet | baseline only | no cells; label "not in yet" | none |

- **Strip:** "Clear sky by night", one bar per archived day within 7 days of the day shown. Bar height: the night's
  clear pixels as a share of the shelf's water pixels. Hairline: 40%. A click opens that day.
- **Clear share:** over the whole satellite box, not the map's view; a clear night can still be cloudy in view.
- **Record:** nights are held from 2025-12-05, and for some earlier days only. Earlier days without one show as
  missing.
- The satellite reads the top millimeter or so (subskin); the models' top layer is 1 to 5 m thick. At night the two
  differ by about 0.1 to 0.2 °C.

## Limits

Model output, updated daily, with measured currents on some past days; not for navigation. The area overlaps the
{ref}`NES-LTER <ref-neslter>` site; the page is not affiliated with it.
