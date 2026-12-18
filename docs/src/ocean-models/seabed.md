# Model seabeds against the survey

A model's seabed is the depth its grid holds, smoothed to what its cells resolve. The shelf pages draw each model's
seabed against a survey: in the seabed section of both pages, and as a surface in the 3D views.

Sources: NOAA NCEI (survey); NECOFS/UMASSD (FVCOM GOM7, UMass Dartmouth School for Marine Science and Technology);
DOPPIO (ROMS, Rutgers University, for MARACOOS).

(seabed-survey)=
## Survey

- The NOAA NCEI {ref}`Coastal Relief Model <ref-ncei_crm>` mosaic (3 arc-second and finer, US coastal waters)
  wherever it has values; elsewhere the NCEI DEM Global Mosaic: {ref}`ETOPO 2022 <ref-ncei_etopo2022>` at
  15 arc-seconds, with NCEI's coastal DEMs where they exist. Read once per file from NCEI's DEM mosaic image services.
- Seabed section: a 90 m grid around Veatch Canyon and the Pioneer Array, 1 km elsewhere. 3D views: resampled to
  150 m, shaded by depth.
- Datums: the survey's depths are relative to its own datum, close to mean sea level offshore; each model's to its
  own mean sea level.

(seabed-necofs)=
## NECOFS

The depth at each mesh node, linear within each triangle: a faceted bed. The section draws its 45 sigma layers at
rest on request.

(seabed-doppio)=
## DOPPIO

ROMS gives each 7 km cell one depth, at its center; between centers it takes the means of the neighbors' depths, so
its bed is continuous. The 3D views draw the bed as the model computes it: each cell is four facets meeting at its
center, with the surrounding cells' mean depth at each corner. Its layers, and the cells drawn above them, follow the
same corners. The section draws every fourth of its 40 s-levels at rest on request.

(seabed-difference)=
## Model minus survey

Teal where the model's seabed is shallower than the survey, plum where it is deeper. In the 3D view the
difference is drawn in classes of 50 m, with a pale zero class for differences under 25 m.

- **3D, Seabed: Both:** the model's bed colored by its depth minus the survey's under each element, full color at
  200 m. Seabed: Model draws the model's bed alone, in gray on the survey's depth shading.
- **Section:** the fill between each model's bed and the survey, in the same colors. Under the plot: the median and
  the 5 to 95% range of each model's difference along the line.

(seabed-section)=
## Seabed section

- **Ocean models compared:** a click on a map (on a phone, the readout's Seabed section button) draws the seabed along
  a 60 km line through the point, across the depth contours, deeper water on the right.
- **Ocean models in 3D:** the opening line runs through the box's center, down the survey seabed's mean slope. Cut a
  section draws a new line across either view; its ends and middle then drag. The page's address keeps the line.
- Depths are positive down. Depth may be stretched to fit the plot; the plot says by how much.

## Limits

The models' seabeds are model inputs, not surveys; the survey is a compilation of soundings. Neither is for
navigation.
