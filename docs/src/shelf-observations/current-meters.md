# Current meters

The Current meters view of [Shelf observations](index.md) holds every current meter and buoy current profiler in the
area with a public record, reporting or stopped, and each one's hourly currents by depth. Link:
[longhorizon.blue/northeast-shelf/observations/?view=meters](https://longhorizon.blue/northeast-shelf/observations/?view=meters).

(meters-sources)=
## Sources

- **NOAA CO-OPS** ([tidesandcurrents.noaa.gov](https://tidesandcurrents.noaa.gov/)): PORTS meters, live and retired,
  and its current surveys; each bin from 1999.
- **NERACOOS** ([NERACOOS ERDDAP](https://data.neracoos.org/erddap/)): the NERACOOS buoys' profilers and 2 m current
  meters, and the South Fork, Sunrise, Empire and Coastal Virginia Offshore Wind metocean buoys.
- **CDIP** ([CDIP THREDDS](https://thredds.cdip.ucsd.edu/)): the acoustic current meter in the hull of CDIP's wave
  buoys, about 1 m down.
- **NDBC** ([ndbc.noaa.gov](https://www.ndbc.noaa.gov/)): NDBC's own buoy profilers, 2003 to 2013.
- **OOI** ([OOI ERDDAP](https://erddap.dataexplorer.oceanobservatories.org/erddap/)): the Coastal Pioneer Array's
  profilers and single-point meters.
- **Left out:** moving profilers (OOI surface-piercing and wire-following), and copies of a record served elsewhere.

The station list is built from each operator's own metadata.

(meters-processing)=
## Processing

- **Screening:** readings each operator flags bad, and speeds over 4 m/s, are left out. CDIP: primary flag 1 (good)
  only. OOI profilers: the bins within reach of the echo off the surface are left out, as in
  [Measured currents](../processing/measured-currents.md).
- **Axis:** each reading is split along the station's axis and across it (positive 90° clockwise of the axis). The axis
  is the flood direction where the operator states one (CO-OPS), else true north; then along is the northward part and
  across the eastward part.
- **Hourly means:** each part is averaged per bin over the hour it starts in, in knots.
- **Gaps:** a missing hour stays blank; no hour is filled.
- **Polling:** a station whose newest record is younger than 30 days when the station list is built counts as
  reporting, and is polled hourly. The rest are read once.
- **Requests:** one at a time per server, at least 1 s apart, at most one month per request (CO-OPS: one bin per
  request).

(meters-states)=
## Reporting, down and stopped

Reporting
: Listed by its operator as active, with a reading within 72 hours of the station list's time. Gold.

Down
: Listed by its operator as active, with no reading for over 72 hours: a problem upstream, which the operator may yet
  fix. Magenta, the site's color for a data problem. The open station says since when, and its window is the last 30
  days of its record.

Stopped
: No longer listed by its operator. A gray ring.

The 72 hours allow for buoys that send their data a few times a day. They count from the station list's time, not the
reader's clock, so a late list does not mark every station down.

(meters-layout)=
## Layout

Map
: One dot per station: gold where it reports, magenta where it is down, a gray ring where it has stopped. An ink ring
  marks the open station. The map's Key, folded at its lower left, repeats these.

List, under the map
: One line per station, with tabs for the reporting, down and stopped stations. By default only the stations in the
  map's view are listed; panning or zooming the map updates the list. Columns: station, source, depths, record, and
  the newest hourly mean (reporting), the time since the last reading (down) or the project (stopped). A row or a dot
  opens its station beside the map.

Stations menu
: In this view the page's Stations menu lists current meters, not buoys: the open station's six nearest, then the
  reporting and the down stations. The open station names the menu.

Beside the map, no station open
: The stations per source, and the coverage strip: stations holding readings per month, by source. A drag across
  months (or a click on one) keeps only the stations with readings in them, on the map and in the list.

Beside the map, a station open
: Its bar, its record and its figures (below).

Below
: A fold-out with one row per station, month by month; a click opens that station at that month's year.

On a narrow screen the map, the list and the open station stack.

(meters-station)=
## An open station

The bar over the station holds All stations, the full station view (or Back to the map), and four icons: a chain that
copies the view's link, an arrow out to the operator's record, a download arrow for the CSV, and an (i) with the
station's operator, project, position, depths and record, and a short guide to the plots.

Record by month
: Hours holding a reading in each month of the station's record. A click on a month opens its year.

Window
: The last 30 days (of the record, for a stopped station), or a year, on the record's line. A station with more than
  four years offers its years in a menu.

Zoom and readout
: Ctrl + scroll on a plot (or a trackpad pinch) zooms the plots about the pointer, down to 12 hours; a drag pans
  the zoomed hours and a double-click returns to the whole window. Zoomed, the window's line names the hours drawn;
  a click there also returns to the whole window. With the pointer on a plot, a tooltip gives that hour's readings,
  and a rule marks the hour on each plot. The table and the CSV follow the hours drawn. The view has no time bar: the
  window and the zoom set its time.

Speed by depth
: Hourly mean speed at each depth, on the tempo scale. Blank where there is no reading.

Current along the axis
: The hourly mean along the station's axis at one depth, gold. A second depth can be drawn beside it, gray, for
  comparison.

Each depth over the hours drawn
: Hours with a reading; median and 99th percentile speed (kt); and turns, the share of consecutive hours whose
  direction changes by more than 90°.

Nearest meters
: The four nearest stations, with their distance and record.

CSV
: The hours drawn, one row per hour and bin holding a reading: `time_utc,bin,depth_m,along_kt,across_kt`, hourly
  means in knots, the axis named in the header line.

(meters-shading)=
### Shaded depths

A depth is shaded in the table when it is far from the station's other depths in both speed and turns over the
window:

- its 99th percentile speed is more than 3 times the median of the other depths' 99th percentiles, and
- its share of turns is more than twice the median of the other depths' shares.

The depth needs at least 24 hours with a reading, and at least two other depths need more than 24. Shading marks a
depth only: its readings are still drawn and downloaded as the operator published them.

(meters-full)=
## Full station view

"Full station view" puts the open station across the page. The masthead and the browser tab name the station, as a
station's own page does. The map becomes a locator beside it, centered on the station, and the list is hidden. "Back
to the map" returns to the layout above.

The full view adds the current along the axis at each depth as small multiples:

- Up to 12 depths; a station with more is drawn at 12 depths evenly spaced from the shallowest to the deepest.
- One scale for all strips: the largest 99th percentile of the along-axis current among the depths that are not
  shaded, at least ±0.2 kt.
- Readings beyond the scale, usually those of a shaded depth, are drawn at the strip's edge, and the caption says so.

(meters-links)=
## Links

The view's address holds its state, so a link reopens it:

- `view=meters`: the Current meters view.
- `months=YYYYMM-YYYYMM`: the months chosen on the coverage strip.
- `meter=<id>`: the open station, for example `meter=neracoos-a01`.
- `full=1`: the full station view.
- `window=YYYY` or `window=recent`: the window, where it is not the one the station opens on.
- `span=YYYYMMDDTHHZ-YYYYMMDDTHHZ`: the hours zoomed into, in UTC. A link with a span and no window opens the year
  the span starts in, unless the last 30 days still reach back to it.

A station's full view has its own address, `/northeast-shelf/observations/meters/<id>/`, for example
`/northeast-shelf/observations/meters/coops-n03020/`; the path stands in for `view`, `meter` and `full`.

These choices replace the address rather than adding history entries, as the page's other choices do.
