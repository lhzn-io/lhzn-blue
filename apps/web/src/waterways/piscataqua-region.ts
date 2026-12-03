/** The Piscataqua Region (/piscataqua-region/): Great Bay to the Isles of Shoals. What is particular to it on its page:
 * its words, and the engine's config (waterway/page.ts, with adapters/piscataqua.ts). The stations themselves come from
 * stations/piscataqua-region.json (shared with the jobs). */
import registry from "../../../../stations/piscataqua-region.json";
import type { StationDataWaterway } from "../waterway/config";

/** The region's words: the operators as its table names them, a station's note by id (else its kind's), the Method
 * list under the stations ([term, HTML]) and the data credits. The adapter and waterways/piscataqua-page.ts read them. */
export const PISCATAQUA_WORDS: { text: Record<string, string>; method: [string, string][]; credits: string[] } = {
  text: {
    // Operators as the status table names them.
    "op:University of New Hampshire": "UNH",
    "op:NOAA CO-OPS": "NOAA",
    "op:NOAA CO-OPS (PORTS)": "NOAA PORTS",
    "op:NWS ASOS": "ASOS",
    SEAV: "Kittery, ME. NOAA CO-OPS 8419870, the only NOAA water level gauge in the estuary.",
    meter: "NOAA PORTS current meter, buoy-mounted; hourly means of its 6-minute readings.",
    airport: "NWS ASOS through the Iowa Environmental Mesonet.",
    buoys: "This year in gold, earlier years in gray (the newest darkest); a year shows where it covers half the dates.",
  },
  method: [
    ["Area", "Great Bay, Little Bay, the Piscataqua, Portsmouth Harbor and the Hampton-Seabrook estuary, out to the Isles of Shoals (42.88 to 43.20 N, 70.95 to 70.55 W)."],
    ["Buoys", 'The University of New Hampshire\'s <a href="https://data.neracoos.org/erddap/tabledap/UNH_GBB.html">Great Bay buoy</a> and <a href="https://data.neracoos.org/erddap/tabledap/UNH_CML.html">Coastal Marine Laboratory</a> station, through the NERACOOS ERDDAP. Values the operator flags suspect or failed (QARTOD) are left out; that currently includes both stations\' wind direction. Hourly means; oxygen as each station reports it (percent saturation at the buoy, micromoles per kilogram at the lab).'],
    ["Water level", 'NOAA CO-OPS <a href="https://tidesandcurrents.noaa.gov/stationhome.html?id=8419870">Seavey Island (8419870)</a>, and the Gulf of Maine Research Institute\'s Hohonu gauges and Onset\'s Hampton Harbor gauge through NERACOOS. Gauges that publish a level above MLLW are shown so; the others above NAVD88. Tide predictions from NOAA CO-OPS.'],
    ["Currents", 'The NOAA PORTS current meter at <a href="https://tidesandcurrents.noaa.gov/cdata/StationInfo?id=pm0101">Gangway Rocks (pm0101)</a>, hourly means by components of its 6-minute readings; NOAA tidal current predictions for the harbor entrance (PIR0701) and the General Sullivan Bridge (PIR0710). On the map, the NECOFS model\'s surface currents (FVCOM GOM7, top layer), University of Massachusetts Dartmouth (SMAST), hourly. Wind against tide on the map: the NECOFS current against the NECOFS waves, on the wave mesh nodes.'],
    ["Rivers", "USGS streamflow, provisional. The percentile bands are USGS's day-of-year statistics of daily mean discharge for each gauge's record."],
    ["Wind and SST", "NOAA's HRRR 10 m wind (3 km), and the satellite sea surface temperature analysis (MUR, NASA JPL), each over the region's box. Pease airport (KPSM) through the Iowa Environmental Mesonet."],
    ["Colors", "Measurements are gold, predictions blue, the model teal; the selected time is purple and now a gray dash."],
  ],
  credits: registry.credits as string[],
};

/** The region's page on the engine (waterway/page.ts, with adapters/piscataqua.ts): its config. */
export const PISCATAQUA: StationDataWaterway = {
  id: "piscataqua-region",
  name: "Piscataqua Region",
  data: "/data/v1/piscataqua-region",
  called: "the Piscataqua Region",
  operator: "UNH",
  oxygenAuthority: "", // no oxygen view: the two buoys report oxygen in different units
  forecastPage: "",
  forecasts: "hrrr", // HRRR at the stations (region-wind); no verification, GFS or per-station HRRR history
  zones: Object.keys(registry.advisories.zones),
  zonesUrl: "", // no zone outlines file for the region yet
  map: { home: [[-70.95, 42.88], [-70.55, 43.2]], near: [[-71.3, 42.7], [-70.3, 43.45]] },
  advisories: { office: "Gray, ME" },
  views: ["temp", "salinity", "tides", "currents", "comfort", "rivers", "wind"],
  fields: {
    layers: ["sst", "currents", "wind", "waves", "wat", "comfort"],
    waves: { models: ["necofs"], necofsFile: "necofs-waves.json" },
  },
  defaults: { embedStation: "GBB", outlookStation: "GBB", tideStation: "SEAV", view: "temp" },
  virtual: { box: [[-71.02, 42.78], [-70.25, 43.3]] }, // the NECOFS waves file's nodes, inside the HRRR grid file
  groups: {
    buoy: "Buoys, UNH",
    shore: "Tide and water level, NOAA and NERACOOS gauges",
    airport: "Airport, NWS weather station",
    rivers: "Rivers into the estuary, USGS stream gauges",
    turbidity: "",
    meter: "Current meter, NOAA PORTS",
    prediction: "Tidal current predictions, NOAA",
  },
  rivers: {
    at: [43.15, -70.93],
    note: (n, area) => `${n} USGS stream gauges draining ${Math.round(area).toLocaleString("en-US")} square miles into Great Bay, the Piscataqua and the Hampton-Seabrook estuary.`,
    gauges: registry.rivers.gauges.map((g) => g.id),
  },
  turbidityNote: "",
  outage: { operator: "", transcribed: "" },
  collect: {
    credit: "Long Horizon Observatory · longhorizon.blue · CC BY-NC 4.0 · data: UNH via NERACOOS, GMRI, NOAA, USGS, NWS, NECOFS/UMASSD, NASA; map © OpenStreetMap contributors",
    mailTo: "hello@longhorizon.blue",
  },
  stationPages: {
    views: { buoy: ["temp", "salinity", "wind"], shore: ["tides", "temp", "wind"], airport: ["wind"], meter: ["tides"], prediction: ["tides"] },
    chips: ["buoy"],
    menu: [
      { title: "Tide and water level", kinds: ["shore"] },
      { title: "Currents", kinds: ["meter", "prediction"] },
      { title: "Weather", kinds: ["airport"] },
    ],
  },
};
