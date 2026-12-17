/** The Northeast Shelf's observations page (/northeast-shelf/observations/): the offshore buoys from Cape Hatteras to
 * the eastern Gulf of Maine, and the bottom temperatures fishing gear and gliders report. What is particular to it on
 * its page: its words, and the engine's config (waterway/page.ts, with adapters/northeast-shelf.ts). The stations come
 * from stations/northeast-shelf.json (shared with the jobs). */
import registry from "../../../../stations/northeast-shelf.json";
import type { StationDataWaterway } from "../waterway/config";

/** The page's words: the operators as its table names them, the Method list ([term, HTML]) and the data credits. */
export const SHELF_WORDS: { text: Record<string, string>; method: [string, string][]; credits: string[] } = {
  text: {
    "op:NOAA NDBC": "NDBC",
    "op:NOAA CBIBS": "CBIBS",
    buoy: "Reported through NOAA's National Data Buoy Center. Water temperature from the hull sensor, about 1 m down; wind at the buoy's anemometer height, as NDBC publishes it.",
  },
  method: [
    ["Area", "The Northeast U.S. Shelf from Cape Hatteras to the eastern Gulf of Maine, with the whole of the Chesapeake Bay and the Bay of Fundy (35.0 to 46.0 N, 77.5 to 63.0 W)."],
    ["Buoys", 'Hourly means from NOAA National Data Buoy Center files, for NDBC\'s buoys and its partners\', after range and spike tests on water temperature; hours without a reading are gaps. <a href="/docs/shelf-observations/#shelf-buoys">Sources and processing</a>.'],
    ["Bottom", 'Bottom temperatures from fishing gear and gliders on CFRF\'s ondeckdata ERDDAP, one record per source, site and day. <a href="/docs/shelf-observations/#shelf-bottom">Sources, overlaps and delay</a>.'],
    ["Surface", 'The satellite\'s night sea surface temperature (NOAA/NESDIS STAR ACSPO) beside each bottom record, on its UTC day; none where cloud hid the sea. <a href="/docs/shelf-observations/#shelf-surface">Method</a>.'],
    ["Current meters", 'Every current meter and buoy current profiler in the area with a public record (NOAA CO-OPS, NERACOOS, CDIP, NDBC, OOI): hourly means by depth, along each station\'s axis and across it; a missing hour stays blank. <a href="/docs/shelf-observations/current-meters/">Sources, processing and the view</a>.'],
    ["Wind forecast", "NOAA's HRRR at each buoy, for the outlook and the next 48 hours."],
    ["Map layers", 'Model forecasts on each model\'s own cells: DOPPIO surface currents, GFS wind and GFS-Wave waves in the Wind &amp; waves view; MUR sea surface temperature in the Temp view. <a href="/docs/shelf-observations/#shelf-layers">Models and grids</a>.'],
    ["Colors", 'Measurements are gold and forecasts teal. Currents on the tempo scale, wind and waves on the site\'s wind scale, temperature on the thermal scale. <a href="/docs/shelf-observations/#shelf-colors">All colors</a>.'],
  ],
  credits: [...(registry.credits as string[]), "Satellite SST beside the bottom temperatures: NOAA/NESDIS STAR (ACSPO L3S-LEO), from NOAA CoastWatch and NASA PO.DAAC"],
};

/** The page on the engine: its config. */
export const NORTHEAST_SHELF: StationDataWaterway = {
  id: "northeast-shelf/observations",
  name: "Northeast Shelf",
  data: "/data/v1/northeast-shelf",
  called: "the Northeast Shelf",
  operator: "NDBC",
  oxygenAuthority: "",
  forecastPage: "",
  forecasts: "hrrr", // HRRR at the buoys (region-wind); no verification, GFS or per-station HRRR history
  zones: [],
  zonesUrl: "",
  map: { home: [[-77.6, 34.8], [-63.0, 46.0]], near: [[-79, 33.5], [-62, 47]] },
  advisories: { office: "" },
  views: ["temp", "wind", "bottom", "meters"],
  names: "/northeast-shelf/names.geojson", // the same gazetteer as the ocean-models page
  isobaths: "/northeast-shelf/isobaths.geojson",
  // A page per buoy (/northeast-shelf/observations/ndbc-44008/): this year's water temperature against the last, and
  // the wind; the buoys in the place menu, not as links of their own (there are 28).
  stationPages: { views: { buoy: ["temp", "wind"] }, chips: [], menu: [{ title: "Buoys", kinds: ["buoy"] }] },
  // DOPPIO currents, GFS wind, GFS-Wave waves and MUR SST from the shelf tile store (waterway/shelf-fields.ts); no NWPS or NECOFS waves.
  fields: { layers: ["waves", "wind", "currents", "sst"], waves: { models: [], necofsFile: "" }, source: "shelf", labels: { waves: "Waves (GFS-Wave)", wind: "Wind (GFS)", currents: "Surface currents (DOPPIO)" } },
  defaults: { embedStation: "NDBC-44008", outlookStation: "NDBC-44008", tideStation: "", view: "temp" },
  groups: {
    buoy: "Buoys, NDBC and partners",
    shore: "",
    airport: "",
    rivers: "",
    turbidity: "",
  },
  rivers: { at: [40, -70], note: () => "" },
  turbidityNote: "",
  outage: { operator: "", transcribed: "" },
  collect: {
    credit: "Long Horizon Observatory · longhorizon.blue · CC BY-NC 4.0 · data: NOAA NDBC and partners, NOAA CO-OPS, NERACOOS, CDIP, OOI, CFRF ondeckdata (FIShBOT, eMOLT, MCFAS, Maine DMR, IOOS gliders), NOAA HRRR, GFS and GFS-Wave, DOPPIO (Rutgers, MARACOOS), NASA JPL MUR SST, NOAA ETOPO 2022; map © OpenStreetMap contributors",
    mailTo: "hello@longhorizon.blue",
  },
};
