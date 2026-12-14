/** What makes one waterway page differ from another: its data, its map, its views and its words. Each waterway's page
 * (the Long Island Sound, the Piscataqua Region) reads everything particular to it from one of these
 * (apps/web/src/waterways/<id>.ts), so the engine holds no place names, station ids or prose of its own. */
import type { FieldKind } from "../fields";
import type { VarKey } from "./station-data";

export type Box = [[number, number], [number, number]];

/** The parts of a waterway page built on the station-data engine (waterway/station-data.ts and the modules around it)
 * that are its own: where its data is, the stations it opens on, and its words. The Long Island Sound's page reads one
 * (waterways/long-island-sound.ts), the region's waterways/piscataqua-region.ts. */
export interface StationDataWaterway {
  id: string; // the page's path, e.g. "long-island-sound"
  name: string;
  data: string; // where its files are served
  called: string; // the waterway as a sentence names it ("the Sound")
  operator: string; // who runs its buoys, as their links and notes name them ("LISICOS")
  oxygenAuthority: string; // whose hypoxia levels the oxygen shading follows
  forecastPage: string; // the forecast verification page the forecasts link to ("" where there is none)
  /** false: no forecast files (forecast-*.json, hrrr-history/), so the outlook, the wind strip, the next 48 hours and
   * the HRRR stand-ins in the plots stay empty rather than asking for them. "hrrr": HRRR at the stations only
   * (forecast-hrrr.json): no verification, no GFS and no per-station HRRR history files. */
  forecasts?: boolean | "hrrr";
  zones: string[]; // the NWS marine zones on its map
  /** The NWS marine zones' outlines, for the zone line in a map click's readout. */
  zonesUrl: string;
  /** Its map's home view and the area a reader's location must fall in to center the map, west-south to east-north
   * (the Sound's own where absent). */
  map?: { home: Box; near: Box };
  /** The advisory banner: the NWS office its hint names. Its alerts come from the adapter (alertsNow) where it has
   * them, else from the shared advisories-now.json. archive: the waterway publishes the IEM VTEC record
   * (<data>/advisories.json) shaded behind the wind; without it nothing asks for the file. */
  advisories: { office: string; archive?: boolean };
  /** The views the page offers. The page's buttons for the others are hidden, and a link or a remembered view outside
   * them opens the first. */
  views: VarKey[];
  /** Its map: the layers it publishes (under <data>/fields/; "wat" is the wind-against-tide overlay), and its waves
   * model or models (with both, the key has an NECOFS | NWPS switch and the first listed leads) with the NECOFS
   * waves file, and whether it publishes NECOFS waves at the buoys (<data>/waves-necofs.json, the buoys' waves plots'
   * second model line). A layer not listed is never requested. */
  fields: {
    layers: FieldKind[];
    waves: { models: ("nwps" | "necofs")[]; necofsFile: string; buoys?: boolean };
    /** "shelf": the currents and wind layers come from the shelf tile store on each model's own cells
     * (waterway/shelf-fields.ts: DOPPIO currents, GFS wind) in place of <data>/fields/. */
    source?: "shelf";
    /** The layer menu's names where they differ from the engine's ("Wind (GFS)"). */
    labels?: Partial<Record<FieldKind, string>>;
    /** Whether the jobs publish its HRRR wind by UTC day in the tile store (hrrr-wind/<id>/YYYYMMDD.json), which the
     * map reads for the hours before the main wind file. */
    windDays?: boolean;
  };
  /** The stations a page opens on: an embed's, the outlook's, and the tide gauge the tides view falls back to; and the
   * view a first visit opens on (Wind and waves where none is named). */
  defaults: { embedStation: string; outlookStation: string; tideStation: string; view?: VarKey };
  /** The headings over each group of station sections. */
  groups: { buoy: string; shore: string; airport: string; rivers: string; turbidity: string; meter?: string; prediction?: string };
  /** The all-rivers summary: where it sits on the map, and its note; the gauges (by id) whose plots have pages of their
   * own (/<waterway>/<gauge>/flow/), though a gauge has no station page. */
  rivers: { at: [number, number]; note: (gauges: number, sqmi: number) => string; gauges?: string[] };
  turbidityNote: string; // the buoy turbidity section's note (its sensors and their check)
  /** The outage note's words: the operator's, and what the readings since then are. */
  outage: { operator: string; transcribed: string };
  collect: { credit: string; mailTo: string };
  /** Station pages, where the page is mounted with them: the views each kind of station has there (the first is its
   * default; a kind not listed has no page), the kinds shown as their own links after Overview, and the menu for the
   * rest, in groups. */
  stationPages?: { views: Partial<Record<string, VarKey[]>>; chips: string[]; menu: { title: string; kinds: string[] }[] };
  /** A gazetteer file of marine feature names (banks, canyons, basins; scripts/fetch-marine-names.py) drawn on the
   * map; none where the basemap's own water names suffice. */
  names?: string;
  /** Depth contours from a bathymetry file (scripts/build-isobaths.py), drawn under the data; none where the page's
   * subject is not the seabed. */
  isobaths?: string;
  /** Virtual buoys (<base>at/<lat>,<lon>/, waterway/virtual.ts): the box a point must be in, west-south to east-north
   * (the HRRR grid file's); none where the page has none. */
  virtual?: { box: [[number, number], [number, number]] };
  /** Our own photos of its stations, by id: the image (under public/), what it shows, and when it was taken. */
  photos?: Record<string, { src: string; alt: string; when: string }>;
}
