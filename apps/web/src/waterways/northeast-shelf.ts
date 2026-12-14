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
    ["Buoys", 'NOAA National Data Buoy Center real-time files (<a href="https://www.ndbc.noaa.gov/">ndbc.noaa.gov</a>), for NDBC\'s own buoys and those of NERACOOS, CDIP, NOAA\'s Chesapeake Bay Interpretive Buoy System (CBIBS), the U.S. Navy, the University of New Hampshire, the U.S. Army Corps of Engineers and the UNC Coastal Studies Institute. Hourly means of the reported values after a range test and a spike test on water temperature; the last 30 days, and water temperature for the last two years (before the real-time file\'s 45 days, from NDBC\'s monthly and yearly files, through the same tests). A buoy\'s record starts where NDBC\'s does; hours without a reading are gaps.'],
    ["Bottom", 'Bottom temperatures from fishing gear and gliders on CFRF\'s <a href="https://erddap.ondeckdata.com/erddap/">ondeckdata ERDDAP</a>: the FIShBOT daily grid, fixed gear, demersal gliders, mobile-gear casts and the Shelf Research Fleet\'s CTD casts. One record per source, site and day; casts reduced to their deepest 2 dbar. FIShBOT already includes the CFRF fixed gear and the Rutgers gliders: its counts are shown beside theirs, never added to them. Delay: the time between a record\'s newest reading and the first run of this page\'s job (every 3 hours) that held it; the server keeps observation times only.'],
    ["Surface", "Beside the bottom temperatures (the Bottom view's Temperature mode): the satellite's night sea surface temperature on the record's UTC day, NOAA/NESDIS STAR ACSPO L3S-LEO (the night passes of the mid-morning and afternoon orbits, 0.02 degree pixels, clear sky only), as the <a href=\"/northeast-shelf/ocean-models/\">ocean-models page</a> holds it: the mean of the clear pixels in each of DOPPIO's 7 km water cells. A record takes the cell whose center is nearest, within 0.05 degrees. The skin of the water at night, up to a day apart from the bottom record; no value where cloud hid the sea or the night is not archived (archive from November 16, 2026), never a value borrowed from another day or cell. Surface minus bottom on a fixed scale, &minus;6 to +6 &deg;C."],
    ["Current meters", 'Every current meter and buoy current profiler in the area with a public record, reporting or stopped: NOAA CO-OPS PORTS meters and current surveys (<a href="https://tidesandcurrents.noaa.gov/">tidesandcurrents.noaa.gov</a>, each bin from 1999); the NERACOOS buoys\' profilers and 2 m meters and the South Fork, Sunrise, Empire and Coastal Virginia Offshore Wind buoys (<a href="https://data.neracoos.org/erddap/">NERACOOS ERDDAP</a>); the hull current meter of the CDIP wave buoys, about 1 m down (<a href="https://thredds.cdip.ucsd.edu/">CDIP THREDDS</a>); NDBC\'s own buoy profilers, 2003 to 2013; and the OOI Coastal Pioneer Array\'s profilers and single-point meters (<a href="https://erddap.dataexplorer.oceanobservatories.org/erddap/">OOI ERDDAP</a>). Readings each operator flags bad, and speeds over 4 m/s, are left out; the rest are averaged per hour and depth and split along the station\'s axis (the flood direction CO-OPS gives each meter, true north for the others) and across it. The live stations are polled hourly. A missing hour stays blank: no gap is filled. Left out: moving profilers (OOI surface-piercing and wire-following), and copies of a record served elsewhere.'],
    ["Wind forecast", "NOAA's HRRR at each buoy, for the outlook and the next 48 hours."],
    ["Map layers", 'Model forecasts on each model\'s own cells, under the buoys in the Wind &amp; waves view: surface currents from DOPPIO (ROMS, Rutgers University Ocean Modeling Group for MARACOOS) on its 7 km cells, every 2 hours; 10 m wind from NOAA\'s GFS on its 0.25 degree cells, hourly; significant wave height, primary direction and mean period from NOAA\'s GFS-Wave (WAVEWATCH III) on its 0.16 degree cells, hourly. In the Temp view, sea surface temperature from NASA JPL\'s MUR analysis (via NOAA CoastWatch) on its 0.01 degree pixels, daily for the last two years (earlier days by the time bar\'s date field), kept to the sea by NOAA\'s ETOPO 2022 elevation (MUR also gives values over islands). Nothing is regridded. NECOFS\'s currents on its own triangles are on the <a href="/northeast-shelf/ocean-models/">ocean-models page</a>.'],
    ["Colors", "Measurements are gold and the forecast teal; in the Bottom view each source has its own color. In the Current meters view, reporting stations are gold dots and stopped ones gray rings; speed by depth is on the tempo scale. On the map, currents on the tempo scale (pale to dark with speed), wind and waves on the site's wind scale, and sea surface temperature on the thermal scale. The selected time is purple and now a gray dash."],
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
