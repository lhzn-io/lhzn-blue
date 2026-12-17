# Shelf observations

[Shelf observations](https://longhorizon.blue/northeast-shelf/observations/) gathers the hourly observations on the
Northeast U.S. Shelf: buoys, bottom temperatures from fishing gear and gliders, and the current meters. The
[current meters](current-meters.md) have a page of their own. The shelf's models are compared on their own pages:
[Ocean models compared](../ocean-models/index.md) and [Wind models compared](../wind-models/index.md).

(shelf-area)=
## Area

The Northeast U.S. Shelf from Cape Hatteras to the eastern Gulf of Maine, with the whole of the Chesapeake Bay and the
Bay of Fundy: 35.0 to 46.0 N, 77.5 to 63.0 W.

(shelf-views)=
## Views

Temp
: Water temperature at the buoys, the last 30 days and the last two years, over MUR sea surface temperature.

Wind & waves
: Wind and waves at the buoys, with HRRR's wind forecast at each, over the model layers.

Bottom
: Bottom temperatures from fishing gear and gliders over the last 30 days, how long each record took to arrive, and
  each site's newest temperature on one fixed scale.

Current meters
: Every current meter and buoy current profiler in the area, reporting or stopped, with each one's hourly currents by
  depth. See [Current meters](current-meters.md).

(shelf-buoys)=
## Buoys

- **Source:** NOAA National Data Buoy Center real-time files ([ndbc.noaa.gov](https://www.ndbc.noaa.gov/)), for
  NDBC's own buoys and those of NERACOOS, CDIP, NOAA's Chesapeake Bay Interpretive Buoy System (CBIBS), the U.S. Navy,
  the University of New Hampshire, the U.S. Army Corps of Engineers and the UNC Coastal Studies Institute.
- **Values:** water temperature from the hull sensor, about 1 m down; wind at the buoy's anemometer height, as NDBC
  publishes it.
- **Processing:** hourly means of the reported values after a range test and a spike test on water temperature
  ([From readings to hourly series](../processing/observations.md)).
- **Span:** the last 30 days, and water temperature for the last two years. Before the real-time file's 45 days, the
  record comes from NDBC's monthly and yearly files, through the same tests.
- A buoy's record starts where NDBC's does; hours without a reading are gaps.
- **Wind forecast:** NOAA's HRRR at each buoy, for the outlook and the next 48 hours.

(shelf-bottom)=
## Bottom temperatures

- **Source:** CFRF's [ondeckdata ERDDAP](https://erddap.ondeckdata.com/erddap/): the FIShBOT daily grid, fixed gear,
  demersal gliders, mobile-gear casts and the Shelf Research Fleet's CTD casts.
- **Records:** one per source, site and day; casts reduced to their deepest 2 dbar.
- **Overlap:** FIShBOT already includes the CFRF fixed gear and the Rutgers gliders. Its counts are shown beside
  theirs, never added to them.
- **Delay:** the time between a record's newest reading and the first run of the page's job (every 3 hours) that held
  it. The server keeps observation times only.

(shelf-surface)=
### Surface beside the bottom

In the Bottom view's Temperature mode, each bottom record sits beside the satellite's night sea surface temperature on
the record's UTC day.

- **Source:** NOAA/NESDIS STAR ACSPO L3S-LEO: the night passes of the mid-morning and afternoon orbits, 0.02 degree
  pixels, clear sky only, from NOAA CoastWatch and NASA PO.DAAC.
- **Cells:** as [Ocean models compared](../ocean-models/index.md) holds it, the mean of the clear pixels in each of
  DOPPIO's 7 km water cells. A record takes the cell whose center is nearest, within 0.05 degrees.
- The skin of the water at night, up to a day apart from the bottom record.
- No value where cloud hid the sea or the night is not archived (archive from November 16, 2026); never a value
  borrowed from another day or cell.
- **Difference:** surface minus bottom on a fixed scale, -6 to +6 °C.

(shelf-layers)=
## Map layers

Model forecasts on each model's own cells; nothing is regridded.

Wind & waves view
: Surface currents from DOPPIO (ROMS, Rutgers University Ocean Modeling Group for MARACOOS) on its 7 km cells, every
  2 hours. 10 m wind from NOAA's GFS on its 0.25 degree cells, hourly. Significant wave height, primary direction and
  mean period from NOAA's GFS-Wave (WAVEWATCH III) on its 0.16 degree cells, hourly.

Temp view
: Sea surface temperature from NASA JPL's MUR analysis (via NASA PO.DAAC) on its 0.01 degree pixels, daily for the
  last two years (earlier days by the time bar's date field). Kept to the sea by NOAA's ETOPO 2022 elevation, since
  MUR also gives values over islands.

NECOFS's currents on its own triangles are on [Ocean models compared](../ocean-models/index.md).

(shelf-colors)=
## Colors

- Measurements are gold and forecasts teal. In the Bottom view each source has its own color.
- Current meters view: reporting stations are gold dots and stopped ones gray rings; speed by depth is on the tempo
  scale.
- On the map: currents on the tempo scale (pale to dark with speed), wind and waves on the site's wind scale, sea
  surface temperature on the thermal scale.
- The selected time is purple and now a gray dash.
