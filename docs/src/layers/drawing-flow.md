# Drawing flow and waves

The currents layer draws streamlines with streamlets; the waves layer draws crests. Both replace a grid of arrows.
Evenly spaced lines with head-heavy marks show flow direction better than gridded arrows, and the best spacing is a
fixed screen distance ({ref}`Ware, Kelley and Pilar, 2014 <ref-ware2014improving>`;
{ref}`Laidlaw et al., 2005 <ref-laidlaw2005comparing>`). The map key's "lines | arrows" switch restores the arrows.

## Streamlines (currents)

- Lines follow the NECOFS triangles, or grid cells split into triangle pairs. Each line takes the value of the cell
  it is in, so it turns at the cells' edges and shows the model's own resolution. A line stops at the model's water
  edge.
- "Smoothed" interpolates instead: node values average the adjacent cells, and values inside a triangle are linear. The
  lines then bend between cells more finely than the model resolves.
- Currents files written before 2026-12-27 hold each component in steps of 2 cm/s or more (5 cm/s where a file reaches
  the Gulf Stream). A 2 cm/s step turns a 5 cm/s current by up to 16 degrees, so their lines stay smoothed. Later
  files use steps one twentieth of that: 0.1 to 0.25 cm/s.
- Lines are placed by the {ref}`Jobard and Lefer (1997) <ref-jobard1997evenly>` method, 44 px apart, or as close as
  22 px where model cells are smaller on screen. Denser lines indicate a finer mesh.
- Streamlets sit at even travel-time intervals, so they bunch where flow is slow. Animated, they move at flow speed
  times one common factor: 1 m/s crosses the view in 20 s.
- Lines show the flow at the selected hour, not a water parcel's path over the tide.

(lines-3d)=
## Streamlines in 3D

The [3D views](../ocean-models/3d.md) of the shelf trace long lines through each model's own cells at the record
shown, with its vertical velocity w (NECOFS: FVCOM's `ww`; DOPPIO: ROMS's w at the layer centers).

- **Seeds** at 15, 50 and 85% of the depth, kept evenly spaced in plan view by the same
  {ref}`Jobard and Lefer (1997) <ref-jobard1997evenly>` method as the maps: about a thirtieth of the box's width
  apart at one seed depth, a twentieth with all three.
- **Growth:** a line grows both ways from its seed until it comes within half that spacing of another line at its
  seed depth, leaves the box, meets horizontal flow below 0.5 cm/s, or reaches the box's diagonal in length.
- **Steps:** a third of the local cell's size (100 to 800 m), at most an hour of travel each.
- **Interpolation:** u, v and w are averaged to the cells' corners and interpolated linearly inside each triangle, so
  a line runs on across cell edges; in depth, linearly between the centers of the layers drawn. A line keeps 1 m
  inside the water.
- **Color:** by w, blue down and brown up, on a square-root scale to full color at 1 mm/s; or by speed.
- **Streamlets** move along the lines at the flow's own speed, 30 minutes of travel per second, evenly spaced in
  travel time (three line spacings apart at the lines' median speed). Each is a head at full opacity with a tail a
  third of the gap long. Between streamlets a line is drawn at the Line opacity set under each view's Adjust (0.3 by
  default). On the dark ground the lines add light, so they brighten where they bunch. A new record's lines fade in
  over half a second.
- A line's slope on screen is the vertical exaggeration times its true slope.

(lines-plane)=
## Lines in a plane

With Model cells on Levels or Depth, the lines are traced in the plane shown instead: the band's top face, or the
depth plane, which ends at the model's bed. They follow u and v alone, from one set of seeds, and are colored by w
there. Full 3D lines go with Volume.

Both kinds show the flow at one instant, not where the water goes over the following hours; w changes faster than u
and v.

## Crests (waves)

- Crest lines run across the travel direction, with a short tick on the downwave side. They follow the NWPS cells
  and skip land cells.
- Crest spacing does not represent wavelength; a 4 s wave is about 25 m long. Animated crests move at one fixed
  rate, not wave speed.
- The key's "height | period" switch shades cells by significant height or peak period (0 to 14 s). "wind" adds HRRR
  10 m wind as light streamlines.

## Measurements in gold

Gold marks measurements. Each LISICOS wave buoy appears as a gold ring, filled with its latest significant height or
dominant period on the map's scale, and empty for future hours. The buoys report no direction, so rings carry no
crest. HF radar currents are gold; model currents run sage, teal, navy.

## Color scales

Current speed uses cmocean tempo ({ref}`Thyng et al., 2016 <ref-thyng2016cmocean>`) on a logarithmic axis; faster
water is darker, and the dark theme reverses the ramp. Scales are fixed: a color means one value every day.
