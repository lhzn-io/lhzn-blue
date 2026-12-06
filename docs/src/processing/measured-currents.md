# Measured currents

Two sets of measured currents sit beside the models: the OOI Pioneer Array's moored current profilers on the New
England shelf break, and NOAA's current meter at Groton on the Thames River. Both are drawn in gold, as all
measurements on the site.

(meas-pioneer)=
## OOI Pioneer Array

Source: the {ref}`Coastal Pioneer Array <ref-ooi_pioneer_nes>` of the Ocean Observatories Initiative, funded by the
U.S. National Science Foundation, read from the OOI ERDDAP server. Moored acoustic Doppler current profilers (ADCPs)
on the New England shelf break, 2013 to 2022.

(meas-pioneer-qc)=
### Quality checks

- Bins are 4 m apart on the inshore profilers and 8 m apart offshore.
- A bin is left out when it lies within reach of the echo off the surface (6% of the profiler's depth plus one bin:
  the top 8 to 12 m inshore, about 33 m offshore), when its speed is over 2.5 m/s, or when its error velocity is over
  0.15 m/s.
- The rest are averaged by the hour, centered on the hour.

(meas-pioneer-2d)=
### On the map

Ocean models compared interpolates each hour's profile to the page's depths between bins, never beyond them; no
profiler reaches the models' top layer. Under each map: that model's vector RMS difference from the moorings over the
day's hours at the chosen depth. The time series runs along the shelf (toward 260°) and across it (toward 350°).
See {ref}`Ocean models compared <om-measured>`.

(meas-pioneer-3d)=
### In 3D

- Each profiler with data in the week shown, at its own position: one gold arrow per bin, the hourly mean centered on
  the hour shown, on the measured scale (0 to 0.5 m/s). An arrow for 0.5 m/s is 10 km long. Where bins would crowd at
  the exaggeration shown, every second or fourth bin is drawn.
- **Model:** the model's u and v at each drawn layer of the element holding the mooring, on the teal tracer scale.
- **Difference:** each bin drawn less the model's band holding its depth, at the model's hour, on the rose scale.
- August 11 to 18, 2022: six of the array's ten profilers hold data. The other four records end between April and
  June 2022.

(meas-groton)=
## Groton current meter

NOAA CO-OPS New London PORTS meter nl0101, a side-looking profiler on a pier on the Thames River at Groton, 5.2 m
below the surface, in ten 4 m bins across the channel. Its plots and their methods:

- {ref}`Current against prediction and model <method-mflow>`
- {ref}`Seen from above <method-mfan>`
- {ref}`Across the channel <method-mbins>`
