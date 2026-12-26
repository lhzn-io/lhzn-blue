/**
 * Surface fields on the locator map: satellite rasters (sea surface temperature, chlorophyll-a, Kd490) and modelled
 * surface currents on the FVCOM mesh, with a panel for the colour bar, the source and age, and (for currents) a time
 * slider. The data come from /data/v1/fields/ (see the jobs' fields.py); this module only draws them.
 *
 * Rasters are drawn on a canvas at the product's own resolution and placed as an image over their grid cells, so a
 * pixel is never smoothed into its neighbours; older pixels (a cloudy spell) are drawn fainter. Currents are drawn on
 * the model's own triangles, shaded by speed, with arrows at element centres thinned by zoom level, so the field is
 * shown as the model holds it rather than regridded. HRRR wind is drawn the same way on HRRR's own 3 km cells, one
 * quadrilateral per cell, with land cells (HRRR's mask) fainter.
 */
import type maplibregl from "maplibre-gl";
import { alertsNow, zoneForecastUrl } from "./advisory";
import { BOATS, COMFORT_WORDS, SCORE_TOP, boatIcon, comfortLevel, type Boat, type ComfortKey } from "./comfort-thresholds";
import { SST_STOPS, SST_STOPS_DARK, isothermStep, isotherms, stopColour } from "./sst-scale";
import { CURRENTS_FLOOR, CURRENTS_KNOTS, CURRENTS_RAMP, CURRENTS_RAMP_DARK, CURRENTS_TOP } from "@lhzn-io/timecharts/currents-ramp";
import { MEASURED_RAMP, MEASURED_RAMP_DARK, MEASURED_TOP } from "@lhzn-io/timecharts/measured-ramp";
import { mapReady, mapTheme, onStyle } from "./map";
import { compass as compass16, LIGHT_KT, windArrow } from "@lhzn-io/timecharts/wind-dir";
import { gridMesh, rawLines, smoothLink, Streamlets } from "./streamlets";
import { dualCells, dualMesh, pointLevels } from "./dual-cells";

export type FieldKind = "sst" | "chl" | "kd490" | "currents" | "radar" | "wind" | "waves" | "wat" | "comfort";

export interface RasterField {
  kind: Exclude<FieldKind, "currents" | "radar" | "wind" | "waves" | "wat" | "comfort">;
  units: string;
  scale: number;
  time: string;
  window_days: number;
  grid: { lon0: number; lat0: number; dlon: number; dlat: number; nx: number; ny: number };
  values: (number | null)[];
  age_days: (number | null)[];
  attribution: string;
  products: string[];
}

export interface CurrentsMesh {
  nodes: [number, number][];
  triangles: [number, number, number][];
  centres: [number, number][];
  arrow_level: number[];
  arrow_levels: number;
  source: string;
  /** The cells' size, km: how far from a cell's center a click still reads it (2 where absent). */
  cell_km?: number;
}

/** The surface current forecast, east and north in cm/s per time step and element (see loadCurrents). */
export interface CurrentsField {
  t0: string;
  step: number;
  steps: number;
  step_cms: number; // the steps the stored values are held in
  u: ArrayLike<number>[];
  v: ArrayLike<number>[];
  label: string;
  source: string;
  layer: string;
  generated_at: string;
}

/** HF radar surface currents, measured (see the jobs' hfradar.py): hourly totals on a regular 1 km lat-lon grid, at
 * the cells holding a total in any hour of the file. Per frame, east and north as base64 int8 per listed cell in steps
 * of encoding.step m/s, encoding.missing where that hour has no total; and, where the file has it, each total's
 * geometric dilution of precision (GDOP) as base64 uint8 in steps of encoding.gdop_step. */
export interface RadarField {
  generated_at: string;
  source: string;
  attribution: string;
  grid: { lon0: number; lat0: number; dlon: number; dlat: number; nx: number; ny: number };
  cells: number[];
  encoding: { step: number; missing: number; gdop_step?: number; gdop_missing?: number };
  frames: { valid_time: string; n: number; u: string; v: string; g?: string }[];
}

/** HRRR 10 m wind on the model's own grid (see the jobs' hrrr_grid.py): each cell a quadrilateral, one frame per
 * valid hour with east and north components as base64 int8 in steps of encoding.step m/s. */
export interface WindField {
  generated_at: string;
  source: string;
  attribution: string;
  box?: number[];
  encoding: { step: number };
  mesh: {
    nx: number;
    ny: number;
    corner_lon: number[];
    corner_lat: number[];
    centre_lon: number[];
    centre_lat: number[];
    land: number[];
    arrow_level: number[];
    version?: number;
    /** NECOFS's waves: the mesh's triangles (three node indices each) and each node's median dual cell, one cell per
     * node (nx is the node count, ny 1, no corners). */
    tri?: number[];
    rings?: [number, number][][];
    /** The cells' size, km: how far from a cell's center a click still reads it (3 where absent). */
    cell_km?: number;
  };
  /** Waves: the model ("necofs" for NECOFS on its mesh nodes, "gfswave" for GFS-Wave; NWPS otherwise). Wind: "gfs" for
   * GFS; HRRR otherwise. */
  model?: "nwps" | "necofs" | "gfs" | "gfswave";
  /** How far from a frame's time it still stands, s (default 3600; 5400 for NECOFS's 3-hourly frames). */
  reach?: number;
  // tp (waves only): peak period as base64 int8 in steps of TP_STEP s; frames from older runs lack it.
  frames: { valid_time: string; cycle: string; lead: number; u: string; v: string; tp?: string }[];
}

/** HRRR wind for one UTC day before the main file (the jobs' day files, hrrr-wind/<waterway>/YYYYMMDD.json): the
 * same frames and encoding, drawn on the main file's mesh, so its mesh holds only what identifies the grid. */
export interface WindHistory {
  box: number[];
  encoding: { step: number };
  mesh: { version: number; nx: number; ny: number };
  frames: WindField["frames"];
}

/** One UTC day of NWPS or NECOFS waves (the jobs' waves_days.py, in the tile store): the map file's frames, on the
 * same cells (`mesh` is the cells' version; for NECOFS also its node count), each hour from the newest run that holds
 * it. NECOFS's frames arrive converted (necofsWaveFrames). */
export interface WaveDay {
  model: string;
  day: string;
  encoding: { step?: number; tp_step?: number };
  mesh: number | { version: number; n: number };
  frames: WindField["frames"];
}

/** NECOFS's waves as the jobs publish them (wave_grids, waves_days.py): one byte per mesh node for significant height,
 * direction of travel and mean period. */
export interface NecofsWaveFrame { valid_time: string; cycle: string; lead: number; hs: string; dir: string; tp?: string }
export interface NecofsEncoding { hs_step: number; dir_step: number; tp_step?: number; none?: number }

/** NECOFS frames as waves frames: height along the direction of travel (east and north) and mean period per node,
 * decoded once here; a node without a value is NaN. */
export function necofsWaveFrames(frames: NecofsWaveFrame[], e: NecofsEncoding): WindField["frames"] {
  const none = e.none ?? 255;
  const dec = (s: string, step: number) => {
    const b = atob(s);
    const out = new Float32Array(b.length);
    for (let i = 0; i < b.length; i++) {
      const x = b.charCodeAt(i);
      out[i] = x === none ? NaN : x * step;
    }
    return out;
  };
  return frames.map((f) => {
    const hs = dec(f.hs, e.hs_step);
    const dir = dec(f.dir, e.dir_step);
    const u = new Float32Array(hs.length);
    const v = new Float32Array(hs.length);
    for (let i = 0; i < hs.length; i++) {
      const r = (dir[i] * Math.PI) / 180;
      u[i] = hs[i] * Math.sin(r);
      v[i] = hs[i] * Math.cos(r);
    }
    const out = { valid_time: f.valid_time, cycle: f.cycle, lead: f.lead, u: "", v: "" };
    windDecoded.set(out, { u, v });
    tpDecoded.set(out, f.tp && e.tp_step ? dec(f.tp, e.tp_step) : null);
    return out;
  });
}

/** NECOFS's waves as a waves field: one cell per mesh node, its median dual cell (the area the node's value stands
 * for), with arrows thinned as the jobs thin them. */
export function necofsWaveField(g: { n: number; lon: number[]; lat: number[]; tri: number[] }, frames: WindField["frames"], meta: { generated_at: string; source: string; attribution: string }): WindField {
  const rings = dualCells(g.lon, g.lat, g.tri);
  return {
    ...meta,
    encoding: { step: 0 },
    model: "necofs",
    reach: 5400,
    frames,
    mesh: { nx: g.n, ny: 1, corner_lon: [], corner_lat: [], centre_lon: g.lon, centre_lat: g.lat, land: rings.map((r) => (r.length > 3 ? 0 : 1)), arrow_level: pointLevels(g.lon, g.lat), version: g.n, tri: g.tri, rings },
  };
}
/** The jobs' NECOFS waves document (wave_grids: the Sound's v1/fields/wave-grids.json, or a waterway's
 * fields/necofs-waves.json): every 3 hours of NECOFS's newest run on its mesh nodes, under `models.necofs`. */
export interface NecofsWavesDoc {
  generated_at: string;
  encoding: NecofsEncoding;
  models: Record<string, NecofsWavesModel> | NecofsWavesModel[];
}
export interface NecofsWavesModel {
  id: string;
  attribution?: string;
  source?: string;
  grid: { type: string; n: number; lon: number[]; lat: number[]; tri: number[] };
  frames: { valid_time: string; issue_time?: string | null; lead_h?: number | null; hs: string; dir: string; tp?: string }[]; // NECOFS: no run named
}

/** The waves field for the map from a NECOFS waves document (both pages' loaders call it); throws without NECOFS
 * nodes in it. */
export function necofsWavesFromDoc(doc: NecofsWavesDoc): WindField {
  const m = (Array.isArray(doc.models) ? doc.models : Object.values(doc.models)).find((x) => x.id === "necofs");
  if (!m || m.grid.type !== "nodes") throw new Error("waves file: no NECOFS nodes");
  const frames = necofsWaveFrames(m.frames.map((x) => ({ valid_time: x.valid_time, cycle: x.issue_time ?? "", lead: x.lead_h ?? NaN, hs: x.hs, dir: x.dir, tp: x.tp })), doc.encoding);
  const source = m.source ?? "NECOFS/UMASSD wave forecast (UMass Dartmouth SMAST), on the GOM7 mesh's nodes";
  return necofsWaveField(m.grid, frames, { generated_at: doc.generated_at, source, attribution: m.attribution || "NECOFS/UMASSD" });
}
/** A wind or waves field whose frames arrive decoded per cell (the Northeast Shelf's GFS and GFS-Wave cells,
 * waterway/shelf-fields.ts): east and north in m/s for wind; for waves, height along the direction of travel in m and
 * the period in s. */
export function decodedWindField(mesh: WindField["mesh"], frames: { valid_time: string; cycle: string; lead: number; u: Float32Array; v: Float32Array; tp?: Float32Array }[], meta: { generated_at: string; source: string; attribution: string }, model: "gfs" | "gfswave"): WindField {
  const out = frames.map((f) => {
    const fr = { valid_time: f.valid_time, cycle: f.cycle, lead: f.lead, u: "", v: "" };
    windDecoded.set(fr, { u: f.u, v: f.v });
    if (f.tp) tpDecoded.set(fr, f.tp);
    return fr;
  });
  return { ...meta, encoding: { step: 0 }, model, frames: out, mesh };
}
const waveName = (w: WindField) => (w.model === "necofs" ? "NECOFS" : w.model === "gfswave" ? "GFS-Wave" : "NWPS");
const windName = (w: WindField) => (w.model === "gfs" ? "GFS" : "HRRR");
/** A frame's run ("12Z run, 9 h ahead"), or "newest run" for NECOFS's map file, whose frames do not name it. */
const runText = (f: WindField["frames"][number], lead = true) =>
  f.cycle ? `${f.cycle.slice(11, 13)}Z run${lead && Number.isFinite(f.lead) ? `, ${f.lead} h ahead` : ""}` : "newest run";

/** The last 90 days of a raster, one frame per UTC day (see the jobs' fields.py for the file layout). */
export interface RasterHistory {
  header: {
    kind: Exclude<FieldKind, "currents" | "radar" | "wind" | "waves" | "wat" | "comfort">;
    units: string;
    grid: RasterField["grid"];
    days: string[];
    window_days: number;
    encoding: { low: number; high: number; log10: boolean; levels: number };
    age: { step_days: number } | null;
    generated_at: string;
    products: string[];
    attribution: string;
  };
  body: Uint8Array;
  /** A history read a day at a time (the Northeast Shelf's SST: 90 frames of 1.2 million pixels would be about 20 MB
   * to fetch): ``body`` is empty, each frame comes from ``frame``, and ``extent`` is the lowest and highest value over
   * all the days, for the "days" color range. */
  lazy?: { frame: (k: number) => Promise<RasterField>; extent: [number, number] | null };
}

/** Wind against tide (see the jobs' wat.py): on the NWPS grid (regular lon-lat; the Sound) or NECOFS's wave nodes (the
 * region, with each listed cell's position and median dual cell beside `cells`), the cells where the NECOFS current
 * opposes and steepens the waves. Each frame lists only those cells (indices into the grid) with level (1 to
 * 4), steepness ratio in tenths (255: blocking), current east and north in cm/s, wave height in cm, peak period in
 * tenths of a second and the direction the waves travel. */
export interface WatField {
  generated_at: string;
  source: string;
  attribution: string;
  grid: { type?: undefined; lon0: number; lat0: number; dlon: number; dlat: number; nx: number; ny: number } | { type: "nodes"; n: number };
  cells: number[];
  lon?: number[];
  lat?: number[];
  rings?: [number, number][][];
  arrow_level: number[];
  frames: { valid_time: string; cycle: string; lead: number; currents_run: string; i: number[]; lv: number[]; s: number[]; u: number[]; v: number[]; hs: number[]; tp: number[]; to: number[] }[];
}

export interface FieldData {
  /** Comfort for the reader's boat, worked out on the map from these models. */
  comfort?: PointSources;
  wat?: WatField;
  /** Wind against tide drawn over the field (not with a wat field itself). */
  overlay?: WatField;
  /** The discomfort zones (comfort index 3 and up), crosshatched over the field (not with the comfort field itself). */
  hazard?: PointSources;
  raster?: RasterField;
  history?: RasterHistory;
  mesh?: CurrentsMesh;
  currents?: CurrentsField;
  radar?: RadarField;
  wind?: WindField;
}

/** Unzip and parse one of the jobs' binary files: "LHZF", a little-endian uint32 header length, the JSON header, the
 * frames. */
async function unpack<H>(buf: ArrayBuffer): Promise<{ header: H; body: Uint8Array }> {
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"));
  const raw = new Uint8Array(await new Response(stream).arrayBuffer());
  if (String.fromCharCode(...raw.subarray(0, 4)) !== "LHZF") throw new Error("not a binary field file");
  const n = new DataView(raw.buffer, raw.byteOffset).getUint32(4, true);
  return { header: JSON.parse(new TextDecoder().decode(raw.subarray(8, 8 + n))) as H, body: raw.subarray(8 + n) };
}

/** A raster's 90-day history file. */
export const decodeHistory = (buf: ArrayBuffer): Promise<RasterHistory> => unpack<RasterHistory["header"]>(buf);

/** The currents forecast from a fields directory's currents.bin (see the jobs' fields.py: per time step one signed byte
 * per element for east, then for north, in steps of encoding.step_cms cm/s; encoding.rest, where the file has it, adds
 * what that rounding left in steps of step_cms / fine). */
export async function loadCurrents(dir: string, init?: RequestInit): Promise<CurrentsField> {
  const res = await fetch(`${dir}currents.bin`, init);
  if (!res.ok) throw new Error(`currents: HTTP ${res.status}`);
  type Head = Omit<CurrentsField, "u" | "v" | "step_cms"> & { elements: number; encoding: { step_cms: number; fine?: number; rest?: string } };
  const { header, body } = await unpack<Head>(await res.arrayBuffer());
  const n = header.elements;
  const { encoding, ...head } = header;
  const k = encoding.step_cms;
  const text = encoding.rest ? atob(encoding.rest) : "";
  const fine = text ? encoding.fine! : 1;
  const part = (j: number, c: number) => {
    const at = (2 * j + c) * n;
    const whole = new Int8Array(body.buffer, body.byteOffset + at, n);
    return Float32Array.from(whole, (q, e) => (text ? ((q * fine + ((text.charCodeAt(at + e) << 24) >> 24)) * k) / fine : q * k));
  };
  const steps = Array.from({ length: header.steps }, (_, j) => j);
  return { ...head, step_cms: k / fine, u: steps.map((j) => part(j, 0)), v: steps.map((j) => part(j, 1)) };
}

/** The fields a point readout draws on: HRRR wind and NWPS waves (both on their model cells) and wind against tide. */
export interface PointSources {
  sst?: RasterField;
  zones?: { features: { properties: { id: string }; geometry: { type: string; coordinates: unknown } }[] };
  wind?: WindField;
  waves?: WindField;
  currents?: { mesh: CurrentsMesh; currents: CurrentsField };
  wat?: WatField;
  /** HRRR's 2 m air temperature (F) at the page's forecast stations, for the kayak's 120 rule: a point takes its
   * nearest station's (the map's HRRR layer carries wind only). */
  air?: { places: { id: string; lat: number; lon: number }[]; at(id: string, t: number): number };
}

/** The forecast station nearest a point (index into air.places), or -1. */
function airPlaceOf(air: NonNullable<PointSources["air"]>, lng: number, lat: number): number {
  const cos = Math.cos((lat * Math.PI) / 180);
  let best = -1;
  let d2 = Infinity;
  air.places.forEach((p, i) => {
    const d = ((p.lon - lng) * cos) ** 2 + (p.lat - lat) ** 2;
    if (d < d2) [best, d2] = [i, d];
  });
  return best;
}

/** Controls the page passes in: the layer picker and the full-width toggle. */
/** One wave buoy's measured waves: hourly significant height (m) and dominant period (s), its latest raw reading,
 * and the link to its Waves plot (measured against the models). */
export interface MeasuredWave {
  id: string;
  name: string;
  lon: number;
  lat: number;
  hs: { at(t: number): number } | null;
  tp: { at(t: number): number } | null;
  last: { time: string; hs_m?: number | null; tp_s?: number | null } | null;
  href: string;
}

export interface FieldControls {
  choices: { kind: FieldKind | "none"; label: string; more?: boolean }[];
  chosen: FieldKind | "none";
  onPick: (kind: FieldKind | "none") => void;
  wide: boolean;
  onWide: (wide: boolean) => void;
  /** The models a click reads at its point whatever the layer (Wind & waves): loaded on the first click. */
  point?: () => Promise<PointSources>;
  /** HRRR wind for one UTC day ("YYYY-MM-DD") before the main file, from the tile store (Wind & waves): fetched when
   * the time bar goes back past the main file. */
  windDay?: (day: string) => Promise<WindHistory>;
  /** NWPS waves for one UTC day ("YYYY-MM-DD") before the main waves file, from the tile store: fetched when the time
   * bar goes back past the main file. */
  waveDay?: (day: string, model: "nwps" | "necofs") => Promise<WaveDay>;
  /** A link asking for a day a layer's source does not hold ("2026-09-14", the layer's name), or none. */
  requestDay?: (day: string, layer: string) => string;
  /** The waves layer's model (the key's NWPS | NECOFS switch): the page loads that model's field and draws it again. */
  setWaveModel?: (model: "nwps" | "necofs") => void;
  /** HRRR wind for the streamlines over the wave crests: loaded when they are turned on. */
  windField?: () => Promise<WindField | undefined>;
  /** The wave buoys' measurements, for gold rings on the waves layer. */
  measuredWaves?: () => MeasuredWave[];
  /** The boat class the comfort index is for (the menu's Boat setting). */
  boat?: Boat;
  /** The overlays the view offers (wind against tide; discomfort zones), whether each is on, and its switch. */
  overlays?: { key: string; label: string; on: boolean; onToggle: (on: boolean) => void }[];
  /** A point's own page (a virtual buoy, waterway/virtual.ts), linked from a click's readout; none where the page has
   * none. */
  pointPage?: (lng: number, lat: number) => string;
  /** The reader's speed unit (from the page's Units switch), for the currents key and values. */
  speed: { label: string; perCms: number; digits: number };
}

/** cmocean-style ramps (perceptually ordered), low to high. */
const RAMPS: Record<string, string[]> = {
  thermal: ["#042333", "#2c3395", "#744992", "#b15f82", "#eb7655", "#fbb33f", "#e8fa5b"],
  algae: ["#d7f9d0", "#a3d3a0", "#6fae6a", "#3e8a3c", "#1c6427", "#0d3f17", "#062a10"],
  turbid: ["#e9f6ab", "#d3c671", "#bf9747", "#a1703b", "#795338", "#4d392d", "#221f1b"],
  wind: ["#f1edf8", "#b7a2dd", "#6a47a8", "#3f2477"], // the light-theme scale; see windStops()
};

/** Wind colours, m/s: one continuous scale, pale lavender to deep violet on the light basemap and the reverse on the
 * dark one, so the strongest wind is always the most visible (the same scale as the four-grids page, in kt). */
const KT = 0.514444;
const WIND_TOP = 35 * KT;
const windStops = (): [number, string][] =>
  (mapTheme() === "light"
    ? [[0, "#f1edf8"], [6, "#d9cdee"], [12, "#b7a2dd"], [18, "#9070c6"], [25, "#6a47a8"], [35, "#3f2477"]]
    : [[0, "#2b2440"], [6, "#3f3366"], [12, "#5d4a92"], [18, "#8167bd"], [25, "#a990dd"], [35, "#d6c7f5"]]
  ).map(([kt, c]) => [(kt as number) * KT, c as string]);

/** Wave colours, m: pale to deep blue-teal on the light basemap and the reverse on the dark one (as wind), a
 * different hue from wind's violet so the two layers are never confused. */
const WAVE_TOP = 2.5;
const waveStops = (): [number, string][] =>
  mapTheme() === "light"
    ? [[0, "#eef6f8"], [0.3, "#cfe6ee"], [0.6, "#9dcbdc"], [1.0, "#5ea6c4"], [1.5, "#2d7aa3"], [2.5, "#16466e"]]
    : [[0, "#16242c"], [0.3, "#1f3a48"], [0.6, "#2d5d73"], [1.0, "#4b8aa4"], [1.5, "#7fb8d8"], [2.5, "#cfe8f3"]];
const isWaves = () => active === "waves";

/** Currents colours (see currents-ramp.ts): one fixed scale on a log-speed axis, never rescaled per frame. Below
 * CURRENTS_FLOOR (m/s) the first colour, above CURRENTS_TOP the last. The light basemap's table darkens with speed and
 * the dark basemap's twin lightens with it, on the same speeds, so the fastest water stands out on either. */
const curRamp = () => (mapTheme() === "dark" ? CURRENTS_RAMP_DARK : CURRENTS_RAMP);
const curPos = (ms: number) =>
  (Math.log(Math.min(CURRENTS_TOP, Math.max(CURRENTS_FLOOR, ms))) - Math.log(CURRENTS_FLOOR)) / (Math.log(CURRENTS_TOP) - Math.log(CURRENTS_FLOOR));
/** The fill colour of a triangle from its speed in cm/s (the feature state "s"). */
const curFill = (): maplibregl.ExpressionSpecification => [
  "interpolate",
  ["linear"],
  ["ln", ["max", ["/", ["coalesce", ["feature-state", "s"], 0], 100], CURRENTS_FLOOR]],
  ...curRamp().flatMap(([ms, c]) => [Math.log(ms), c]),
] as maplibregl.ExpressionSpecification;
/** Measured currents (HF radar): the gilded ramp, linear from 0 to MEASURED_TOP m/s and the last colour above, so a
 * measurement never shares a colour with the model's currents ramp (after cmocean tempo). */
const goldRamp = () => (mapTheme() === "dark" ? MEASURED_RAMP_DARK : MEASURED_RAMP);
const goldFill = (): maplibregl.ExpressionSpecification => [
  "interpolate",
  ["linear"],
  ["/", ["coalesce", ["feature-state", "s"], 0], 100],
  ...goldRamp().flatMap((c, i, all) => [(i / (all.length - 1)) * MEASURED_TOP, c]),
] as maplibregl.ExpressionSpecification;
const vecStops = () => (isWaves() ? (waveShade === "period" ? periodStops() : waveStops()) : windStops());

interface Meta {
  title: string;
  short: string;
  ramp: string;
  log: boolean;
  range?: [number, number]; // fixed range; otherwise the 2nd to 98th percentile of the field
  stops?: () => [number, string][]; // colours at values (interpolated in the value), in place of the evenly spaced ramp; by theme
  fade?: boolean; // older pixels fainter (composites); false for a gap-free analysis
  unit: string;
  digits: number;
  note: string;
}

const META: Record<FieldKind, Meta> = {
  // One scale all year: the deepest colour at seawater's freezing point (about -1.9 C), the brightest above the Sound's
  // summer highs (25 to 27 C at the western buoys), so a colour means the same temperature in February and August.
  sst: { title: "Sea surface temperature", short: "SST", ramp: "thermal", stops: () => (mapTheme() === "dark" ? SST_STOPS_DARK : SST_STOPS), log: false, range: [-2, 28], fade: false, unit: "°C", digits: 1, note: "Gap-free satellite analysis of the water's skin; buoy sensors sit about 1 m down. The key switches the color range. Day (the default) spans the day's lowest to highest temperature, for the most detail. 90 days, where offered, spans the days on the time bar, so the season's change shows on one scale. Year is one scale all year: even steps from 1.5 to 25.5 °C (the 0.5th to 99.5th percentile of MUR over the Sound, 2022 to 2026), compressed beyond, so the deepest and brightest colors mark unusual water. Isotherms every 1 °C (fainter half degrees from April to November) or every 2 °F (fainter single degrees) show the day's fronts; °C with the m/s units, °F otherwise." },
  chl: { title: "Chlorophyll-a", short: "Chlorophyll-a", ramp: "algae", log: true, range: [0.5, 30], unit: "mg/m³", digits: 1, note: "Satellite estimate of the surface; biased high in turbid water and near the shore (a band along the coast is left out)." },
  kd490: { title: "Water clarity (Kd490)", short: "Clarity, Kd490", ramp: "turbid", log: true, range: [0.1, 2], unit: "m⁻¹", digits: 2, note: "Light attenuation at 490 nm, a satellite proxy for murkiness, not a turbidity reading in NTU. Higher is murkier." },
  currents: { title: "Surface currents", short: "Currents", ramp: "currents", log: true, range: [CURRENTS_FLOOR * 100, CURRENTS_TOP * 100], unit: "cm/s", digits: 0, note: "Model forecast (NECOFS FVCOM), top layer; arrows show where the water is going." },
  radar: { title: "Surface currents (HF radar)", short: "Currents, HF radar", ramp: "currents", log: false, range: [0, MEASURED_TOP * 100], unit: "cm/s", digits: 0, note: "Measured by shore-based HF radar: hourly totals on 1 km cells, where two sites both see the water. The radar reaches the western Sound only; cells with no total that hour are left empty, not filled in. Gold marks a measurement, as on the site's other measured currents; the model layer runs from pale sage through teal to navy." },
  waves: { title: "Waves (NWS NWPS)", short: "Waves, NWPS", ramp: "wind", log: false, range: [0, WAVE_TOP], unit: "m", digits: 2, note: "Model forecast (NWS Nearshore Wave Prediction System, SWAN): significant wave height on the model's own 1.8 km cells; arrows show where the waves travel. The runs exclude currents; steepening where wind opposes the tide is not represented." },
  wat: { title: "Wind against tide", short: "Wind against tide", ramp: "wind", log: false, unit: "", digits: 0, note: "A model-derived index, not an observation and not an NWS product: where the NECOFS current runs against the wave model's waves (NWPS on Long Island Sound, NECOFS in the Piscataqua Region) and steepens them (linear theory). Excludes shoals, rips and overfalls finer than the model's cells." },
  comfort: { title: "Comfort index", short: "Comfort", ramp: "wind", log: false, unit: "", digits: 0, note: "How the water suits the boat set in the byline, cell by cell, as a score from 0 to 7 (1 Moderate, 2 Uncomfortable, 3 Discomfort, then one point for each half of that step again): the worst of HRRR wind, the wave model's waves and wind against tide (for kayaks also the NECOFS current, and a level more when air and water together are under 120 F), as in a click's readout. Advisories are not in the shading: the masthead and the zone lines show them, and a click's readout includes them. Shore cells (harbors, coves) carry wind only. No shading beyond HRRR's 48 hours." },
  wind: { title: "Wind (HRRR)", short: "Wind, HRRR", ramp: "wind", log: false, range: [0, WIND_TOP], unit: "m/s", digits: 1, note: "Model forecast (NOAA HRRR), 10 m above the surface, on the model's own 3 km cells; arrows show where the wind blows toward. Drawn over land as over water: the wind crosses both, and the rivers and estuaries run between them." },
};

/** The waves layer drawn from NECOFS in place of NWPS (the key's NWPS | NECOFS switch). */
const NECOFS_WAVES_META: Meta = {
  ...META.waves,
  title: "Waves (NECOFS)",
  short: "Waves, NECOFS",
  note: "Model forecast (NECOFS/UMASSD wave model on the FVCOM GOM7 mesh): significant wave height at the mesh's nodes, 0.2 to 1.5 km apart, each drawn over its median dual cell, the area the node's value stands for; arrows show where the waves travel.",
};

/** The wind layer drawn from GFS (the Northeast Shelf, on GFS's own cells). */
const GFS_WIND_META: Meta = {
  ...META.wind,
  title: "Wind (GFS)",
  short: "Wind, GFS",
  note: "Model forecast (NOAA GFS), 10 m above the surface, on the model's own 0.25 degree cells (about 28 by 20 km here); arrows show where the wind blows toward. The buoys' forecasts are HRRR's, at each buoy.",
};
/** The currents layer drawn from DOPPIO (the Northeast Shelf, on DOPPIO's own cells). */
const DOPPIO_CURRENTS_META: Meta = {
  ...META.currents,
  note: "Model forecast (DOPPIO ROMS, Rutgers University for MARACOOS), top layer, on the model's own 7 km cells; arrows show where the water is going. NECOFS on its own triangles: the ocean-models page.",
};
/** The waves layer drawn from GFS-Wave (the Northeast Shelf, on GFS-Wave's own cells). */
const GFS_WAVES_META: Meta = {
  ...META.waves,
  title: "Waves (GFS-Wave)",
  short: "Waves, GFS-Wave",
  note: "Model forecast (NOAA GFS-Wave, WAVEWATCH III): significant height of wind waves and swell together on the model's own 0.16 degree cells (about 13 by 18 km here); arrows show where the primary waves travel. The runs exclude currents.",
};

const hex = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
function colour(ramp: string[], t: number): [number, number, number] {
  const x = Math.min(1, Math.max(0, t)) * (ramp.length - 1);
  const i = Math.min(ramp.length - 2, Math.floor(x));
  const a = hex(ramp[i]);
  const b = hex(ramp[i + 1]);
  const f = x - i;
  return [0, 1, 2].map((k) => Math.round(a[k] + (b[k] - a[k]) * f)) as [number, number, number];
}

function rangeOf(meta: Meta, values: number[]): [number, number] {
  if (meta.range) return meta.range;
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return [0, 1];
  return [v[Math.floor(0.02 * (v.length - 1))], v[Math.ceil(0.98 * (v.length - 1))]];
}

const position = (meta: Meta, [lo, hi]: [number, number], v: number) =>
  meta.log ? (Math.log10(Math.max(v, lo)) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo)) : (v - lo) / (hi - lo || 1);

/* ---------- State ---------- */

let active: FieldKind | null = null;
let data: FieldData = {};
let range: [number, number] = [0, 1];
let frame = 0; // the currents frame on the map (-1: the timeline's time is outside the model run)
let radarFrame = -1; // the HF radar hour on the map (-1: none within half an hour of the timeline's time)
let windFrame = -1; // the wind frame on the map (-1: no HRRR hour at the timeline's time)
let watFrame = -1; // the wind-against-tide frame on the map (-1: none within the hour)
let overlay: WatField | null = null; // wind against tide over another field
let hazard: PointSources | null = null; // the discomfort zones over another field
let zonesOnComfort = false; // the discomfort zones over the comfort field itself
let probeOv: number | null = null; // the overlay cell the popup reads, under the base value
/** The wind-against-tide field on the map: the layer itself, or the overlay. */
const watOf = (): WatField | null => data.wat ?? overlay;
let fieldT: number | null = null; // the page timeline's time (epoch seconds), or null for now
let controls: FieldControls | null = null;
let panel: HTMLElement | null = null;
let clickBound = false;
let shownRaster: RasterField | undefined; // the raster the page passed in (the newest), to tell a new layer from a refresh
let histIndex = -1; // the history frame on the map
const histRanges = new WeakMap<RasterHistory, [number, number]>();

/* ---------- SST in the reader's unit ---------- */

/** °F unless the page's units are metric (m/s): the SST key, a click's value and the isotherms follow. The colours
 * stay tied to the temperature. */
const sstF = () => controls?.speed?.label !== "m/s";
const sstShown = (c: number) => (sstF() ? (c * 9) / 5 + 32 : c);
const sstUnit = () => (sstF() ? "°F" : "°C");

/* ---------- SST colour range: the day, the time bar's days, or the year ---------- */

/** The SST scale's even core (sst-scale.ts): a local range is stretched over it, so the same hues span the range. */
const SST_CORE: [number, number] = [1.5, 25.5];
const SST_RANGE_KEY = "lhzn-blue-sst-range";
type SstRange = "day" | "days" | "global";
let sstRange: SstRange = (() => {
  try {
    const k = localStorage.getItem(SST_RANGE_KEY);
    return k === "days" || k === "global" ? k : "day";
  } catch {
    return "day";
  }
})();
const dayExtent = new WeakMap<RasterField, [number, number]>();
const histExtent = new WeakMap<RasterHistory, [number, number]>();

/** The local SST range: the lowest and highest on the day shown ("day"), or over every day the time bar covers
 * ("days", one scale while the time moves, so the season's change shows). Null for the global range, another layer,
 * or a range too flat to stretch. Without a history, "days" is the day. */
function sstLocal(): [number, number] | null {
  const f = data.raster;
  if (sstRange === "global" || f?.kind !== "sst") return null;
  const h = sstRange === "days" ? data.history : undefined;
  let r = h ? histExtent.get(h) : dayExtent.get(f);
  if (!r && h?.lazy) {
    r = h.lazy.extent ?? [NaN, NaN];
    histExtent.set(h, r);
  } else if (!r && h) {
    let lo = 255;
    let hi = 0;
    const px = h.header.grid.nx * h.header.grid.ny;
    const per = px * (h.header.age ? 2 : 1);
    for (let k = 0; k < h.header.days.length; k++)
      for (let i = k * per, end = k * per + px; i < end; i++) {
        const q = h.body[i];
        if (q === 0) continue;
        if (q < lo) lo = q;
        if (q > hi) hi = q;
      }
    r = lo <= hi ? [dequantise(h, lo), dequantise(h, hi)] : [NaN, NaN];
    histExtent.set(h, r);
  } else if (!r) {
    let lo = Infinity;
    let hi = -Infinity;
    for (const x of f.values) {
      if (x == null) continue;
      const v = x * f.scale;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    r = [lo, hi];
    dayExtent.set(f, r);
  }
  return Number.isFinite(r[0]) && r[1] - r[0] >= 0.2 ? r : null;
}

/** The SST key's range switch: the day shown, the time bar's days ("90 days"), or one scale all year. */
function rangeSwitch(): string {
  const n = data.history?.header.days.length;
  const pick = (k: SstRange, label: string, title: string) => `<button type="button" data-range="${k}" aria-pressed="${sstRange === k}" title="${title}">${label}</button>`;
  return `<span class="field-range" role="group" aria-label="Color range">${pick("day", "day", "Colors span the day shown: the most detail")}${
    n ? pick("days", `${n} days`, `Colors span the ${n} days the time bar covers: one scale as the time moves`) : ""}${pick("global", "year", `One scale all year, ${sstShown(-2).toFixed(0)} to ${sstShown(28).toFixed(0)} ${sstUnit()}`)}</span>`;
}

/** A temperature on the local range, carried onto the scale's core: its colour is the core's at the same fraction. */
const sstStretch = ([lo, hi]: [number, number], v: number) => SST_CORE[0] + ((v - lo) / (hi - lo)) * (SST_CORE[1] - SST_CORE[0]);

/* ---------- History frames ---------- */

const nyDay = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });

/** The history frame for the timeline's time: the day of its New York date, the date the time bar shows, or -1 where
 * the history does not hold that day (before its first, or missing between two held days). Now, and for a date past
 * the newest day (the analyses run a day or two behind), the newest frame, which the key dates. */
function historyIndex(h: RasterHistory): number {
  const days = h.header.days;
  if (fieldT == null) return days.length - 1;
  const day = nyDay.format(new Date(fieldT * 1000));
  return days.length && day > days[days.length - 1] ? days.length - 1 : days.indexOf(day);
}

/** Whether the raster is off the map for a day its history does not hold (data.raster is then another day's). */
const rasterHidden = (): boolean => !!data.history && histIndex < 0;

function dequantise(h: RasterHistory, q: number): number {
  const { low, high, log10 } = h.header.encoding;
  if (q === 0) return NaN;
  const a = log10 ? Math.log10(low) : low;
  const b = log10 ? Math.log10(high) : high;
  const x = a + ((q - 1) / 254) * (b - a);
  return log10 ? 10 ** x : x;
}

/** One history frame as a raster the drawing code already knows. */
function historyRaster(h: RasterHistory, k: number): RasterField {
  const { grid, age, days, window_days } = h.header;
  const px = grid.nx * grid.ny;
  const per = px * (age ? 2 : 1);
  const v = h.body.subarray(k * per, k * per + px);
  const a = age ? h.body.subarray(k * per + px, (k + 1) * per) : null;
  const last = k === days.length - 1 && h.header.generated_at.slice(0, 10) === days[k];
  return {
    kind: h.header.kind,
    units: h.header.units,
    scale: 1,
    time: last ? h.header.generated_at : `${days[k]}T23:59:59Z`,
    window_days,
    grid,
    values: Array.from(v, (q) => (q === 0 ? null : dequantise(h, q))),
    age_days: a ? Array.from(a, (q) => (q === 255 ? null : q * age!.step_days)) : new Array(px).fill(null),
    attribution: h.header.attribution,
    products: h.header.products,
  };
}

/** One colour scale for every frame, so the movie does not flicker: the field's fixed range, or for SST the 2nd to
 * 98th percentile over all 90 days. */
function historyRange(h: RasterHistory): [number, number] {
  const meta = META[h.header.kind];
  if (meta.range) return meta.range;
  let r = histRanges.get(h);
  if (!r) {
    const { grid, age } = h.header;
    const px = grid.nx * grid.ny;
    const vals = new Array(256).fill(0);
    for (let k = 0; k < h.header.days.length; k++) {
      const off = k * px * (age ? 2 : 1);
      for (let i = 0; i < px; i++) vals[h.body[off + i]]++;
    }
    vals[0] = 0;
    const total = vals.reduce((s, c) => s + c, 0);
    const at = (p: number) => {
      let acc = 0;
      for (let q = 1; q < 256; q++) if ((acc += vals[q]) >= p * total) return dequantise(h, q);
      return dequantise(h, 255);
    };
    r = total ? [at(0.02), at(0.98)] : [0, 1];
    histRanges.set(h, r);
  }
  return r;
}

const LAYER_IDS = ["cell-edge", "field-raster", "sst-iso", "cur-fill", "cur-arrows", "radar-fill", "radar-arrows", "wind-fill", "wind-arrows", "wave-obs", "comfort-fill", "comfort-hatch", "comfort-edge-casing", "comfort-edge", "wat-fill", "wat-arrows"];
const SOURCE_IDS = ["field-raster", "sst-iso", "cur-mesh", "cur-points", "radar-cells", "radar-points", "wind-cells", "wind-points", "wave-obs", "comfort-cells", "comfort-edge", "wat-cells", "wat-points"];

function clear(map: maplibregl.Map): void {
  flow?.destroy();
  flow = null;
  waveFlow?.destroy();
  waveFlow = null;
  windFlow?.destroy();
  windFlow = null;
  for (const id of LAYER_IDS) if (map.getLayer(id)) map.removeLayer(id);
  for (const id of SOURCE_IDS) if (map.getSource(id)) map.removeSource(id);
  for (const id of rasterStrips) {
    if (map.getLayer(id)) map.removeLayer(id);
    if (map.getSource(id)) map.removeSource(id);
  }
  rasterStrips = [];
}

/** The first symbol layer of the basemap: fields draw beneath place names. */
const beneathLabels = (map: maplibregl.Map) => map.getStyle().layers?.find((l) => l.type === "symbol")?.id;

/* ---------- Rasters ---------- */

function rasterCanvas(f: RasterField, meta: Meta): HTMLCanvasElement {
  const { nx, ny } = f.grid;
  const values = f.values.map((v) => (v == null ? NaN : v * f.scale));
  range = data.history ? historyRange(data.history) : rangeOf(meta, values);
  const canvas = document.createElement("canvas");
  canvas.width = nx;
  canvas.height = ny;
  const ctx = canvas.getContext("2d")!;
  const img = ctx.createImageData(nx, ny);
  const ramp = RAMPS[meta.ramp];
  const stops = meta.stops?.();
  const local = stops ? sstLocal() : null;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const v = values[j * nx + i];
      if (!Number.isFinite(v)) continue;
      const [r, g, b] = stops ? stopColour(stops, local ? sstStretch(local, v) : v) : colour(ramp, position(meta, range, v));
      // Rows run from the south in the data and from the top on the canvas. Older pixels are fainter.
      const o = ((ny - 1 - j) * nx + i) * 4;
      const age = f.age_days[j * nx + i] ?? 0;
      const fade = meta.fade === false ? 1 : Math.max(0.35, 1 - age / Math.max(1, f.window_days));
      img.data.set([r, g, b, Math.round(235 * fade)], o);
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

type Corners = [[number, number], [number, number], [number, number], [number, number]];
/** The image strips beyond the first ("field-raster"), removed with the field. */
let rasterStrips: string[] = [];
const stripId = (k: number) => (k ? `field-raster-${k}` : "field-raster");
/** A raster's image in strips of rows, each between its own corners. The map places an image linearly in Web Mercator,
 * so rows evenly spaced in latitude drift from their places across a tall raster (about 24 km in the middle of the
 * Northeast Shelf's 10.5 degrees): a raster taller than 2 degrees is cut into strips of 0.5 degree (each within a few
 * meters); a shorter one (the Sound's, the Piscataqua Region's) stays one image. */
function rasterParts(f: RasterField, meta: Meta): { url: string; coordinates: Corners }[] {
  const { lon0, lat0, dlon, dlat, nx, ny } = f.grid;
  const w = lon0 - dlon / 2;
  const e = lon0 + (nx - 0.5) * dlon;
  const full = rasterCanvas(f, meta);
  const rows = ny * dlat > 2 ? Math.max(1, Math.round(0.5 / dlat)) : ny;
  const parts: { url: string; coordinates: Corners }[] = [];
  for (let j0 = 0; j0 < ny; j0 += rows) {
    const j1 = Math.min(ny, j0 + rows);
    const s = lat0 + (j0 - 0.5) * dlat;
    const n = lat0 + (j1 - 0.5) * dlat;
    let url: string;
    if (rows === ny) url = full.toDataURL("image/png");
    else {
      // Canvas rows run from the north: the strip's rows j0 to j1 (from the south) sit at ny - j1 to ny - j0.
      const c = document.createElement("canvas");
      c.width = nx;
      c.height = j1 - j0;
      c.getContext("2d")!.drawImage(full, 0, ny - j1, nx, j1 - j0, 0, 0, nx, j1 - j0);
      url = c.toDataURL("image/png");
    }
    parts.push({ url, coordinates: [[w, n], [e, n], [e, s], [w, s]] });
  }
  return parts;
}

function addRaster(map: maplibregl.Map, f: RasterField): void {
  const meta = META[f.kind];
  const parts = rasterParts(f, meta);
  // Hidden from the start on a day the history does not hold (showHistoryFrame may have run before the layers existed).
  const visibility = data.history && histIndex < 0 ? "none" : "visible";
  parts.forEach((p, k) => {
    map.addSource(stripId(k), { type: "image", url: p.url, coordinates: p.coordinates });
    map.addLayer(
      { id: stripId(k), type: "raster", source: stripId(k), layout: { visibility }, paint: { "raster-opacity": 0.85, "raster-resampling": "nearest", "raster-fade-duration": 0 } },
      beneathLabels(map),
    );
  });
  rasterStrips = parts.slice(1).map((_, k) => stripId(k + 1));
  if (f.kind !== "sst") return;
  map.addSource("sst-iso", { type: "geojson", data: isothermGeoJSON(f) });
  map.addLayer(
    { id: "sst-iso", type: "line", source: "sst-iso", layout: { visibility }, paint: {
        "line-color": mapTheme() === "light" ? "#1c2a48" : "#f4f1e8",
        "line-width": ["case", ["get", "whole"], 0.8, 0.45] as maplibregl.ExpressionSpecification,
        "line-opacity": ["case", ["get", "whole"], 0.6, 0.4] as maplibregl.ExpressionSpecification,
      } },
    beneathLabels(map),
  );
}

/** The SST field's isotherms for its day (isothermStep), one feature per level, in the reader's unit: every 1 °C
 * (0.5 °C from April to November) or every 2 °F (1 °F), the whole degrees or even °F marked. */
function isothermGeoJSON(f: RasterField) {
  const values = f.values.map((v) => (v == null ? NaN : sstShown(v * f.scale)));
  const step = isothermStep(new Date(f.time)) * (sstF() ? 2 : 1);
  return {
    type: "FeatureCollection" as const,
    features: isotherms(values, f.grid, step).map(({ level, segs }) => ({
      type: "Feature" as const,
      properties: { level, whole: sstF() ? Math.round(level) % 2 === 0 : Number.isInteger(level) },
      geometry: { type: "MultiLineString" as const, coordinates: segs },
    })),
  };
}

/** Move the raster to another history frame: the image, the key, and an open value. */
async function showHistoryFrame(k: number): Promise<void> {
  const h = data.history;
  if (!h || k === histIndex) return;
  histIndex = k;
  if (k < 0) return hideRaster(); // a day the file does not hold: the map says so (syncHeld)
  if (h.lazy) {
    const f = await h.lazy.frame(k).catch((err) => (console.error(err), null));
    if (data.history !== h || histIndex !== k) return; // moved on while the day loaded
    if (!f) {
      histIndex = -1; // tried again when the time next moves
      mapToast("").close("This day did not load", 4000);
      return hideRaster();
    }
    data.raster = f;
  } else data.raster = historyRaster(h, k);
  await repaintRaster();
  await rasterVisibility();
}

/** The raster and its isotherms shown, or hidden on a day without a frame. */
async function rasterVisibility(): Promise<void> {
  const map = await mapReady();
  for (const id of [stripId(0), ...rasterStrips, "sst-iso"]) if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", rasterHidden() ? "none" : "visible");
}

/** The raster off the map, with its date in the key and its value in an open readout: none of another day's. */
async function hideRaster(): Promise<void> {
  const box = document.getElementById("map");
  if (box) renderPanel(box);
  refreshRasterPopup();
  await rasterVisibility();
}

/** An open readout, at the raster's frame. */
function refreshRasterPopup(): void {
  if (probePoint) refreshPopup();
  else if (popup && probeAt) popup.setHTML(rasterHidden() ? "not shown for this day" : ((data.raster && rasterText(data.raster, probeAt.lng, probeAt.lat)) ?? "no value on this day"));
}

/** The raster drawn again where it is (another frame, or the SST range switched): the key, the image, an open value. */
async function repaintRaster(): Promise<void> {
  if (!data.raster) return;
  const box = document.getElementById("map");
  if (box) renderPanel(box);
  const map = await mapReady();
  const src = map.getSource("field-raster") as maplibregl.ImageSource | undefined;
  if (src) {
    rasterParts(data.raster, META[data.raster.kind]).forEach((p, k) => (map.getSource(stripId(k)) as maplibregl.ImageSource | undefined)?.updateImage(p));
    if (data.raster.kind === "sst") (map.getSource("sst-iso") as maplibregl.GeoJSONSource | undefined)?.setData(isothermGeoJSON(data.raster));
  }
  refreshRasterPopup();
}

const fmtFrameDay = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" });

/** A raster's value at a point, with its age, and the day for a history frame. */
function rasterText(f: RasterField, lng: number, lat: number): string | null {
  const at = rasterValueAt(f, lng, lat);
  if (!at) return null;
  const meta = META[f.kind];
  const age = Number.isFinite(at.age) ? `, ${at.age.toFixed(1)}d old` : "";
  const day = data.history ? `<br><small>${fmtFrameDay.format(new Date(f.time))}</small>` : "";
  const v = f.kind === "sst" ? sstShown(at.v) : at.v;
  return `${v.toFixed(meta.digits)} ${f.kind === "sst" ? sstUnit() : meta.unit}${age}${day}`;
}

function rasterValueAt(f: RasterField, lng: number, lat: number): { v: number; age: number } | null {
  const i = Math.round((lng - f.grid.lon0) / f.grid.dlon);
  const j = Math.round((lat - f.grid.lat0) / f.grid.dlat);
  if (i < 0 || j < 0 || i >= f.grid.nx || j >= f.grid.ny) return null;
  const raw = f.values[j * f.grid.nx + i];
  return raw == null ? null : { v: raw * f.scale, age: f.age_days[j * f.grid.nx + i] ?? NaN };
}

/* ---------- Currents ---------- */

/** How the currents' direction is drawn: streamlines with streamlets (streamlets.ts) or an arrow per element. A link's
 * "flow=arrows" wins on load; the reader's choice is kept in this browser. Animation is off unless asked for. */
type FlowMode = "lines" | "arrows";
const FLOW_KEY = "lhzn-blue-cur-flow";
let flowMode: FlowMode = (() => {
  const q = new URLSearchParams(location.search).get("flow");
  if (q === "lines" || q === "arrows") return q;
  try {
    return localStorage.getItem(FLOW_KEY) === "arrows" ? "arrows" : "lines";
  } catch {
    return "lines";
  }
})();
/** Streamlets move by default ("anim=0" in the link stops them), unless the reader has asked for reduced motion. */
let flowAnimate = ((): boolean => {
  const a = new URLSearchParams(location.search).get("anim");
  if (a === "0" || a === "1") return a === "1";
  try {
    return !matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return true;
  }
})();
let flow: Streamlets | null = null;

/** Tell the page how the currents and waves are drawn, so its link carries the choice ("flow=arrows", "anim=0",
 * "wshade=height", "wl=0", "lines=smooth", "raw=1"). */
function announceFlow(): void {
  const params: [string, string][] = flowMode === "arrows" ? [["flow", "arrows"]] : flowAnimate ? [] : [["anim", "0"]];
  if (waveShade === "height") params.push(["wshade", "height"]);
  if (!windLines) params.push(["wl", "0"]);
  if (smoothLines) params.push(["lines", "smooth"]);
  if (rawReadouts) params.push(["raw", "1"]);
  if (cellEdges) params.push(["cells", "1"]);
  document.dispatchEvent(new CustomEvent("lhzn-flow", { detail: params }));
}

/* Waves: crests in place of the arrows (streamlets.ts, crest mode), the cells shaded by height or by peak period, and
 * optionally HRRR wind as light streamlines over the dark crests, so the two read apart (Ware, Kelley and Pilar draw
 * waves black and wind white). A link's "wshade=period" and "wl=1" win on load. */
type WaveShade = "height" | "period";
let waveShade: WaveShade = new URLSearchParams(location.search).get("wshade") === "height" ? "height" : "period";
let windLines = new URLSearchParams(location.search).get("wl") !== "0";
/** Lines and glyphs read their own model cell's value (raw), or, smoothed ("lines=smooth"), one interpolated between
 * cells. The shading is always each cell's own value. */
let smoothLines = smoothLink();
/** Readouts at the model's nearest hour rather than interpolated between its hours: a link's "raw=1" (which, before the
 * lines were raw by default, drew them raw too). */
const rawReadouts = new URLSearchParams(location.search).get("raw") === "1";
/** Model currents held only in coarse steps: their lines stay smoothed (streamlets.ts, rawLines). */
const coarseCurrents = (): boolean => active === "currents" && !!data.currents && !rawLines(data.currents.step_cms);
const linesRaw = (): boolean => !smoothLines && !coarseCurrents();
/** Cell edges: each model cell's outline (HRRR's and NWPS's grid cells, NECOFS's triangles or dual cells) in the map's
 * ink, faint, over the shading ("cells=1"; off by default), so the model's resolution can be read directly. */
let cellEdges = new URLSearchParams(location.search).get("cells") === "1";
let waveFlow: Streamlets | null = null;
let windFlow: Streamlets | null = null;
let windLineField: WindField | null = null;
const TP_STEP = 0.125; // s per int8 unit (the jobs' FIELD_TP_STEP)
const PERIOD_TOP = 14;
/** Peak period, s: pale to deep green on the light basemap and the reverse on the dark one, a hue apart from the
 * height scale's blue and wind's violet. */
const periodStops = (): [number, string][] =>
  mapTheme() === "light"
    ? [[0, "#fbfbe6"], [3, "#e4e9b8"], [5, "#b9d48a"], [7, "#7fb664"], [10, "#3f8a4a"], [14, "#1c5233"]]
    : [[0, "#17261c"], [3, "#21422d"], [5, "#2f6440"], [7, "#4f8f5a"], [10, "#8fc27f"], [14, "#dfeec2"]];
const tpDecoded = new WeakMap<WindField["frames"][number], Float32Array | null>();
/** A waves frame's peak period per cell, s (decoded once), or null for a frame without it. */
function waveTp(w: WindField, k: number): Float32Array | null {
  const f = w.frames[k];
  if (!f) return null;
  if (!tpDecoded.has(f)) {
    let out: Float32Array | null = null;
    if (f.tp) {
      const b = atob(f.tp);
      out = new Float32Array(b.length);
      for (let i = 0; i < b.length; i++) out[i] = ((b.charCodeAt(i) << 24) >> 24) * TP_STEP;
    }
    tpDecoded.set(f, out);
  }
  return tpDecoded.get(f)!;
}
const waveMeshes = new WeakMap<WindField["mesh"], ReturnType<typeof gridMesh>>();
const windMeshes = new WeakMap<WindField["mesh"], ReturnType<typeof gridMesh>>();
/** A grid's cells as triangles for tracing: the waves without the model's land cells, the wind over everything. */
function cellMesh(m: WindField["mesh"], waves: boolean): ReturnType<typeof gridMesh> {
  const cache = waves ? waveMeshes : windMeshes;
  let g = cache.get(m);
  if (!g) {
    g = m.tri ? dualMesh(m.centre_lon, m.centre_lat, m.tri) : gridMesh(m.nx, m.ny, m.corner_lon, m.corner_lat, waves ? m.land : undefined);
    cache.set(m, g);
  }
  return g;
}
/** Cell values onto the triangles that carry them. */
const spread = (vals: ArrayLike<number>, cell: Int32Array) => Float32Array.from(cell, (c) => vals[c] || 0); // a node without a value: still water

const GLYPH_KEY =
  `<span class="glyph-key" title="Crest marks: significant height, a bar per foot and a triangle per 5 feet">` +
  `<svg viewBox="0 0 12 10" width="12" height="10" aria-hidden="true"><path d="M1 9h10M6 9V4" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>1 ft ` +
  `<svg viewBox="0 0 12 10" width="12" height="10" aria-hidden="true"><path d="M1 9h10" stroke="currentColor" stroke-width="1.2"/><path d="M3.5 9L6 2.5 8.5 9z" fill="currentColor"/></svg>5 ft</span>`;

function waveSwitch(): string {
  const pick = (k: WaveShade, label: string, title: string) => `<button type="button" data-wshade="${k}" aria-pressed="${waveShade === k}" title="${title}">${label}</button>`;
  const wind = flowMode === "lines" && controls?.windField
    ? `<span class="field-range"><button type="button" data-wl aria-pressed="${windLines}" title="${data.wind?.model === "gfswave" ? "GFS" : "HRRR"} wind as light streamlines over the crests">wind</button></span>` : "";
  const nec = data.wind?.model === "necofs";
  const gw = data.wind?.model === "gfswave";
  const mpick = (k: "nwps" | "necofs", label: string, title: string) => `<button type="button" data-wmodel="${k}" aria-pressed="${nec === (k === "necofs")}" title="${title}">${label}</button>`;
  const model = controls?.setWaveModel
    ? `<span class="field-range" role="group" aria-label="Wave model">${mpick("necofs", "NECOFS", "NECOFS/UMASSD: mesh nodes 0.2 to 1.5 km apart, each over its dual cell")}${mpick("nwps", "NWPS", "NWS NWPS (SWAN): 1.8 km cells")}</span>` : "";
  return `${model}<span class="field-range" role="group" aria-label="Shading">${pick("height", "height", "Shade the cells by significant wave height")}${pick("period", "period", nec ? "Shade the cells by mean wave period (T0m1)" : gw ? "Shade the cells by the primary waves' mean period" : "Shade the cells by peak wave period")}</span>${wind}${flowMode === "lines" ? GLYPH_KEY : ""}`;
}

function waveNote(): string {
  return (flowMode === "lines" ? " Lines: crests, traced through the model's cells; marks give height (Ware et al. 2014)." : "") +
    (waveShade === "period" ? (data.wind?.model === "necofs" ? " Shading: mean period (T0m1), s." : data.wind?.model === "gfswave" ? " Shading: the primary waves' mean period, s." : " Shading: peak period, s.") : "") +
    (windLines && flowMode === "lines" ? (data.wind?.model === "gfswave" ? " Light lines: GFS wind, 0.25 degree cells." : " Light lines: HRRR wind, 3 km cells.") : "") +
    (controls?.measuredWaves?.().length ? " Gold rings: buoy readings, hollow after 90 min." : "");
}

/* Measured waves: a gold ring at each wave buoy (the site's colour for measurements), filled on the map's scale with
 * the buoy's height or dominant period at the page's time, hollow when the reading is more than OBS_STALE_S old, and
 * absent for hours ahead. The buoys report no direction, so the ring carries no crest. */
const OBS_STALE_S = 90 * 60;
const fmtObs = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", minute: "2-digit" });

/** A buoy's reading for the page's time: the hourly mean of this hour or the two before it, or the latest raw reading
 * when it is newer; null for hours ahead or with nothing in reach. */
function measuredAt(b: MeasuredWave): { t: number; hs: number; tp: number; stale: boolean } | null {
  const now = Date.now() / 1000;
  const t = fieldT ?? now;
  if (t > now + 1800) return null;
  const hour = Math.floor(t / 3600) * 3600;
  let best: { t: number; hs: number; tp: number } | null = null;
  for (let k = 0; k <= 2 && !best; k++) {
    const h = hour - k * 3600;
    const hs = b.hs?.at(h) ?? NaN;
    if (Number.isFinite(hs)) best = { t: h + 1800, hs, tp: b.tp?.at(h) ?? NaN };
  }
  const lt = b.last ? Date.parse(b.last.time) / 1000 : NaN;
  if (b.last?.hs_m != null && lt <= t + 600 && t - lt < 3 * 3600 && (!best || lt > best.t)) best = { t: lt, hs: b.last.hs_m, tp: b.last.tp_s ?? NaN };
  return best ? { ...best, stale: t - best.t > OBS_STALE_S } : null;
}

function measuredFeatures() {
  const list = isWaves() ? (controls?.measuredWaves?.() ?? []) : [];
  const features = [];
  for (const b of list) {
    const m = measuredAt(b);
    if (!m) continue;
    const v = waveShade === "period" ? m.tp : m.hs;
    features.push({
      type: "Feature" as const,
      properties: { id: b.id, v: Number.isFinite(v) ? v : 0, hollow: m.stale || !Number.isFinite(v) ? 1 : 0 },
      geometry: { type: "Point" as const, coordinates: [b.lon, b.lat] },
    });
  }
  return { type: "FeatureCollection" as const, features };
}

/** A ring's readout: the measurement, its time, the drawn model's value in the buoy's cell, and the buoy's Waves plot. */
function measuredText(w: WindField, id: string): string | null {
  const b = controls?.measuredWaves?.().find((x) => x.id === id);
  const m = b ? measuredAt(b) : null;
  if (!b || !m) return null;
  const ft = (h: number) => `${(h * 3.28084).toFixed(1)} ft`;
  const sec = (s: number) => (Number.isFinite(s) && s > 0 ? `, ${s.toFixed(1)} s` : "");
  const cell = nearestCell(w.mesh, b.lon, b.lat, w.mesh.cell_km ?? 2);
  let model = "";
  if (cell >= 0 && windFrame >= 0 && !w.mesh.land[cell]) {
    const { u, v } = windUV(w, windFrame);
    const tp = waveTp(w, windFrame);
    const h = Math.hypot(u[cell], v[cell]);
    if (Number.isFinite(h)) model = `<br><small>${waveName(w)} in this cell: ${ft(h)}${sec(tp ? tp[cell] : NaN)}</small>`;
  }
  return `<b>Measured at ${b.name}</b><br>${ft(m.hs)}${sec(m.tp)} at ${fmtObs.format(new Date(m.t * 1000))}${m.stale ? " (more than 90 minutes old)" : ""}` +
    `${model}<br><small><a href="${b.href}">Waves plot: measured against the models</a></small>`;
}

/** The HRRR wind lines over the crests at the page's time. */
function paintWindLines(): void {
  if (!windFlow || !windLineField) return;
  const k = windFrameAt(windLineField);
  if (k < 0) return windFlow.setField(null, null);
  const { u, v } = windUV(windLineField, k);
  const g = cellMesh(windLineField.mesh, false);
  windFlow.setField(spread(u, g.cell), spread(v, g.cell));
}

/** The smoothing switch, off by default: the lines follow each model cell's own value. */
function smoothSwitch(): string {
  if (coarseCurrents())
    return `<span class="field-range"><button type="button" disabled aria-pressed="true" title="Smoothed: this file holds the currents in ${data.currents!.step_cms} cm/s steps, too coarse for the direction of slow water cell by cell">smoothed</button></span>`;
  return `<span class="field-range"><button type="button" data-smooth aria-pressed="${smoothLines}" title="Interpolate the lines between cells; off, each follows its own cell's value and turns at the cells' edges">smoothed</button></span>`;
}

function flowSwitch(): string {
  const pick = (k: FlowMode, label: string, title: string) => `<button type="button" data-flow="${k}" aria-pressed="${flowMode === k}" title="${title}">${label}</button>`;
  const anim = flowMode === "lines"
    ? `<span class="field-range"><button type="button" data-anim aria-pressed="${flowAnimate}" title="Move the streamlets at the flow's own speed">${flowAnimate ? "pause" : "animate"}</button></span>` : "";
  const cells = `<span class="field-range"><button type="button" data-cells aria-pressed="${cellEdges}" title="Outline each model cell, to show the model's resolution">cells</button></span>`;
  return `<span class="field-range" role="group" aria-label="Direction">${pick("lines", "lines", "Streamlines: direction along evenly spaced lines")}${pick("arrows", "arrows", "An arrow at each model element")}</span>${anim}${flowMode === "lines" ? smoothSwitch() : ""}${cells}`;
}

const FLOW_NOTE = " Lines: streamlines through the model's triangles; marks move at the current's speed.";
const WIND_NOTE = " Lines: streamlines through HRRR's 3 km cells; marks move at the wind's speed.";
const GFS_WIND_NOTE = " Lines: streamlines between the centers of GFS's 0.25 degree cells; marks move at the wind's speed.";
const DOPPIO_FLOW_NOTE = " Lines: streamlines through the model's 7 km cells; marks move at the current's speed.";
const RADAR_NOTE = " Lines: streamlines through the radar's 1 km cells, only where the hour has a total and its geometry is sound (GDOP up to 1.0); they stop at gaps and never bridge them. Marks move at the measured speed.";

function arrowImage(map: maplibregl.Map): void {
  if (map.hasImage("cur-arrow")) return;
  const size = 32;
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const g = c.getContext("2d")!;
  g.fillStyle = "#000";
  g.beginPath();
  // An arrow pointing up (north); the layer rotates it to the flow's heading.
  g.moveTo(16, 2);
  g.lineTo(25, 16);
  g.lineTo(19, 15);
  g.lineTo(19, 30);
  g.lineTo(13, 30);
  g.lineTo(13, 15);
  g.lineTo(7, 16);
  g.closePath();
  g.fill();
  map.addImage("cur-arrow", g.getImageData(0, 0, size, size), { sdf: true });
}

const meshGeoJSON = (m: CurrentsMesh) => ({
  type: "FeatureCollection" as const,
  features: m.triangles.map((t, i) => ({
    type: "Feature" as const,
    id: i,
    properties: {},
    geometry: { type: "Polygon" as const, coordinates: [[m.nodes[t[0]], m.nodes[t[1]], m.nodes[t[2]], m.nodes[t[0]]]] },
  })),
});

function pointsGeoJSON(m: CurrentsMesh, c: CurrentsField, k: number) {
  if (k < 0) return { type: "FeatureCollection" as const, features: [] };
  const u = c.u[k];
  const v = c.v[k];
  return {
    type: "FeatureCollection" as const,
    features: m.centres.map((p, i) => ({
      type: "Feature" as const,
      properties: { level: m.arrow_level[i], s: Math.hypot(u[i], v[i]), d: (Math.atan2(u[i], v[i]) * 180) / Math.PI },
      geometry: { type: "Point" as const, coordinates: p },
    })).filter((f) => f.properties.level !== 255), // 255: the second triangle of a cell, no arrow of its own
  };
}

function addCurrents(map: maplibregl.Map, m: CurrentsMesh, c: CurrentsField): void {
  const meta = META.currents;
  range = meta.range!;
  arrowImage(map);
  map.addSource("cur-mesh", { type: "geojson", data: meshGeoJSON(m) });
  map.addSource("cur-points", { type: "geojson", data: pointsGeoJSON(m, c, frame) });
  map.addLayer(
    {
      id: "cur-fill",
      type: "fill",
      source: "cur-mesh",
      paint: {
        "fill-color": curFill(),
        "fill-opacity": ["case", ["==", ["feature-state", "s"], null], 0, 0.85] as maplibregl.ExpressionSpecification,
        "fill-antialias": false,
      },
    },
    beneathLabels(map),
  );
  // Arrows: level 0 shows at the widest zoom; each zoom step lets the next level in, so spacing stays even.
  const shown = (level: number): maplibregl.ExpressionSpecification => ["case", ["<=", ["get", "level"], level], 0.6, 0];
  map.addLayer({
    id: "cur-arrows",
    type: "symbol",
    source: "cur-points",
    layout: {
      "icon-image": "cur-arrow",
      "icon-rotate": ["get", "d"],
      "icon-rotation-alignment": "map",
      "icon-allow-overlap": true,
      "icon-ignore-placement": true,
      "icon-size": ["interpolate", ["linear"], ["get", "s"], 0, 0.24, 40, 0.35, 120, 0.58],
    },
    paint: {
      "icon-color": mapTheme() === "light" ? "#1c2a48" : "#f4f1e8",
      "icon-opacity": ["step", ["zoom"], shown(0), 8.6, shown(1), 9.4, shown(2), 10.2, shown(3), 11, shown(4), 11.8, shown(5), 12.6, shown(6)] as maplibregl.ExpressionSpecification,
    },
  });
  if (flowMode === "lines") {
    map.setLayoutProperty("cur-arrows", "visibility", "none");
    flow = new Streamlets(map, m);
    flow.setRaw(linesRaw());
    const light = mapTheme() === "light";
    flow.setStyle(light ? "#1c2a48" : "#f4f1e8", light ? "#fbf8f1" : "#10182a");
    flow.setAnimate(flowAnimate);
  }
  announceFlow();
  paintFrame(map);
}

/** Shade each triangle by speed at the current frame (none outside the model run), and move the arrows. */
function paintFrame(map: maplibregl.Map): void {
  const { mesh: m, currents: c } = data;
  if (!m || !c || !map.getSource("cur-mesh")) return;
  if (frame < 0) {
    for (let i = 0; i < m.triangles.length; i++) map.setFeatureState({ source: "cur-mesh", id: i }, { s: null });
  } else {
    const u = c.u[frame];
    const v = c.v[frame];
    for (let i = 0; i < u.length; i++) map.setFeatureState({ source: "cur-mesh", id: i }, { s: Math.hypot(u[i], v[i]) });
  }
  flow?.setField(frame >= 0 ? c.u[frame] : null, frame >= 0 ? c.v[frame] : null);
  (map.getSource("cur-points") as maplibregl.GeoJSONSource).setData(pointsGeoJSON(m, c, frame));
  refreshPopup();
}

const fmtProbe = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric" });

/** A current's value at one element for the frame shown, in the reader's unit, with its time. */
function currentText(c: CurrentsField, id: number): string {
  if (frame < 0) return "no model hour at this time";
  const u = c.u[frame][id];
  const v = c.v[frame][id];
  const deg = ((Math.atan2(u, v) * 180) / Math.PI + 360) % 360;
  const sp = controls?.speed ?? { label: "cm/s", perCms: 1, digits: 0 };
  const t = fmtProbe.format(new Date(Date.parse(c.t0) + frame * c.step * 1000));
  return `${(Math.hypot(u, v) * sp.perCms).toFixed(sp.digits + 1)} ${sp.label} toward ${Math.round(deg)}&deg;<br><small>${t}, model</small>`;
}

/* ---------- HF radar (measured surface currents) ---------- */

/** Above this GDOP a total is flagged as weak geometry: the two sites see the cell at a narrow angle, so the vector is
 * less certain. The network itself drops totals above 1.25. Fixed here and stated in the readout and the method. */
export const WEAK_GDOP = 1.0;

const radarDecoded = new WeakMap<RadarField["frames"][number], { u: Float32Array; v: Float32Array; g: Float32Array }>();

/** A frame's east and north in cm/s per listed cell, NaN where that hour has no total, and each total's GDOP (NaN
 * where the file has none); decoded once. */
export function radarUV(r: RadarField, k: number): { u: Float32Array; v: Float32Array; g: Float32Array } {
  const f = r.frames[k];
  let uv = radarDecoded.get(f);
  if (!uv) {
    const dec = (s: string) => {
      const b = atob(s);
      const out = new Float32Array(b.length);
      for (let i = 0; i < b.length; i++) {
        const q = (b.charCodeAt(i) << 24) >> 24; // int8
        out[i] = q === r.encoding.missing ? NaN : q * r.encoding.step * 100;
      }
      return out;
    };
    const g = new Float32Array(r.cells.length).fill(NaN);
    if (f.g) {
      const b = atob(f.g);
      const miss = r.encoding.gdop_missing ?? 255;
      for (let i = 0; i < b.length; i++) if (b.charCodeAt(i) !== miss) g[i] = b.charCodeAt(i) * (r.encoding.gdop_step ?? 0.01);
    }
    uv = { u: dec(f.u), v: dec(f.v), g };
    radarDecoded.set(f, uv);
  }
  return uv;
}

const radarIndex = new WeakMap<RadarField, Map<number, number>>();

/** A total's flags for an hour: at the edge of that hour's coverage (a side neighbour without a total, or outside the
 * file's cells), and its GDOP where the file has it. */
export function radarQuality(r: RadarField, k: number, id: number): { edge: boolean; gdop: number; weak: boolean } {
  let index = radarIndex.get(r);
  if (!index) {
    index = new Map(r.cells.map((c, i) => [c, i]));
    radarIndex.set(r, index);
  }
  const { u, g } = radarUV(r, k);
  const { nx, ny } = r.grid;
  const c = r.cells[id];
  const i = c % nx;
  const j = Math.floor(c / nx);
  const edge = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([di, dj]) => {
    const ii = i + di;
    const jj = j + dj;
    if (ii < 0 || jj < 0 || ii >= nx || jj >= ny) return true;
    const n = index!.get(jj * nx + ii);
    return n == null || !Number.isFinite(u[n]);
  });
  return { edge, gdop: g[id], weak: g[id] > WEAK_GDOP };
}

/** The listed cell holding a point (its centre within half a cell each way), or -1. */
export function radarCellAt(r: RadarField, lng: number, lat: number): number {
  const { lon0, lat0, dlon, dlat, nx, ny } = r.grid;
  const i = Math.round((lng - lon0) / dlon);
  const j = Math.round((lat - lat0) / dlat);
  if (i < 0 || j < 0 || i >= nx || j >= ny) return -1;
  return r.cells.indexOf(j * nx + i);
}

/** How old the newest radar hour may be and still stand in for "now": the totals reach the server some 4 to 6 hours
 * late, so at "now" the layer shows that newest hour, with its age, rather than nothing. */
const RADAR_NOW_HOURS = 12;

/** The hour for the timeline's time: the nearest, or -1 when none is within half an hour (the radar is hourly). At
 * "now" (no time picked), the newest hour when it is under RADAR_NOW_HOURS old. */
function radarFrameAt(r: RadarField): number {
  if (fieldT == null) {
    const k = r.frames.length - 1;
    return k >= 0 && Date.now() / 1000 - Date.parse(r.frames[k].valid_time) / 1000 < RADAR_NOW_HOURS * 3600 ? k : -1;
  }
  const t = fieldT;
  let best = -1;
  let gap = Infinity;
  r.frames.forEach((f, k) => {
    const d = Math.abs(Date.parse(f.valid_time) / 1000 - t);
    if (d < gap) [best, gap] = [k, d];
  });
  return gap <= 1800 ? best : -1;
}

/** ", 5 h ago" when the radar hour shown stands in for "now" and is an hour or more old; "" otherwise. */
function radarAge(r: RadarField, k: number): string {
  if (fieldT != null || k < 0) return "";
  const h = Math.round((Date.now() - Date.parse(r.frames[k].valid_time)) / 3600e3);
  return h >= 1 ? `, ${h} h ago` : "";
}

/** Each listed cell as its own square on the radar's grid (centre plus and minus half a step). */
function radarCellsGeoJSON(r: RadarField) {
  const { lon0, lat0, dlon, dlat, nx } = r.grid;
  return {
    type: "FeatureCollection" as const,
    features: r.cells.map((c, id) => {
      const x = lon0 + (c % nx) * dlon;
      const y = lat0 + Math.floor(c / nx) * dlat;
      const [w, e, s, n] = [x - dlon / 2, x + dlon / 2, y - dlat / 2, y + dlat / 2];
      return { type: "Feature" as const, id, properties: {}, geometry: { type: "Polygon" as const, coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] } };
    }),
  };
}

/** Arrows at the cells with a total that hour; level 0 every 4th cell each way, 1 every 2nd, 2 the rest, so the
 * spacing stays even as the map zooms in. */
function radarPointsGeoJSON(r: RadarField, k: number) {
  if (k < 0) return { type: "FeatureCollection" as const, features: [] };
  const { lon0, lat0, dlon, dlat, nx } = r.grid;
  const { u, v } = radarUV(r, k);
  const features = [];
  for (let id = 0; id < r.cells.length; id++) {
    if (!Number.isFinite(u[id])) continue;
    const i = r.cells[id] % nx;
    const j = Math.floor(r.cells[id] / nx);
    const level = i % 4 === 0 && j % 4 === 0 ? 0 : i % 2 === 0 && j % 2 === 0 ? 1 : 2;
    features.push({
      type: "Feature" as const,
      properties: { level, s: Math.hypot(u[id], v[id]), d: (Math.atan2(u[id], v[id]) * 180) / Math.PI },
      geometry: { type: "Point" as const, coordinates: [lon0 + i * dlon, lat0 + j * dlat] },
    });
  }
  return { type: "FeatureCollection" as const, features };
}

/** The radar's listed cells as triangles for the streamlines (two per square, corners shared), and for each triangle
 * the listed cell it belongs to. */
const radarMeshes = new WeakMap<RadarField, { mesh: ReturnType<typeof gridMesh>["mesh"]; cell: Int32Array }>();
function radarMesh(r: RadarField): { mesh: ReturnType<typeof gridMesh>["mesh"]; cell: Int32Array } {
  let m = radarMeshes.get(r);
  if (m) return m;
  const { lon0, lat0, dlon, dlat, nx, ny } = r.grid;
  const cx: number[] = [];
  const cy: number[] = [];
  for (let j = 0; j <= ny; j++)
    for (let i = 0; i <= nx; i++) {
      cx.push(lon0 + (i - 0.5) * dlon);
      cy.push(lat0 + (j - 0.5) * dlat);
    }
  const skip = new Uint8Array(nx * ny).fill(1);
  const listed = new Int32Array(nx * ny).fill(-1);
  r.cells.forEach((c, id) => {
    skip[c] = 0;
    listed[c] = id;
  });
  const g = gridMesh(nx, ny, cx, cy, skip);
  m = { mesh: g.mesh, cell: Int32Array.from(g.cell, (c) => listed[c]) };
  radarMeshes.set(r, m);
  return m;
}

/** The hour's measured current per triangle for the streamlines, cm/s: NaN (a gap the lines stop at) where the hour
 * has no total and where its geometry is weak (GDOP above WEAK_GDOP). */
function radarLineField(r: RadarField, k: number): { u: Float32Array; v: Float32Array } {
  const { u, v, g } = radarUV(r, k);
  const { cell } = radarMesh(r);
  const ok = (id: number) => Number.isFinite(u[id]) && !(g[id] > WEAK_GDOP);
  return {
    u: Float32Array.from(cell, (id) => (ok(id) ? u[id] : NaN)),
    v: Float32Array.from(cell, (id) => (ok(id) ? v[id] : NaN)),
  };
}

function addRadar(map: maplibregl.Map, r: RadarField): void {
  range = META.radar.range!;
  arrowImage(map);
  map.addSource("radar-cells", { type: "geojson", data: radarCellsGeoJSON(r) });
  map.addSource("radar-points", { type: "geojson", data: radarPointsGeoJSON(r, radarFrame) });
  map.addLayer(
    {
      id: "radar-fill",
      type: "fill",
      source: "radar-cells",
      paint: {
        "fill-color": goldFill(),
        "fill-opacity": ["case", ["==", ["feature-state", "s"], null], 0, 0.85] as maplibregl.ExpressionSpecification,
        "fill-antialias": false,
      },
    },
    beneathLabels(map),
  );
  const shown = (level: number): maplibregl.ExpressionSpecification => ["case", ["<=", ["get", "level"], level], 0.9, 0];
  map.addLayer({
    id: "radar-arrows",
    type: "symbol",
    source: "radar-points",
    layout: {
      "icon-image": "cur-arrow",
      "icon-rotate": ["get", "d"],
      "icon-rotation-alignment": "map",
      "icon-allow-overlap": true,
      "icon-ignore-placement": true,
      "icon-size": ["interpolate", ["linear"], ["get", "s"], 0, 0.28, 40, 0.42, 120, 0.7],
    },
    paint: {
      "icon-color": mapTheme() === "light" ? "#1c2a48" : "#f4f1e8",
      "icon-opacity": ["step", ["zoom"], shown(0), 10.2, shown(1), 11.4, shown(2)] as maplibregl.ExpressionSpecification,
    },
  });
  if (flowMode === "lines") {
    // Streamlines through the radar's own 1 km cells, in the map's ink over the gold, as the model currents are drawn;
    // only where the hour has a total with sound geometry, so no line bridges a gap or rests on a doubtful vector.
    map.setLayoutProperty("radar-arrows", "visibility", "none");
    flow = new Streamlets(map, radarMesh(r).mesh);
    flow.setRaw(linesRaw());
    const light = mapTheme() === "light";
    flow.setStyle(light ? "#1c2a48" : "#f4f1e8", light ? "#fbf8f1" : "#10182a");
    flow.setAnimate(flowAnimate);
  }
  announceFlow();
  paintRadar(map);
}

/** Shade each cell by speed at the hour shown (cells with no total that hour stay empty), and move the arrows. */
function paintRadar(map: maplibregl.Map): void {
  const r = data.radar;
  if (!r || !map.getSource("radar-cells")) return;
  const uv = radarFrame >= 0 ? radarUV(r, radarFrame) : null;
  for (let id = 0; id < r.cells.length; id++) {
    const s = uv && Number.isFinite(uv.u[id]) ? Math.hypot(uv.u[id], uv.v[id]) : null;
    map.setFeatureState({ source: "radar-cells", id }, { s });
  }
  (map.getSource("radar-points") as maplibregl.GeoJSONSource).setData(radarPointsGeoJSON(r, radarFrame));
  if (flow) {
    const f = radarFrame >= 0 ? radarLineField(r, radarFrame) : null;
    flow.setField(f?.u ?? null, f?.v ?? null);
  }
  refreshPopup();
}

/** A cell's measured current for the hour shown, in the reader's unit, with its time. */
function radarText(r: RadarField, id: number): string {
  if (radarFrame < 0) return "no radar hour at this time";
  const { u, v } = radarUV(r, radarFrame);
  const t = fmtProbe.format(new Date(r.frames[radarFrame].valid_time)) + radarAge(r, radarFrame);
  if (!Number.isFinite(u[id])) return `no total in this cell<br><small>${t}, HF radar</small>`;
  const deg = ((Math.atan2(u[id], v[id]) * 180) / Math.PI + 360) % 360;
  const sp = controls?.speed ?? { label: "cm/s", perCms: 1, digits: 0 };
  const q = radarQuality(r, radarFrame, id);
  const flags = [
    q.edge ? "Edge of coverage this hour: the sites' beams reach this cell at their limit." : "",
    q.weak ? `Weak geometry (GDOP ${q.gdop.toFixed(2)}, above ${WEAK_GDOP.toFixed(1)}): the two sites see this cell at a narrow angle, so the speed and direction are less certain.` : "",
  ].filter(Boolean);
  const flagHtml = flags.length ? `<br><small class="pop-flag">${flags.join("<br>")}</small>` : "";
  return `${(Math.hypot(u[id], v[id]) * sp.perCms).toFixed(sp.digits + 1)} ${sp.label} toward ${Math.round(deg)}&deg;<br><small>${t}, measured (HF radar)${Number.isFinite(q.gdop) && !q.weak ? `, GDOP ${q.gdop.toFixed(2)}` : ""}</small>${flagHtml}`;
}

/* ---------- Wind (HRRR) ---------- */

const windDecoded = new WeakMap<WindField["frames"][number], { u: Float32Array; v: Float32Array }>();

/** A frame's east and north components in m/s (decoded once). */
function windUV(w: WindField, k: number): { u: Float32Array; v: Float32Array } {
  const f = w.frames[k];
  let uv = windDecoded.get(f);
  if (!uv) {
    const dec = (s: string) => {
      const b = atob(s);
      const out = new Float32Array(b.length);
      for (let i = 0; i < b.length; i++) out[i] = ((b.charCodeAt(i) << 24) >> 24) * w.encoding.step; // int8
      return out;
    };
    uv = { u: dec(f.u), v: dec(f.v) };
    windDecoded.set(f, uv);
  }
  return uv;
}

/** The frame for the timeline's time: the nearest valid hour, or -1 when HRRR has none within the hour. */
function windFrameAt(w: WindField): number {
  const t = fieldT ?? Date.now() / 1000;
  let best = -1;
  let gap = Infinity;
  w.frames.forEach((f, k) => {
    const d = Math.abs(Date.parse(f.valid_time) / 1000 - t);
    if (d < gap) [best, gap] = [k, d];
  });
  return gap <= (w.reach ?? 3600) ? best : -1;
}

/** Cells the model counts as land but that touch a water cell (any of the 8 around): harbours, coves and the shore,
 * where HRRR's 3 km cells straddle the coastline. They are drawn like water cells; only inland cells are faint. */
const shoreCells = new WeakMap<WindField["mesh"], Uint8Array>();
function shoreOf(m: WindField["mesh"]): Uint8Array {
  let s = shoreCells.get(m);
  if (s) return s;
  s = new Uint8Array(m.land.length);
  if (m.tri) {
    shoreCells.set(m, s); // NECOFS's nodes: no land cells
    return s;
  }
  for (let j = 0; j < m.ny; j++) {
    for (let i = 0; i < m.nx; i++) {
      const id = j * m.nx + i;
      if (!m.land[id]) continue;
      for (let dj = -1; dj <= 1 && !s[id]; dj++) {
        for (let di = -1; di <= 1; di++) {
          const jj = j + dj;
          const ii = i + di;
          if (jj >= 0 && jj < m.ny && ii >= 0 && ii < m.nx && !m.land[jj * m.nx + ii]) {
            s[id] = 1;
            break;
          }
        }
      }
    }
  }
  shoreCells.set(m, s);
  return s;
}

/** Each HRRR cell as its own quadrilateral, from the corners the job published. */
function windCellsGeoJSON(w: WindField) {
  const { nx, ny, corner_lon: x, corner_lat: y, land: isLand } = w.mesh;
  const shore = shoreOf(w.mesh);
  const land = isLand.map((v, i) => (v && !shore[i] ? 1 : 0)); // inland only: shore cells draw as water
  const c = (j: number, i: number) => [x[j * (nx + 1) + i], y[j * (nx + 1) + i]];
  const features = [];
  if (w.mesh.rings) {
    // NECOFS: each node's median dual cell.
    const cells = w.mesh.rings.flatMap((ring, id) =>
      ring.length > 3 ? [{ type: "Feature" as const, id, properties: { land: 0 }, geometry: { type: "Polygon" as const, coordinates: [ring] } }] : []);
    return { type: "FeatureCollection" as const, features: cells };
  }
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const id = j * nx + i;
      features.push({
        type: "Feature" as const,
        id,
        properties: { land: land[id] },
        geometry: { type: "Polygon" as const, coordinates: [[c(j, i), c(j, i + 1), c(j + 1, i + 1), c(j + 1, i), c(j, i)]] },
      });
    }
  }
  return { type: "FeatureCollection" as const, features };
}

function windPointsGeoJSON(w: WindField, k: number) {
  const m = w.mesh;
  const shore = shoreOf(m);
  const uv = k >= 0 ? windUV(w, k) : null;
  return {
    type: "FeatureCollection" as const,
    features: uv
      ? m.centre_lon.map((lon, i) => ({
          type: "Feature" as const,
          properties: { level: m.arrow_level[i], land: m.land[i] && !shore[i] ? 1 : 0, s: Math.hypot(uv.u[i], uv.v[i]), d: (Math.atan2(uv.u[i], uv.v[i]) * 180) / Math.PI },
          geometry: { type: "Point" as const, coordinates: [lon, m.centre_lat[i]] },
        })).filter((f) => Number.isFinite(f.properties.s))
      : [],
  };
}

/** The wind colour expression on a speed in m/s. */
function windColour(s: maplibregl.ExpressionSpecification): maplibregl.ExpressionSpecification {
  return ["interpolate", ["linear"], s, ...vecStops().flat()] as maplibregl.ExpressionSpecification;
}

function addWind(map: maplibregl.Map, w: WindField): void {
  range = META[isWaves() ? "waves" : "wind"].range!;
  arrowImage(map);
  map.addSource("wind-cells", { type: "geojson", data: windCellsGeoJSON(w) });
  map.addSource("wind-points", { type: "geojson", data: windPointsGeoJSON(w, windFrame) });
  const land = (water: number, onLand: number): maplibregl.ExpressionSpecification => ["case", ["==", ["get", "land"], 1], onLand, water];
  map.addLayer(
    {
      id: "wind-fill",
      type: "fill",
      source: "wind-cells",
      paint: {
        "fill-color": windColour(["coalesce", ["feature-state", "s"], 0]),
        "fill-opacity": ["case", ["==", ["feature-state", "s"], null], 0, ["==", ["get", "land"], 1], isWaves() ? 0 : 0.72, 0.72] as maplibregl.ExpressionSpecification,
        "fill-antialias": false,
      },
    },
    beneathLabels(map),
  );
  const shown = (level: number): maplibregl.ExpressionSpecification => ["case", ["<=", ["get", "level"], level], isWaves() ? land(0.9, 0.3) : 0.9, 0];
  map.addLayer({
    id: "wind-arrows",
    type: "symbol",
    source: "wind-points",
    layout: {
      "icon-image": "cur-arrow",
      "icon-rotate": ["get", "d"],
      "icon-rotation-alignment": "map",
      "icon-allow-overlap": true,
      "icon-ignore-placement": true,
      "icon-size": (isWaves() ? ["interpolate", ["linear"], ["get", "s"], 0, 0.3, 1, 0.5, 2.5, 0.72] : ["interpolate", ["linear"], ["get", "s"], 0, 0.3, 5, 0.46, 15, 0.72]) as maplibregl.ExpressionSpecification,
    },
    paint: {
      // One colour per theme, never switching by speed.
      "icon-color": mapTheme() === "light" ? "#1c2a48" : "#f4f1e8",
      "icon-opacity": ["step", ["zoom"], shown(0), 8.6, shown(1), 9.4, shown(2), 10.2, shown(3), 11, shown(6)] as maplibregl.ExpressionSpecification,
    },
  });
  if (isWaves() && flowMode === "lines") {
    map.setLayoutProperty("wind-arrows", "visibility", "none");
    const light = mapTheme() === "light";
    const crests = new Streamlets(map, cellMesh(w.mesh, true).mesh, { mode: "crest", floor: 0.05, glyph: 3.28084 });
    crests.setRaw(linesRaw());
    crests.setStyle(light ? "#1c2a48" : "#f4f1e8", light ? "#fbf8f1" : "#10182a", 0.5);
    crests.setAnimate(flowAnimate);
    waveFlow = crests;
    const load = controls?.windField;
    if (windLines && load) {
      void load().then((hw) => {
        if (!hw || waveFlow !== crests) return; // the layer was redrawn meanwhile
        windLineField = hw;
        // Light lines over the dark crests (and the reverse on the dark theme), so the two layers read apart.
        windFlow = new Streamlets(map, cellMesh(hw.mesh, false).mesh, { floor: 0.5, crossS: 2 });
        windFlow.setRaw(linesRaw());
        windFlow.setStyle(light ? "#ffffff" : "#0b1424", light ? "#1c2a48" : "#f4f1e8", 0.55);
        windFlow.setAnimate(flowAnimate);
        paintWindLines();
      });
    }
  }
  if (!isWaves() && flowMode === "lines") {
    // Wind: HRRR streamlines traced through its own 3 km cells in place of the arrows, the marks moving at the wind's
    // speed (one speed-up for every line). Drawn light with a dark rim (dark on the dark theme), as over the waves, so
    // wind never reads as the currents' dark ink.
    map.setLayoutProperty("wind-arrows", "visibility", "none");
    const light = mapTheme() === "light";
    windLineField = w;
    windFlow = new Streamlets(map, cellMesh(w.mesh, false).mesh, { floor: 0.5, crossS: 2 });
    windFlow.setRaw(linesRaw());
    windFlow.setStyle(light ? "#ffffff" : "#0b1424", light ? "#1c2a48" : "#f4f1e8", 0.55);
    windFlow.setAnimate(flowAnimate);
    announceFlow();
  }
  if (isWaves() && controls?.measuredWaves) {
    const gold = getComputedStyle(document.documentElement).getPropertyValue("--now").trim() || "#d8a23a";
    map.addSource("wave-obs", { type: "geojson", data: measuredFeatures() });
    map.addLayer({
      id: "wave-obs",
      type: "circle",
      source: "wave-obs",
      paint: {
        // Wide enough to show around the station's own pin, which sits on top.
        "circle-radius": 13,
        "circle-color": windColour(["get", "v"]),
        "circle-opacity": ["case", ["==", ["get", "hollow"], 1], 0, 1] as maplibregl.ExpressionSpecification,
        "circle-stroke-color": gold,
        "circle-stroke-width": 2.5,
      },
    });
  }
  if (isWaves()) announceFlow();
  paintWind(map);
}

/** Shade each cell by speed at the frame shown (none outside HRRR's hours), and move the arrows. */
function paintWind(map: maplibregl.Map): void {
  const w = data.wind;
  if (!w || !map.getSource("wind-cells")) return;
  const n = w.mesh.nx * w.mesh.ny;
  if (windFrame < 0) {
    for (let i = 0; i < n; i++) map.setFeatureState({ source: "wind-cells", id: i }, { s: null });
  } else {
    const { u, v } = windUV(w, windFrame);
    // Waves by period: the frame's peak period where it has one (none drawn for a frame from an older run).
    const tp = isWaves() && waveShade === "period" ? waveTp(w, windFrame) : null;
    const byPeriod = isWaves() && waveShade === "period";
    for (let i = 0; i < n; i++) {
      const s = byPeriod ? (tp ? tp[i] : null) : Math.hypot(u[i], v[i]);
      map.setFeatureState({ source: "wind-cells", id: i }, { s: s != null && Number.isFinite(s) ? s : null });
    }
  }
  if (waveFlow) {
    if (windFrame < 0) waveFlow.setField(null, null);
    else {
      const { u, v } = windUV(w, windFrame);
      const g = cellMesh(w.mesh, true);
      waveFlow.setField(spread(u, g.cell), spread(v, g.cell));
    }
  }
  paintWindLines();
  (map.getSource("wave-obs") as maplibregl.GeoJSONSource | undefined)?.setData(measuredFeatures());
  (map.getSource("wind-points") as maplibregl.GeoJSONSource).setData(windPointsGeoJSON(w, windFrame));
  refreshPopup();
}

/** The reader's unit for wind, from the page's speed setting (given per cm/s for currents). */
function windUnit(): { label: string; perMs: number; digits: number } {
  const sp = controls?.speed;
  if (!sp) return { label: "kt", perMs: 1 / 0.514444, digits: 0 };
  return { label: sp.label, perMs: sp.perCms * 100, digits: sp.label === "m/s" ? 1 : 0 };
}


/** One cell's wind for the frame shown: speed in the reader's unit and the direction it blows from. */
function windText(w: WindField, id: number): string {
  if (isWaves()) return waveText(w, id);
  if (windFrame < 0) return `no ${windName(w)} hour at this time`;
  const f = w.frames[windFrame];
  const { u, v } = windUV(w, windFrame);
  const from = ((Math.atan2(-u[id], -v[id]) * 180) / Math.PI + 360) % 360;
  const un = windUnit();
  const land = w.mesh.land[id] ? ", land cell" : "";
  return `${(Math.hypot(u[id], v[id]) * un.perMs).toFixed(un.digits)} ${un.label} from ${compass16(from)} (${Math.round(from)}&deg;)<br><small>${fmtProbe.format(new Date(f.valid_time))}, ${windName(w)} ${f.cycle.slice(11, 13)}Z run, ${f.lead} h ahead${land}</small>`;
}

/** One cell's waves for the frame shown: significant height (ft and m) and the direction they come from. */
function waveText(w: WindField, id: number): string {
  if (windFrame < 0) return `no ${waveName(w)} hour at this time`;
  if (w.mesh.land[id]) return "land in the wave model";
  const f = w.frames[windFrame];
  const { u, v } = windUV(w, windFrame);
  const h = Math.hypot(u[id], v[id]);
  if (!Number.isFinite(h)) return `no ${waveName(w)} value in this cell`;
  const from = ((Math.atan2(-u[id], -v[id]) * 180) / Math.PI + 360) % 360;
  const tp = waveTp(w, windFrame);
  const period = tp && tp[id] > 0 ? `, ${tp[id].toFixed(1)} s` : "";
  return `${(h * 3.28084).toFixed(1)} ft (${h.toFixed(2)} m)${period} from ${compass16(from)}<br><small>${fmtProbe.format(new Date(f.valid_time))}, ${waveName(w)} ${runText(f)}, model</small>`;
}

/* ---------- Wind against tide ---------- */

const WAT_LABELS = ["", "Current steepening the waves", "Steep, short seas likely", "Breaking seas likely", "Waves blocked by the current"];
const WAT_SHORT = ["", "steepening", "steep", "breaking", "blocked"];
/** Tide-rip hatching per level, after the chart symbol for rips and overfalls: rows of wavy lines in the map's ink,
 * drawn with a fine pen. The patterns are fixed (they never rescale with the hours shown), and the step to the
 * densest, heavier pen is kept for blocking, so the heaviest marks appear only on outlier days. [row spacing px, pen
 * width px] in CSS pixels. */
const RIP: [number, number][] = [[0, 0], [10, 0.5], [7, 0.5], [5, 0.55], [3, 0.8]];
const ripInk = () => (mapTheme() === "light" ? "#1c2a48" : "#f4f1e8");

/** One level's tile: 16 px wide (two wavelengths), one row of the wave, drawn at twice the resolution so a 0.5 px
 * pen is one device pixel. */
function ripTile(level: number, ink: string, ratio = 2): ImageData {
  const [gap, pen] = RIP[level];
  const w = 16 * ratio;
  const h = gap * ratio;
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d")!;
  g.strokeStyle = ink;
  g.lineWidth = pen * ratio;
  g.lineCap = "round";
  const amp = Math.min(1.2, gap / 4) * ratio;
  g.beginPath();
  for (let x = -1; x <= w + 1; x += 1) {
    const y = h / 2 - amp * Math.sin((x / w) * 4 * Math.PI);
    if (x === -1) g.moveTo(x, y);
    else g.lineTo(x, y);
  }
  g.stroke();
  return g.getImageData(0, 0, w, h);
}

/** The level patterns and a fine-pen arrow, as map images named for the theme (a theme switch adds its own set). */
function ripImages(map: maplibregl.Map): string {
  const theme = mapTheme();
  const ink = ripInk();
  for (let l = 1; l <= 4; l++) {
    const name = `rip-${theme}-${l}`;
    if (!map.hasImage(name)) map.addImage(name, ripTile(l, ink), { pixelRatio: 2 });
  }
  const arrow = `rip-arrow-${theme}-3`; // -3: one heavier pen, no halo
  if (!map.hasImage(arrow)) {
    const r = 2;
    const c = document.createElement("canvas");
    c.width = c.height = 20 * r;
    const g = c.getContext("2d")!;
    g.lineCap = "round";
    g.lineJoin = "round";
    const arrowPath = () => {
      g.beginPath();
      g.moveTo(10 * r, 17.5 * r); // shaft, pointing up (north); the layer rotates it
      g.lineTo(10 * r, 3 * r);
      g.moveTo(6 * r, 7.5 * r); // open head
      g.lineTo(10 * r, 3 * r);
      g.lineTo(14 * r, 7.5 * r);
    };
    // One pen in the map's ink, about 3.5 times the hatching's, so the arrows read apart from the rows.
    g.strokeStyle = ink;
    g.lineWidth = 1.8 * r;
    arrowPath();
    g.stroke();
    map.addImage(arrow, g.getImageData(0, 0, c.width, c.height), { pixelRatio: r });
  }
  return theme;
}

/** A level's pattern as an inline SVG swatch for the key (the same rows and pen as on the map). */
function ripSwatch(level: number): string {
  const [gap, pen] = RIP[level];
  const amp = Math.min(1.2, gap / 4);
  const rows = [];
  for (let y = gap / 2; y < 12; y += gap) {
    let d = "";
    for (let x = 0; x <= 24; x += 1) d += `${x ? "L" : "M"}${x} ${(y - amp * Math.sin((x / 16) * 4 * Math.PI)).toFixed(2)}`;
    rows.push(`<path d="${d}" fill="none" stroke="${ripInk()}" stroke-width="${pen}" stroke-linecap="round"/>`);
  }
  return `<svg width="24" height="12" viewBox="0 0 24 12" aria-hidden="true">${rows.join("")}</svg>`;
}

function watFrameAt(w: WatField): number {
  const t = fieldT ?? Date.now() / 1000;
  let best = -1;
  let gap = Infinity;
  w.frames.forEach((f, k) => {
    const d = Math.abs(Date.parse(f.valid_time) / 1000 - t);
    if (d < gap) [best, gap] = [k, d];
  });
  return gap <= 3600 ? best : -1;
}

/** Wind against tide on NECOFS's wave nodes (the region) rather than on NWPS's grid (the Sound). */
const watNodes = (w: WatField): boolean => w.grid.type === "nodes";
/** The models behind a frame, for the key and the readouts. */
const watRun = (w: WatField, f: WatField["frames"][number]): string => (watNodes(w) ? "NECOFS waves and currents" : `NWPS ${f.cycle.slice(11, 13)}Z run`);
/** Cells in the field's index space (grid cells, or nodes). */
const watSize = (w: WatField): number => (w.grid.type === "nodes" ? w.grid.n : w.grid.nx * w.grid.ny);
const watPosCache = new WeakMap<WatField, Map<number, number>>();
/** A listed cell's place in `cells` (nodes only: its lon, lat and ring sit at the same place). */
function watPos(w: WatField, c: number): number {
  let m = watPosCache.get(w);
  if (!m) {
    m = new Map(w.cells.map((x, j) => [x, j]));
    watPosCache.set(w, m);
  }
  return m.get(c) ?? -1;
}
function watCenter(w: WatField, c: number): [number, number] {
  const g = w.grid;
  if (g.type === "nodes") {
    const j = watPos(w, c);
    return [w.lon![j], w.lat![j]];
  }
  return [g.lon0 + g.dlon * (c % g.nx), g.lat0 + g.dlat * Math.floor(c / g.nx)];
}
/** A cell's outline: the grid cell's square, or the node's median dual cell. */
function watRing(w: WatField, c: number): [number, number][] {
  const g = w.grid;
  if (g.type === "nodes") return w.rings?.[watPos(w, c)] ?? [];
  const [x, y] = watCenter(w, c);
  const [x0, x1, y0, y1] = [x - g.dlon / 2, x + g.dlon / 2, y - g.dlat / 2, y + g.dlat / 2];
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]];
}
function ringHolds(r: [number, number][], x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, yi] = r[i];
    const [xj, yj] = r[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
/** The cell at a point: on the grid, its index (null off the grid); on the nodes, the listed cell whose dual cell
 * holds the point (-1: none, so no level). */
function watCellAt(w: WatField, lng: number, lat: number): number | null {
  const g = w.grid;
  if (g.type === "nodes") return w.cells.find((_, j) => ringHolds(w.rings?.[j] ?? [], lng, lat)) ?? -1;
  const i = Math.round((lng - g.lon0) / g.dlon);
  const j = Math.round((lat - g.lat0) / g.dlat);
  return i < 0 || i >= g.nx || j < 0 || j >= g.ny ? null : j * g.nx + i;
}

/** The frame's active cells, each its own outline with its level and cell index. */
function watCellsGeoJSON(w: WatField, k: number) {
  if (k < 0) return { type: "FeatureCollection" as const, features: [] };
  const f = w.frames[k];
  return {
    type: "FeatureCollection" as const,
    features: f.i.flatMap((c, j) => {
      const ring = watRing(w, c);
      return ring.length > 3 ? [{ type: "Feature" as const, properties: { cell: c, lv: f.lv[j] }, geometry: { type: "Polygon" as const, coordinates: [ring] } }] : [];
    }),
  };
}

const watArrowLevel = new WeakMap<WatField, Map<number, number>>();

/** Arrows for the current at the active cells, pointing where the water goes. */
function watPointsGeoJSON(w: WatField, k: number) {
  if (k < 0) return { type: "FeatureCollection" as const, features: [] };
  let levels = watArrowLevel.get(w);
  if (!levels) {
    levels = new Map(w.cells.map((c, j) => [c, w.arrow_level[j]]));
    watArrowLevel.set(w, levels);
  }
  const f = w.frames[k];
  return {
    type: "FeatureCollection" as const,
    features: f.i.map((c, j) => ({
      type: "Feature" as const,
      properties: { level: levels!.get(c) ?? 6, lv: f.lv[j], s: Math.hypot(f.u[j], f.v[j]), d: (Math.atan2(f.u[j], f.v[j]) * 180) / Math.PI },
      geometry: { type: "Point" as const, coordinates: watCenter(w, c) },
    })),
  };
}

function addWat(map: maplibregl.Map, w: WatField, arrows = true): void {
  const theme = ripImages(map);
  map.addSource("wat-cells", { type: "geojson", data: watCellsGeoJSON(w, watFrame) });
  map.addSource("wat-points", { type: "geojson", data: watPointsGeoJSON(w, watFrame) });
  map.addLayer(
    {
      id: "wat-fill",
      type: "fill",
      source: "wat-cells",
      paint: {
        "fill-pattern": ["match", ["get", "lv"], 1, `rip-${theme}-1`, 2, `rip-${theme}-2`, 3, `rip-${theme}-3`, `rip-${theme}-4`] as maplibregl.ExpressionSpecification,
        "fill-antialias": false,
      },
    },
    beneathLabels(map),
  );
  const shown = (level: number): maplibregl.ExpressionSpecification => ["case", ["<=", ["get", "level"], level], 0.95, 0];
  // Over a field with its own arrows (wind, waves, currents) the current's arrows are left out: one set per map.
  if (arrows) map.addLayer({
    id: "wat-arrows",
    type: "symbol",
    source: "wat-points",
    layout: {
      "icon-image": `rip-arrow-${theme}-3`,
      "icon-rotate": ["get", "d"],
      "icon-rotation-alignment": "map",
      "icon-allow-overlap": true,
      "icon-ignore-placement": true,
      "icon-size": ["interpolate", ["linear"], ["get", "s"], 30, 0.55, 80, 0.75, 150, 1],
    },
    paint: {
      "icon-opacity": ["step", ["zoom"], shown(0), 8.6, shown(1), 9.4, shown(2), 10.2, shown(3), 11, shown(6)] as maplibregl.ExpressionSpecification,
    },
  });
  paintWat(map);
}

/** Draw the frame shown (nothing outside the model hours): its cells' hatching and the arrows. */
function paintWat(map: maplibregl.Map): void {
  const w = watOf();
  if (!w || !map.getSource("wat-cells")) return;
  (map.getSource("wat-cells") as maplibregl.GeoJSONSource).setData(watCellsGeoJSON(w, watFrame));
  (map.getSource("wat-points") as maplibregl.GeoJSONSource).setData(watPointsGeoJSON(w, watFrame));
  refreshPopup();
}

/** The open popup's text for the frame shown: the base layer's value, and the overlay's cell below it. */
function refreshPopup(): void {
  if (!popup) return;
  if (probePoint) {
    popup.setHTML(pointText(probePoint.lng, probePoint.lat));
    return;
  }
  let base: string | null = null;
  if (probe != null) {
    if (data.wat) base = watText(data.wat, probe);
    else if (data.wind) base = windText(data.wind, probe);
    else if (data.currents) base = currentText(data.currents, probe);
    else if (data.radar) base = radarText(data.radar, probe);
  }
  if (base != null) popup.setHTML(withOverlay(base));
}

/** A value's text with the overlay's cell under it (when the overlay is on and the click hit one of its cells). */
function withOverlay(text: string): string {
  if (!overlay || data.wat || probeOv == null) return text;
  return `${text}<hr class="pop-rule">${watText(overlay, probeOv)}`;
}

/** One cell for the frame shown: the level, the current against the waves, and how much steeper they get. */
function watText(w: WatField, cell: number): string {
  if (watFrame < 0) return "no model hour at this time";
  const f = w.frames[watFrame];
  const when = `<small>${fmtProbe.format(new Date(f.valid_time))}, ${watNodes(w) ? "NECOFS waves and currents" : `NWPS ${f.cycle.slice(11, 13)}Z run with NECOFS currents`}; a model-derived index</small>`;
  const j = f.i.indexOf(cell);
  if (j < 0) return `No meaningful wave-current interaction here<br>${when}`;
  const un = windUnit();
  const spd = (Math.hypot(f.u[j], f.v[j]) / 100) * un.perMs;
  const toward = ((Math.atan2(f.u[j], f.v[j]) * 180) / Math.PI + 360) % 360;
  const from = (f.to[j] + 180) % 360;
  const s = f.s[j];
  const effect = s >= 255 ? "the current is strong enough to stop these waves, which break at its edge" : `waves up to ${(s / 10).toFixed(1)} times steeper than in slack water`;
  return `<b>${WAT_LABELS[f.lv[j]]}</b><br>Current ${spd.toFixed(un.digits)} ${un.label} toward ${compass16(toward)} against ${((f.hs[j] / 100) * 3.28084).toFixed(1)} ft, ${(f.tp[j] / 10).toFixed(1)} s waves from ${compass16(from)}: ${effect}<br>${when}`;
}


/* ---------- Small-craft comfort index ---------- */

export type { Boat } from "./comfort-thresholds";
/** The NWS zone (id) containing a point, from the zone outlines. */
function zoneAt(zones: PointSources["zones"], lng: number, lat: number): string | null {
  const inRing = (ring: number[][]) => {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
  for (const f of zones?.features ?? []) {
    const polys = f.geometry.type === "Polygon" ? [f.geometry.coordinates as number[][][]] : (f.geometry.coordinates as number[][][][]);
    if (polys.some((poly) => inRing(poly[0]) && !poly.slice(1).some(inRing))) return f.properties.id;
  }
  return null;
}

/** The strongest NWS advisory or warning in force for a zone at a time: 0 none, 1 small craft, 2 gale or worse. */
function advisoryAt(zone: string | null, t: number): { rank: number; name: string } {
  let best = { rank: 0, name: "" };
  if (!zone) return best;
  for (const a of alertsNow()?.alerts ?? []) {
    const span = a.by_zone?.[zone];
    if (!span) continue;
    const from = Date.parse(span.from ?? span.issued ?? "") / 1000;
    const until = Date.parse(span.until ?? a.ends ?? "") / 1000;
    if (!(t >= (Number.isFinite(from) ? from : -Infinity) && t < (Number.isFinite(until) ? until : Infinity))) continue;
    const rank = a.kind === "SC.Y" ? 1 : 2;
    if (rank > best.rank) best = { rank, name: a.event.toLowerCase() };
  }
  return best;
}

/** The comfort level at a point and time for a boat class, with the factors that set it. */
function comfortAt(src: PointSources, lng: number, lat: number, t: number, boat: Boat): { level: number; score: number; why: string[]; partial: boolean; noWaves: boolean; zone: string | null; advisory: string } | null {
  const b = BOATS[boat];
  const un = windUnit();
  const metric = un.label === "m/s";
  let partial = false;
  let noWaves = false; // a water cell of the wave model with no wave hour at t (NWPS reaches 24 h back): wind only
  let kt = NaN;
  let hs = NaN;
  let curKt = NaN;
  let wl = 0;
  if (src.wind) {
    const id = windCellFor(src.wind.mesh, lng, lat);
    kt = id >= 0 ? valueAt(cellSeries(src.wind, id), t) * 1.943844 : NaN;
    if (!Number.isFinite(kt)) partial = true;
  }
  if (src.waves) {
    const id = nearestCell(src.waves.mesh, lng, lat, src.waves.mesh.cell_km ?? 2);
    hs = id >= 0 && !src.waves.mesh.land[id] ? valueAt(cellSeries(src.waves, id), t) : NaN;
    noWaves = id >= 0 && !src.waves.mesh.land[id] && !Number.isFinite(hs);
  }
  if (b.current && src.currents) {
    const { mesh: m, currents: c } = src.currents;
    const cos = Math.cos((lat * Math.PI) / 180);
    let e = -1;
    let d2 = Infinity;
    m.centres.forEach(([x, y], i) => {
      const d = ((x - lng) * cos) ** 2 + (y - lat) ** 2;
      if (d < d2) [e, d2] = [i, d];
    });
    if (e >= 0 && Math.sqrt(d2) * 111.2 <= 2) {
      const s0 = Date.parse(c.t0) / 1000;
      curKt = valueAt(c.u.map((uk, j) => [s0 + j * c.step, Math.hypot(uk[e], c.v[j][e]) / 100] as [number, number]), t) * 1.943844;
    }
  }
  if (src.wat) {
    const cell = watCellAt(src.wat, lng, lat);
    let best = Infinity;
    for (const fr of src.wat.frames) {
      const d = Math.abs(Date.parse(fr.valid_time) / 1000 - t);
      if (d < best && d <= 3600) {
        best = d;
        const k = cell == null ? -1 : fr.i.indexOf(cell);
        wl = k >= 0 ? fr.lv[k] : 0;
      }
    }
  }
  const zone = zoneAt(src.zones, lng, lat);
  const adv = advisoryAt(zone, t);
  const sst = src.sst ? rasterValueAt(src.sst, lng, lat)?.v ?? NaN : NaN;
  const ap = boat === "kayak" && src.air ? airPlaceOf(src.air, lng, lat) : -1;
  const airF = ap >= 0 ? src.air!.at(src.air!.places[ap].id, t) : NaN;
  const c = comfortLevel({ kt, hs, curKt, wl, sst, airF }, boat, adv.rank === 2 ? 3 : adv.rank === 1 ? b.sca : 0);
  if (!c) return null;
  const text = (k: ComfortKey): string =>
    k === "wind" ? `wind ${(kt / 1.943844 * un.perMs).toFixed(un.digits)} ${un.label}`
    : k === "waves" ? `waves ${metric ? `${hs.toFixed(1)} m` : `${(hs * 3.28084).toFixed(1)} ft`}`
    : k === "current" ? `current ${(curKt / 1.943844 * un.perMs).toFixed(un.digits + 1)} ${un.label}`
    : k === "wat" ? WAT_LABELS[wl].toLowerCase()
    : k === "rule30" ? "breaking waves near 30% of the boat's length"
    : k === "advisory" ? (adv.rank === 2 ? adv.name : "small craft advisory")
    : Number.isFinite(airF)
      ? `air and water ${metric ? `${((airF - 32) * 5 / 9).toFixed(0)} C and ${sst.toFixed(0)} C` : `${(airF + (sst * 9) / 5 + 32).toFixed(0)} F together, under 120`}`
      : `water ${metric ? `${sst.toFixed(0)} C` : `${((sst * 9) / 5 + 32).toFixed(0)} F`}`;
  const f = c.f.map((x) => ({ level: x.level, text: text(x.key) }));
  const level = c.level;
  const why = f.filter((x) => x.level >= level).map((x) => x.text);
  return { level, score: c.score, why: why.length ? why : f.filter((x) => x.level === Math.max(...f.map((y) => y.level))).map((x) => x.text), partial, noWaves, zone, advisory: adv.rank === 2 ? adv.name : adv.rank === 1 ? "small craft advisory" : "" };
}

/* ---------- Comfort on the map ---------- */

/** Per NWPS mesh: the cells the field shades (water, and shore cells that touch water) and, for each, its HRRR cell,
 * its NECOFS element (kayaks; within 2 km) and its sea surface temperature, worked out once per set of models. */
interface ComfortGrid { cells: number[]; hrrr: Int32Array; elem: Int32Array | null; sst: Float32Array; air: Int32Array | null; windMesh: unknown; curMesh: unknown; sstRef: unknown; airRef: unknown }
const comfortGrids = new WeakMap<WindField["mesh"], ComfortGrid>();

function comfortGridOf(src: PointSources): ComfortGrid | null {
  const wv = src.waves;
  const w = src.wind;
  if (!wv || !w) return null;
  const m = wv.mesh;
  let g = comfortGrids.get(m);
  if (!g) {
    const shore = shoreOf(m);
    const cells: number[] = [];
    for (let i = 0; i < m.land.length; i++) if (!m.land[i] || shore[i]) cells.push(i);
    g = { cells, hrrr: new Int32Array(0), elem: null, sst: new Float32Array(0), air: null, windMesh: null, curMesh: null, sstRef: null, airRef: null };
    comfortGrids.set(m, g);
  }
  if (g.windMesh !== w.mesh) {
    g.hrrr = Int32Array.from(g.cells, (id) => windCellFor(w.mesh, m.centre_lon[id], m.centre_lat[id]));
    g.windMesh = w.mesh;
  }
  if (g.sstRef !== (src.sst ?? null)) {
    g.sst = Float32Array.from(g.cells, (id) => (src.sst ? rasterValueAt(src.sst, m.centre_lon[id], m.centre_lat[id])?.v ?? NaN : NaN));
    g.sstRef = src.sst ?? null;
  }
  const places = src.air?.places ?? null;
  if (g.airRef !== places) {
    g.air = places ? Int32Array.from(g.cells, (id) => airPlaceOf(src.air!, m.centre_lon[id], m.centre_lat[id])) : null;
    g.airRef = places;
  }
  const cm = src.currents?.mesh ?? null;
  if (g.curMesh !== cm) {
    g.elem = cm
      ? Int32Array.from(g.cells, (id) => {
          const lng = m.centre_lon[id];
          const lat = m.centre_lat[id];
          const cos = Math.cos((lat * Math.PI) / 180);
          let e = -1;
          let d2 = Infinity;
          cm.centres.forEach(([x, y], i) => {
            const d = ((x - lng) * cos) ** 2 + (y - lat) ** 2;
            if (d < d2) [e, d2] = [i, d];
          });
          return e >= 0 && Math.sqrt(d2) * 111.2 <= 2 ? e : -1;
        })
      : null;
    g.curMesh = cm;
  }
  return g;
}

/** A wind-shaped field's speed (m/s, or m for waves) in every cell at time t, interpolated between the two frames
 * around it as a click's readout does (valueAt); null outside the frames. */
const frameTimes = new WeakMap<WindField, { t: number; k: number }[]>();
function speedsAt(w: WindField, t: number): Float32Array | null {
  let ts = frameTimes.get(w);
  if (!ts) {
    ts = w.frames.map((f, k) => ({ t: Date.parse(f.valid_time) / 1000, k })).sort((a, b) => a.t - b.t);
    frameTimes.set(w, ts);
  }
  for (let i = 0; i + 1 < ts.length; i++) {
    const a = ts[i];
    const b = ts[i + 1];
    if (t < a.t || t > b.t) continue;
    const r0 = (t - a.t) / (b.t - a.t || 1);
    const r = rawReadouts ? Math.round(r0) : r0;
    const ua = windUV(w, a.k);
    const ub = windUV(w, b.k);
    const out = new Float32Array(ua.u.length);
    for (let c = 0; c < out.length; c++) {
      const sa = Math.hypot(ua.u[c], ua.v[c]);
      out[c] = sa + (Math.hypot(ub.u[c], ub.v[c]) - sa) * r;
    }
    return out;
  }
  return null;
}

/** Wind against tide at time t on its grid (the NWPS grid): the nearest frame within the hour, as the readout reads it. */
function watLevelsAt(w: WatField, t: number): Uint8Array | null {
  let best = -1;
  let gap = Infinity;
  w.frames.forEach((fr, k) => {
    const d = Math.abs(Date.parse(fr.valid_time) / 1000 - t);
    if (d < gap && d <= 3600) [best, gap] = [k, d];
  });
  if (best < 0) return null;
  const fr = w.frames[best];
  const out = new Uint8Array(watSize(w));
  fr.i.forEach((cell, n) => (out[cell] = fr.lv[n]));
  return out;
}

/** Each element's current speed (kt) at time t, interpolated between the model's steps. */
function currentKtAt(c: CurrentsField, t: number): Float32Array | null {
  const s0 = Date.parse(c.t0) / 1000;
  const x = (t - s0) / c.step;
  const k = Math.floor(x);
  if (k < 0 || k + 1 >= c.u.length) return k === c.u.length - 1 && x === k ? Float32Array.from(c.u[k], (u, e) => (Math.hypot(u, c.v[k][e]) / 100) * 1.943844) : null;
  const r = rawReadouts ? Math.round(x - k) : x - k;
  return Float32Array.from(c.u[k], (u, e) => {
    const a = Math.hypot(u, c.v[k][e]);
    return ((a + (Math.hypot(c.u[k + 1][e], c.v[k + 1][e]) - a) * r) / 100) * 1.943844;
  });
}

/** The comfort score (0 to 7) of every shaded cell at time t for a boat (-1: none, as beyond HRRR's hours). No
 * advisory floor: the map shows the water, the masthead and zone lines the advisories. */
function comfortLevels(src: PointSources, t: number, boat: Boat): { g: ComfortGrid; lv: Float32Array } | null {
  const g = comfortGridOf(src);
  if (!g) return null;
  const lv = new Float32Array(g.cells.length).fill(-1);
  const wind = speedsAt(src.wind!, t);
  if (!wind) return { g, lv };
  const waves = speedsAt(src.waves!, t);
  // A nodes file built on another node set (an older waves file) would put levels on the wrong nodes: leave it out.
  const wat = src.wat && !(src.wat.grid.type === "nodes" && src.wat.grid.n !== src.waves!.mesh.nx)
    ? watLevelsAt(src.wat, t) : null;
  const cur = BOATS[boat].current && src.currents && g.elem ? currentKtAt(src.currents.currents, t) : null;
  const land = src.waves!.mesh.land;
  // Air at each forecast station at t, once (kayaks: the 120 rule).
  const airs = boat === "kayak" && src.air && g.air ? src.air.places.map((p) => src.air!.at(p.id, t)) : null;
  g.cells.forEach((id, n) => {
    const h = g.hrrr[n];
    const kt = h >= 0 ? wind[h] * 1.943844 : NaN;
    if (!Number.isFinite(kt)) return;
    const hs = waves && !land[id] ? waves[id] : NaN;
    const e = g.elem ? g.elem[n] : -1;
    const airF = airs && g.air && g.air[n] >= 0 ? airs[g.air[n]] : NaN;
    const c = comfortLevel({ kt, hs, curKt: cur && e >= 0 ? cur[e] : NaN, wl: wat ? wat[id] : 0, sst: g.sst[n], airF }, boat);
    if (c) lv[n] = c.score;
  });
  return { g, lv };
}

/** The wave cells the field shades (feature id: the cell index): NWPS's quadrilaterals from the mesh corners, or
 * NECOFS's median dual cells, one per node. */
function comfortCellsGeoJSON(m: WindField["mesh"], cells: number[]) {
  if (m.rings) {
    const rings = m.rings;
    return {
      type: "FeatureCollection" as const,
      features: cells.flatMap((id) => (rings[id]?.length > 3 ? [{ type: "Feature" as const, id, properties: {}, geometry: { type: "Polygon" as const, coordinates: [rings[id]] } }] : [])),
    };
  }
  const { nx, corner_lon: x, corner_lat: y } = m;
  const c = (j: number, i: number) => [x[j * (nx + 1) + i], y[j * (nx + 1) + i]];
  return {
    type: "FeatureCollection" as const,
    features: cells.map((id) => {
      const j = Math.floor(id / nx);
      const i = id % nx;
      return { type: "Feature" as const, id, properties: {}, geometry: { type: "Polygon" as const, coordinates: [[c(j, i), c(j, i + 1), c(j + 1, i + 1), c(j + 1, i), c(j, i)]] } };
    }),
  };
}

/** The comfort score's shading (score, colour, opacity): pale pink below Moderate, rose at Discomfort (3), then
 * raspberry to plum at 7 on the light map; on the dark map the same hues run from dim plum to pale pink, so the worst
 * water is the strongest colour on either. Opacity rises from about a quarter to three quarters. The NWS advisories
 * keep the brick (map.ts), so a forecast advisory and the water's comfort never share a colour; lightness is
 * monotonic, so the order holds for colour-blind readers. The discomfort zones overlay adds a crosshatch
 * (comfortHatch) in the Discomfort rose. */
type ComfortStop = [number, string, number];
const COMFORT_STOPS: Record<"light" | "dark", ComfortStop[]> = {
  light: [[0, "#ffb3cc", 0], [1, "#ffb3cc", 0.28], [2, "#f77fa8", 0.34], [3, "#e8487f", 0.42], [4, "#cf2670", 0.5], [5, "#a81563", 0.58], [6, "#7f0f56", 0.66], [7, "#560a45", 0.74]],
  dark: [[0, "#5a1638", 0], [1, "#6e1a45", 0.3], [2, "#8f2257", 0.38], [3, "#c2316f", 0.46], [4, "#e04a88", 0.54], [5, "#f06fa0", 0.62], [6, "#f896ba", 0.7], [7, "#ffc0d6", 0.78]],
};
const comfortStops = () => COMFORT_STOPS[mapTheme() === "light" ? "light" : "dark"];
const comfortRose = () => comfortStops()[3][1]; // the Discomfort step's colour: the zones' hatch and outline
const hexA = (hex: string, a: number) => `rgba(${parseInt(hex.slice(1, 3), 16)},${parseInt(hex.slice(3, 5), 16)},${parseInt(hex.slice(5, 7), 16)},${a.toFixed(3)})`;
/** The shading at a score, as rgba (the strip charts and the key use it too). */
function comfortRgba(s: number): string {
  const st = comfortStops();
  const mix = (a: string, b: string, f: number) =>
    [1, 3, 5].map((k) => Math.round(parseInt(a.slice(k, k + 2), 16) * (1 - f) + parseInt(b.slice(k, k + 2), 16) * f));
  for (let i = 1; i < st.length; i++) {
    const [s1, c1, a1] = st[i];
    const [s0, c0, a0] = st[i - 1];
    if (s <= s1) {
      const f = (Math.max(s, s0) - s0) / (s1 - s0);
      const [r, g, b] = mix(c0, c1, f);
      return `rgba(${r},${g},${b},${(a0 + f * (a1 - a0)).toFixed(3)})`;
    }
  }
  const [, c, a] = st[st.length - 1];
  return hexA(c, a);
}

/** A fine rose crosshatch for the discomfort zones (score 3 and up), as a map image named for the theme; seamless at
 * any offset. Over another field each line has an under-stroke (casing); over the comfort shading it has none, so the
 * shading's darkness shows through. */
function comfortHatch(map: maplibregl.Map, casing = true): string {
  const name = `comfort-hatch-${mapTheme()}${casing ? "" : "-bare"}`;
  if (map.hasImage(name)) return name;
  const r = 2;
  const n = 12 * r;
  const c = document.createElement("canvas");
  c.width = c.height = n;
  const g = c.getContext("2d")!;
  const lines = () => {
    g.beginPath();
    for (const k of [-n, 0, n]) {
      g.moveTo(k, n);
      g.lineTo(k + n, 0); // rising
      g.moveTo(k, 0);
      g.lineTo(k + n, n); // falling
    }
    g.stroke();
  };
  // Every currents ramp crosses the rose's lightness somewhere (dark theme near 1.1 m/s, light near 2.8 m/s), so each
  // line gets an under-stroke in the basemap's ground colour, dark or light: it then stands out by lightness as well as
  // hue over every field colour.
  if (casing) {
    g.strokeStyle = mapTheme() === "dark" ? "#0c0c0c" : "#f7f7f4";
    g.globalAlpha = 0.8;
    g.lineWidth = 3;
    lines();
  }
  g.strokeStyle = comfortRose();
  g.globalAlpha = 0.85;
  g.lineWidth = 1; // one device pixel: the finest pen
  lines();
  map.addImage(name, g.getImageData(0, 0, n, n), { pixelRatio: r });
  return name;
}

/** The map's crosshatch in CSS, filling the overlay's key swatch. */
const hatchCss = (c: string, at = "right/25% 100% no-repeat") =>
  `repeating-linear-gradient(45deg,${hexA(c, 0.9)} 0 1px,transparent 1px 8px) ${at},` +
  `repeating-linear-gradient(-45deg,${hexA(c, 0.9)} 0 1px,transparent 1px 8px) ${at}`;
let comfortHour = -2; // the HRRR frame the panel names, to redraw it only when the hour changes
// What paintComfort last put on the map, so a step of the time bar sets only the cells whose score moved and
// replaces the outline only when its shape changes (replacing a source makes its lines blink while it re-tiles).
let comfortPainted: Float32Array | null = null;
let comfortEdgeKey = -1;
let comfortEdgeTimer = 0; // the outline catches up a moment after the time bar settles, not on every step

/** The comfort cells: the shaded field (fill) and/or the discomfort zones, crosshatched and outlined (zones). */
function addComfort(map: maplibregl.Map, src: PointSources, fill: boolean, zones: boolean): void {
  const g = comfortGridOf(src);
  if (!g) return;
  map.addSource("comfort-cells", { type: "geojson", data: comfortCellsGeoJSON(src.waves!.mesh, g.cells) });
  comfortPainted = null; // a new source: every cell needs its state
  comfortEdgeKey = -1;
  if (fill) map.addLayer(
    {
      id: "comfort-fill",
      type: "fill",
      source: "comfort-cells",
      paint: {
        "fill-color": ["interpolate", ["linear"], ["coalesce", ["feature-state", "s"], 0], ...comfortStops().flatMap(([sc, c]) => [sc, c])] as maplibregl.ExpressionSpecification,
        "fill-opacity": ["interpolate", ["linear"], ["coalesce", ["feature-state", "s"], -1], -1, 0, -0.001, 0, ...comfortStops().flatMap(([sc, , a]) => [sc, a])] as maplibregl.ExpressionSpecification,
        "fill-antialias": false,
      },
    },
    beneathLabels(map),
  );
  if (zones) map.addLayer(
    {
      id: "comfort-hatch",
      type: "fill",
      source: "comfort-cells",
      paint: {
        "fill-pattern": comfortHatch(map, !fill),
        "fill-opacity": ["case", [">=", ["coalesce", ["feature-state", "s"], -1], 3], 1, 0] as maplibregl.ExpressionSpecification,
        "fill-antialias": false,
      },
    },
    beneathLabels(map),
  );
  map.addSource("comfort-edge", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  if (zones) map.addLayer({ id: "comfort-edge-casing", type: "line", source: "comfort-edge", paint: { "line-color": mapTheme() === "dark" ? "#0c0c0c" : "#f7f7f4", "line-width": 2.8, "line-opacity": 0.8 } }, beneathLabels(map));
  if (zones) map.addLayer({ id: "comfort-edge", type: "line", source: "comfort-edge", paint: { "line-color": comfortRose(), "line-width": 0.9, "line-opacity": 0.9 } }, beneathLabels(map));
  paintComfort(map);
}

function paintComfort(map: maplibregl.Map): void {
  const src = data.comfort ?? hazard;
  if (!src || !map.getSource("comfort-cells")) return;
  const t = fieldT ?? Date.now() / 1000;
  const r = comfortLevels(src, t, controls?.boat ?? "console");
  if (!r) return;
  const last = comfortPainted && comfortPainted.length === r.lv.length ? comfortPainted : null;
  r.g.cells.forEach((id, n) => {
    const v = r.lv[n];
    if (last && (last[n] === v || (Math.abs(last[n] - v) < 0.01 && (last[n] >= 3) === (v >= 3) && (last[n] < 0) === (v < 0)))) return;
    map.setFeatureState({ source: "comfort-cells", id }, { s: v });
    if (last) last[n] = v;
  });
  if (!last) comfortPainted = Float32Array.from(r.lv);
  if (map.getLayer("comfort-edge")) {
    // FNV-1a over which cells are in the zones: the outline is rebuilt only when that set changes.
    let h = 2166136261;
    for (let n = 0; n < r.lv.length; n++) h = Math.imul(h ^ (r.lv[n] >= 3 ? 1 : 0), 16777619);
    h >>>= 0;
    if (h !== comfortEdgeKey) {
      comfortEdgeKey = h;
      const mesh = src.waves!.mesh;
      const { cells } = r.g;
      const lv = r.lv;
      window.clearTimeout(comfortEdgeTimer);
      comfortEdgeTimer = window.setTimeout(() => (map.getSource("comfort-edge") as maplibregl.GeoJSONSource | undefined)?.setData(hazardEdges(mesh, cells, lv)), 150);
    }
  }
  refreshPopup();
}

/** The outline of the discomfort zones (score 3 and up): each cell side that faces a cell below 3, as line
 * segments on the grid's corners. Sides on the model's outer edge are left open: the zone runs on past the grid. */
function hazardEdges(m: WindField["mesh"], cells: number[], score: Float32Array) {
  const { nx, corner_lon: x, corner_lat: y } = m;
  const ny = m.land.length / nx;
  const haz = new Uint8Array(m.land.length);
  cells.forEach((id, n) => (haz[id] = score[n] >= 3 ? 1 : 0));
  const c = (j: number, i: number) => [x[j * (nx + 1) + i], y[j * (nx + 1) + i]];
  const segs: number[][][] = [];
  cells.forEach((id) => {
    if (!haz[id]) return;
    const j = Math.floor(id / nx);
    const i = id % nx;
    if (i > 0 && !haz[id - 1]) segs.push([c(j, i), c(j + 1, i)]);
    if (i < nx - 1 && !haz[id + 1]) segs.push([c(j, i + 1), c(j + 1, i + 1)]);
    if (j > 0 && !haz[id - nx]) segs.push([c(j, i), c(j, i + 1)]);
    if (j < ny - 1 && !haz[id + nx]) segs.push([c(j + 1, i), c(j + 1, i + 1)]);
  });
  return { type: "Feature" as const, properties: {}, geometry: { type: "MultiLineString" as const, coordinates: segs } };
}

/** A word-sized gauge: a bar filled to the score (0 to 7) in the score's own colour, with ticks at each step, and
 * the score beside it. */
function comfortGauge(score: number): string {
  const w = 40;
  const x = (s: number) => (0.5 + ((w - 1) * Math.min(SCORE_TOP, Math.max(0, s))) / SCORE_TOP).toFixed(1);
  return `<svg class="pop-gauge" viewBox="0 0 ${w} 8" width="${w}" height="8" aria-hidden="true"><rect x="0.5" y="0.5" width="${w - 1}" height="7" class="off"/>` +
    `<rect x="0.5" y="0.5" width="${(Number(x(score)) - 0.5).toFixed(1)}" height="7" class="on" style="fill:${comfortRgba(score).replace(/,[\d.]+\)$/, ",1)")}"/>` +
    [1, 2, 3, 4, 5, 6].map((k) => `<line x1="${x(k)}" x2="${x(k)}" y1="0.5" y2="7.5" class="tick"/>`).join("") +
    `</svg><span class="pop-score" title="Comfort score, 0 to 7: 1 Moderate, 2 Uncomfortable, 3 Discomfort, then a point for each half of that step again">${score.toFixed(1)}</span>`;
}

function comfortLine(src: PointSources, lng: number, lat: number): string | null {
  const boat = controls?.boat ?? "console";
  const t = fieldT ?? Date.now() / 1000;
  const c = comfortAt(src, lng, lat, t, boat);
  if (!c) return null;
  return `<span class="pop-l1"><b>${BOATS[boat].name}: ${COMFORT_WORDS[c.level]}</b> ${comfortGauge(c.score)} <button type="button" class="pop-about" data-about="comfort" aria-label="About the comfort index">i</button></span>` +
    `<br><small>${c.level ? `limited by ${c.why.map((w) => (w === c.advisory && c.zone ? `<a href="${zoneForecastUrl(c.zone)}" target="_blank" rel="noopener" title="NWS marine forecast for ${c.zone}">${w}</a>` : w)).join("; ")}` : "within comfortable limits"}${c.partial ? "; beyond the wind forecast" : c.noWaves ? "; wind only, no NWPS wave hour" : ""}</small>`;
}

/* ---------- Point readout (Wind & waves): every model at the clicked point ---------- */

let pointSrc: PointSources | null = null; // loaded on the first click
let probeRing: [number, number][] | null = null; // the clicked cell's outline (lon, lat corners) while its readout is open

/** The clicked model cell as a ring: the wave model's cell (NWPS's grid cell, or NECOFS's mesh cell around its node), or
 * HRRR's where the waves have none (land, the edge). */
function cellRing(src: PointSources, lng: number, lat: number): [number, number][] | null {
  for (const [w, km] of [[src.waves, 2], [src.wind, 3]] as const) {
    if (!w) continue;
    const id = nearestCell(w.mesh, lng, lat, km);
    if (id < 0 || (w === src.waves && w.mesh.land[id])) continue;
    const own = w.mesh.rings?.[id];
    if (own) return [...own, own[0]];
    const { nx, corner_lon: x, corner_lat: y } = w.mesh;
    const j = Math.floor(id / nx);
    const i = id % nx;
    const c = (jj: number, ii: number): [number, number] => [x[jj * (nx + 1) + ii], y[jj * (nx + 1) + ii]];
    return [c(j, i), c(j, i + 1), c(j + 1, i + 1), c(j + 1, i), c(j, i)];
  }
  return null;
}

/** Draw (or clear) the clicked cell's outline, above the fields and below the labels. */
function drawProbeCell(map: maplibregl.Map): void {
  if (map.getLayer("probe-cell")) map.removeLayer("probe-cell");
  if (map.getSource("probe-cell")) map.removeSource("probe-cell");
  if (!probeRing) return;
  map.addSource("probe-cell", { type: "geojson", data: { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: probeRing } } });
  map.addLayer({ id: "probe-cell", type: "line", source: "probe-cell", paint: { "line-color": mapTheme() === "light" ? "#1c2a48" : "#f4f1e8", "line-width": 2 } }, beneathLabels(map));
}
let probePoint: { lng: number; lat: number } | null = null; // the point the popup reads

/** The HRRR cell a place reads its wind from: the nearest water cell within 3 km, since land cells carry the wind
 * slowed by the land (3 to 6 kt low beside the Sikorsky and Tweed anemometers on 2026-10-18, where the nearest water
 * cells were within 2 kt); the nearest cell of any kind where no water cell is that close (inland harbours). */
function windCellFor(m: WindField["mesh"], lng: number, lat: number): number {
  const water = nearestCell(m, lng, lat, m.cell_km ?? 3, true);
  return water >= 0 ? water : nearestCell(m, lng, lat, m.cell_km ?? 3);
}

/** The model cell whose centre is nearest a point, or -1 beyond maxKm (outside the model's grid); water cells only
 * when asked. */
function nearestCell(m: WindField["mesh"], lng: number, lat: number, maxKm: number, waterOnly = false): number {
  const c = Math.cos((lat * Math.PI) / 180);
  let best = -1;
  let d2 = Infinity;
  for (let i = 0; i < m.centre_lon.length; i++) {
    if (waterOnly && m.land[i]) continue;
    const dx = (m.centre_lon[i] - lng) * c;
    const dy = m.centre_lat[i] - lat;
    const d = dx * dx + dy * dy;
    if (d < d2) [best, d2] = [i, d];
  }
  return Math.sqrt(d2) * 111.2 <= maxKm ? best : -1;
}


/* Trend arrows and sparklines for the point readout. */
const SPARK_BACK = 6 * 3600; // the sparkline: 6 h before the time bar's hour to 42 h after
const SPARK_AHEAD = 42 * 3600;

const fmtMidnight = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" });
const fmtDayShort = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short" });

/** Local midnights (America/New_York) between two times, epoch seconds. */
function midnights(t0: number, t1: number): number[] {
  const out: number[] = [];
  for (let t = Math.ceil(t0 / 3600) * 3600; t <= t1; t += 3600) if (Number(fmtMidnight.format(new Date(t * 1000))) % 24 === 0) out.push(t);
  return out;
}

/** The highest value ahead of the cursor within the sparkline's window, with its time. */
function peakAhead(pts: [number, number][], cursor: number): [number, number] | null {
  let best: [number, number] | null = null;
  for (const [t, v] of pts) if (t >= cursor && t <= cursor + SPARK_AHEAD && Number.isFinite(v) && (!best || v > best[1])) best = [t, v];
  return best;
}

/** A word-sized sparkline on a fixed 0..top scale from 6 h before the time bar's hour to 42 h after: faint ticks at
 * local midnights, the hour marked, a dot at the peak ahead. */
function sparkSvg(pts: [number, number][], top: number, cursor: number, colour: string): string {
  const W = 54;
  const H = 14;
  const t0 = cursor - SPARK_BACK;
  const t1 = cursor + SPARK_AHEAD;
  const x = (t: number) => ((t - t0) / (t1 - t0)) * W;
  const y = (v: number) => H - 1 - (Math.max(0, Math.min(top, v)) / top) * (H - 2);
  let d = "";
  let pen = false;
  for (const [t, v] of pts) {
    if (t < t0 - 3 * 3600 || t > t1 + 3 * 3600 || !Number.isFinite(v)) {
      pen = false;
      continue;
    }
    d += `${pen ? "L" : "M"}${x(t).toFixed(1)},${y(v).toFixed(1)}`;
    pen = true;
  }
  const ticks = midnights(t0, t1).map((t) => `<line x1="${x(t).toFixed(1)}" x2="${x(t).toFixed(1)}" y1="${H - 4}" y2="${H}" class="pop-spark-tick"/>`).join("");
  const pk = peakAhead(pts, cursor);
  const dot = pk ? `<circle cx="${x(pk[0]).toFixed(1)}" cy="${y(pk[1]).toFixed(1)}" r="1.4" fill="${colour}"/>` : "";
  const cx = x(cursor).toFixed(1);
  return `<svg class="pop-spark" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="6 hours back to 42 hours ahead"><title>6 h back to 42 h ahead; ticks at midnight; dot at the peak</title>` +
    `<line x1="0" x2="${W}" y1="${H - 0.5}" y2="${H - 0.5}" class="pop-spark-base"/>${ticks}` +
    `<path d="${d}" fill="none" stroke="${colour}" stroke-width="1" stroke-linejoin="round"/>${dot}<line x1="${cx}" x2="${cx}" y1="0" y2="${H}" class="pop-spark-cur"/></svg>`;
}

/** A value of (time, value) points at t, linear between them; NaN outside. */
function valueAt(pts: [number, number][], t: number): number {
  for (let i = 0; i + 1 < pts.length; i++) {
    const [ta, a] = pts[i];
    const [tb, b] = pts[i + 1];
    if (t >= ta && t <= tb) return rawReadouts ? (t - ta <= tb - t ? a : b) : a + ((b - a) * (t - ta)) / (tb - ta || 1);
  }
  return NaN;
}

/** A model cell's speed (m/s for wind, m for waves) at every frame of a wind-shaped field, in time order. */
function cellSeries(w: WindField, id: number): [number, number][] {
  return w.frames
    .map((f, k) => {
      const { u, v } = windUV(w, k);
      return [Date.parse(f.valid_time) / 1000, Math.hypot(u[id], v[id])] as [number, number];
    })
    .sort((a, b) => a[0] - b[0]);
}

const sparkColours = () => (mapTheme() === "light" ? { wind: "#3f2477", waves: "#2d7aa3", current: "#1c4d61" } : { wind: "#b7a2dd", waves: "#7fb8d8", current: "#b6cbaf" }); // currents: the currents ramps' 2.418 m/s knot

function windLine(w: WindField, lng: number, lat: number): string | null {
  const id = windCellFor(w.mesh, lng, lat);
  if (id < 0) return null;
  const k = windFrameAt(w);
  if (k < 0) return `<b>Wind</b> no ${windName(w)} hour at this time`;
  const { u, v } = windUV(w, k);
  const from = ((Math.atan2(-u[id], -v[id]) * 180) / Math.PI + 360) % 360;
  const un = windUnit();
  const t = fieldT ?? Date.now() / 1000;
  const pts = cellSeries(w, id);
  const dKt = (valueAt(pts, t + 3 * 3600) - valueAt(pts, t)) * 1.943844;
  const word = !Number.isFinite(dKt) || Math.abs(dKt) < 2 ? "steady" : dKt > 0 ? "rising" : "easing";
  const pk = peakAhead(pts, t);
  const peak = pk ? `; peak ${(pk[1] * un.perMs).toFixed(un.digits)} ${un.label} ${fmtProbe.format(new Date(pk[0] * 1000))}` : "";
  const spd = Math.hypot(u[id], v[id]);
  return `<span class="pop-l1"><b>Wind</b> ${windArrow(from, spd * 1.943844 < LIGHT_KT)}${(spd * un.perMs).toFixed(un.digits)} ${un.label} from ${compass16(from)}${sparkSvg(pts, 35 * 0.514444, t, sparkColours().wind)}</span>` +
    `<br><small>${word}${peak}${turnAhead(w, id, t, from, spd)}${w.mesh.land[id] ? ", land cell" : ""}</small>`;
}

/** "; veering to NW by Sun 6 AM" when the wind 12 hours on comes from 45° or more away (both above light air). */
function turnAhead(w: WindField, id: number, t: number, from: number, spd: number): string {
  const target = t + 12 * 3600;
  let best = -1;
  w.frames.forEach((f, k) => {
    const dt = Math.abs(Date.parse(f.valid_time) / 1000 - target);
    if (dt <= 2 * 3600 && (best < 0 || dt < Math.abs(Date.parse(w.frames[best].valid_time) / 1000 - target))) best = k;
  });
  if (best < 0) return "";
  const { u, v } = windUV(w, best);
  const later = ((Math.atan2(-u[id], -v[id]) * 180) / Math.PI + 360) % 360;
  const light = LIGHT_KT / 1.943844;
  const turn = ((later - from + 540) % 360) - 180; // clockwise positive
  if (spd < light || Math.hypot(u[id], v[id]) < light || Math.abs(turn) < 45) return "";
  return `; ${turn > 0 ? "veering" : "backing"} to ${compass16(later)} by ${fmtProbe.format(new Date(Date.parse(w.frames[best].valid_time)))}`;
}

function waveLine(w: WindField, lng: number, lat: number, label = "Waves"): string | null {
  const id = nearestCell(w.mesh, lng, lat, w.mesh.cell_km ?? 2);
  if (id < 0 || w.mesh.land[id]) return null;
  const k = windFrameAt(w);
  if (k < 0) return `<b>${label}</b> no ${waveName(w)} hour at this time`;
  const { u, v } = windUV(w, k);
  const h = Math.hypot(u[id], v[id]);
  if (!Number.isFinite(h)) return null;
  const from = ((Math.atan2(-u[id], -v[id]) * 180) / Math.PI + 360) % 360;
  const t = fieldT ?? Date.now() / 1000;
  const pts = cellSeries(w, id);
  const d = valueAt(pts, t + 3 * 3600) - valueAt(pts, t);
  const word = !Number.isFinite(d) || Math.abs(d) < 0.1 ? "steady" : d > 0 ? "building" : "easing";
  const metric = windUnit().label === "m/s";
  const ht = (m: number) => (metric ? `${m.toFixed(2)} m` : `${(m * 3.28084).toFixed(1)} ft`);
  const pk = peakAhead(pts, t);
  const peak = pk ? `; peak ${ht(pk[1])} ${fmtProbe.format(new Date(pk[0] * 1000))}` : "";
  const tp = waveTp(w, k);
  const period = tp && tp[id] > 0 ? `, ${tp[id].toFixed(1)} s` : "";
  return `<span class="pop-l1"><b>${label}</b> ${ht(h)}${period} from ${compass16(from)}${sparkSvg(pts, 2.5, t, sparkColours().waves)}</span>` +
    `<br><small>${word}${peak}</small>`;
}

const fmtClock = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });

/** The current's tidal phase at an element for frame k: building or easing, and when it next turns (the along-axis
 * component crossing zero, between the 2 h steps), on the axis of the element's strongest current in the run. */
function localPhase(c: CurrentsField, id: number, k: number): string {
  let best = 0;
  let ax = 0;
  let ay = 1;
  for (let j = 0; j < c.steps; j++) {
    const s = Math.hypot(c.u[j][id], c.v[j][id]);
    if (s > best) [best, ax, ay] = [s, c.u[j][id] / s, c.v[j][id] / s];
  }
  if (best < 10) return "weak tidal current"; // under 10 cm/s (0.2 kt) at its strongest
  const along = (j: number) => c.u[j][id] * ax + c.v[j][id] * ay;
  const t = (j: number) => Date.parse(c.t0) / 1000 + j * c.step;
  let slack: number | null = null;
  for (let j = k; j < c.steps - 1; j++) {
    const a = along(j);
    const b = along(j + 1);
    if (a * b < 0) {
      slack = t(j) + (a / (a - b)) * c.step;
      break;
    }
  }
  const trend = k + 1 < c.steps && Math.abs(along(k + 1)) > Math.abs(along(k)) ? "building" : "easing";
  if (slack == null) return trend;
  const rounded = Math.round(slack / 600) * 600; // to 10 minutes: the steps are 2 h apart
  return `${trend}, turns about ${fmtClock.format(new Date(rounded * 1000))}`;
}

/** The NECOFS surface current at the element nearest the point (within 2 km), for the timeline's time. */
function currentLine(src: { mesh: CurrentsMesh; currents: CurrentsField }, lng: number, lat: number): string | null {
  const { mesh: m, currents: c } = src;
  const cos = Math.cos((lat * Math.PI) / 180);
  let id = -1;
  let d2 = Infinity;
  m.centres.forEach(([x, y], i) => {
    const d = ((x - lng) * cos) ** 2 + (y - lat) ** 2;
    if (d < d2) [id, d2] = [i, d];
  });
  if (id < 0 || Math.sqrt(d2) * 111.2 > (m.cell_km ?? 2)) return null;
  const k = frameAt(c);
  if (k < 0) return "<b>Current</b> no model hour at this time";
  const u = c.u[k][id];
  const v = c.v[k][id];
  const un = windUnit();
  const toward = ((Math.atan2(u, v) * 180) / Math.PI + 360) % 360;
  const t = fieldT ?? Date.now() / 1000;
  const t0 = Date.parse(c.t0) / 1000;
  const pts: [number, number][] = c.u.map((uk, j) => [t0 + j * c.step, Math.hypot(uk[id], c.v[j][id]) / 100]);
  return `<span class="pop-l1"><b>Current</b> ${((Math.hypot(u, v) / 100) * un.perMs).toFixed(un.digits + 1)} ${un.label} toward ${compass16(toward)}${sparkSvg(pts, 1.5, t, sparkColours().current)}</span>` +
    `<br><small>${localPhase(c, id, k)}</small>`;
}

/** Two half-length arrows on a north-up ring, each running in from the bearing it comes from and ending at the centre:
 * opposed, their heads meet head-on; aligned, they stack, coming in from the same side; across, they form a V. The
 * waves are a wavy line in the waves layer's blue-teal, the current a straight line in the currents layer's
 * yellow-green, so the line style tells them apart without colour. */
function vectorsSvg(waveTo: number, currentTo: number): string {
  const R = 20;
  let wave = `M0 ${R}`;
  for (let y = R; y >= 0.5; y -= 0.5) wave += `L${(1.3 * Math.sin((y / 4.5) * Math.PI)).toFixed(2)} ${y}`;
  const head = "M-3.2 4.8L0 0.4L3.2 4.8";
  const light = mapTheme() === "light";
  const arrow = (d: string, deg: number, colour: string) =>
    `<g transform="rotate(${Math.round(deg)})" stroke="${colour}"><path d="${d}${head}" fill="none"/></g>`;
  return `<svg class="pop-vec" viewBox="-24 -29 48 53" width="48" height="53" role="img" aria-label="Waves toward ${compass16(waveTo)}, current toward ${compass16(currentTo)}">` +
    `<circle r="22" fill="none" class="pop-vec-ring"/><circle r="1" class="pop-vec-c"/><text x="0" y="-26" class="pop-vec-n">N</text>` +
    `<g stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round">` +
    `${arrow(`M0 ${R}L0 0.4`, currentTo, light ? "#5f920c" : "#c2c43a")}${arrow(wave, waveTo, light ? "#2d7aa3" : "#7fb8d8")}</g></svg>`;
}

/** The waves' and the current's headings at a point (degrees toward), from the waves layer and the currents field,
 * for the compass where the wind-against-tide file has no cell. */
function headingsAt(src: PointSources, lng: number, lat: number): { waveTo: number; currentTo: number; along: number } | null {
  const w = src.waves;
  const c = src.currents;
  if (!w || !c) return null;
  const id = nearestCell(w.mesh, lng, lat, w.mesh.cell_km ?? 2);
  const k = windFrameAt(w);
  const kc = frameAt(c.currents);
  if (id < 0 || k < 0 || kc < 0 || w.mesh.land[id]) return null;
  const { u, v } = windUV(w, k);
  const cos = Math.cos((lat * Math.PI) / 180);
  let e = -1;
  let d2 = Infinity;
  c.mesh.centres.forEach(([x, y], i) => {
    const d = ((x - lng) * cos) ** 2 + (y - lat) ** 2;
    if (d < d2) [e, d2] = [i, d];
  });
  if (e < 0 || Math.sqrt(d2) * 111.2 > 2) return null;
  const deg = (a: number, b: number) => ((Math.atan2(a, b) * 180) / Math.PI + 360) % 360;
  const waveTo = deg(u[id], v[id]);
  const cu = c.currents.u[kc][e];
  const cv = c.currents.v[kc][e];
  const rad = (waveTo * Math.PI) / 180;
  // along: cm/s of the current in the waves' direction (negative: opposing them).
  return { waveTo, currentTo: deg(cu, cv), along: cu * Math.sin(rad) + cv * Math.cos(rad) };
}

/** Wind against tide at the point: the cell's level whenever it has one, factored into its parts; "none" only while
 * the overlay is on. */
function watLine(w: WatField, lng: number, lat: number, on: boolean, heads: { waveTo: number; currentTo: number; along: number } | null = null): string | null {
  const cell = watCellAt(w, lng, lat);
  if (cell == null) return null;
  const k = watFrameAt(w);
  if (k < 0) return on ? "No wave-current model hour at this time" : null;
  const f = w.frames[k];
  if (!f.i.includes(cell)) {
    if (!on) return null;
    const fig = heads ? vectorsSvg(heads.waveTo, heads.currentTo) : "";
    const un = windUnit();
    const part = heads ? `${((Math.abs(heads.along) / 100) * un.perMs).toFixed(un.digits + 1)} ${un.label} ${heads.along < 0 ? "opposing" : "following"}` : "";
    const what = heads ? `Waves from ${compass16((heads.waveTo + 180) % 360)}, current toward ${compass16(heads.currentTo)}, ${part}.` : "";
    return `No wave-current steepening<br><small>${fig}${what}</small><hr class="pop-rule"><small class="pop-src">${fmtProbe.format(new Date(f.valid_time))}, ${watNodes(w) ? "NECOFS" : "NWPS + NECOFS"} (model)</small>`;
  }
  const j2 = f.i.indexOf(cell);
  const un = windUnit();
  const kt = (cms: number) => `${((cms / 100) * un.perMs).toFixed(un.digits + 1)} ${un.label}`; // currents: a decimal finer than wind
  const cu = f.u[j2];
  const cv = f.v[j2];
  const to = (f.to[j2] * Math.PI) / 180;
  const against = -(cu * Math.sin(to) + cv * Math.cos(to)); // cm/s of the current running against the waves
  const tp = f.tp[j2] / 10;
  const r = -(against / 100) / ((9.81 * tp) / (2 * Math.PI));
  // Linear theory for waves entering the current from slack water: the period holds, the crests close up (wavelength
  // ratio c^2) and rise (height ratio 1 / sqrt(c (c + 2r))), so the waves steepen.
  const cr = r > -0.25 ? (1 + Math.sqrt(1 + 4 * r)) / 2 : NaN;
  const closer = Math.round((1 - cr ** 2) * 100);
  const higher = Math.round((1 / Math.sqrt(cr * (cr + 2 * r)) - 1) * 100);
  const sr = f.s[j2];
  const effect = sr >= 255 ? "Waves blocked: they break at the current's edge" : `Crests ${closer}% closer, ${higher}% higher, up to ${(sr / 10).toFixed(1)}&times; steeper`;
  return `<b>${WAT_LABELS[f.lv[j2]]}</b>` +
    `<br><small>${vectorsSvg(f.to[j2], ((Math.atan2(cu, cv) * 180) / Math.PI + 360) % 360)}${((f.hs[j2] / 100) * 3.28084).toFixed(1)} ft ${tp.toFixed(1)} s waves from ${compass16((f.to[j2] + 180) % 360)}, ${kt(against)} opposing. ` +
    `${effect} (r ${r.toFixed(2)}).</small>` +
    `<hr class="pop-rule"><small class="pop-src">${fmtProbe.format(new Date(f.valid_time))}, ${watNodes(w) ? "NECOFS" : `NWPS ${f.cycle.slice(11, 13)}Z + NECOFS`} (model)</small>`;
}

/** The readout at a point: the comfort index (where the page sets a boat), the SST layer's value while it shows, wind,
 * waves, the current, and wind against tide. */
const necofsShown = () => isWaves() && data.wind?.model === "necofs";
function pointText(lng: number, lat: number): string {
  const src = pointSrc ?? {};
  const sst = active === "sst" && data.raster && !rasterHidden() ? rasterText(data.raster, lng, lat) : null;
  const lines = [
    controls?.boat ? comfortLine(src, lng, lat) : null,
    sst ? `<span class="pop-l1"><b>Sea surface temperature</b> ${sst}</span>` : null,
    src.wind ? windLine(src.wind, lng, lat) : null,
    src.waves ? waveLine(src.waves, lng, lat, src.waves.model === "necofs" ? "Waves, NECOFS" : necofsShown() ? "Waves, NWPS" : "Waves") : null,
    necofsShown() && src.waves?.model !== "necofs" ? waveLine(data.wind!, lng, lat, "Waves, NECOFS") : null,
    src.currents ? currentLine(src.currents, lng, lat) : null,
    src.wat ? watLine(src.wat, lng, lat, !!overlay || !!data.wat, headingsAt(src, lng, lat)) : null,
  ].filter((l): l is string => !!l);
  if (!lines.length) return "No model cell here";
  const page = controls?.pointPage?.(lng, lat);
  const open = page ? `<a class="pop-detail pop-point" href="${page}" rel="nofollow">Open as a virtual buoy</a>` : "";
  return lines.join('<hr class="pop-rule">') + `<hr class="pop-rule"><button type="button" class="pop-detail">Cell detail</button>${open}`;
}


/* ---------- Cell detail: one cell's models on one time axis ---------- */

const CELL_BACK = 24 * 3600;
const CELL_AHEAD = 72 * 3600;
let cellAt: { lng: number; lat: number } | null = null;
let cellCursor: number | null = null; // the view's own cursor (epoch seconds); set by dragging, the time bar's hour on opening
let cellDialog: HTMLDialogElement | null = null;

/** A plot row: the series on a fixed 0..top scale across the view's window, midnight ticks, the cursor, the value at
 * the cursor written at the right (Tufte's direct label). */
function cellRow(label: string, unit: string, pts: [number, number][], top: number, scale: number, digits: number, colour: string, t0: number, t1: number, cursor: number): string {
  const W = 600;
  const H = 54;
  const x = (t: number) => ((t - t0) / (t1 - t0)) * W;
  const y = (v: number) => H - 2 - (Math.max(0, Math.min(top, v)) / top) * (H - 6);
  let d = "";
  let pen = false;
  for (const [t, v] of pts) {
    if (t < t0 || t > t1 || !Number.isFinite(v)) {
      pen = false;
      continue;
    }
    d += `${pen ? "L" : "M"}${x(t).toFixed(1)},${y(v).toFixed(2)}`;
    pen = true;
  }
  const ticks = midnights(t0, t1).map((t) => `<line x1="${x(t).toFixed(1)}" x2="${x(t).toFixed(1)}" y1="0" y2="${H}" class="cell-tick"/>`).join("");
  const now = valueAt(pts, cursor);
  const read = Number.isFinite(now) ? `${(now * scale).toFixed(digits)} ${unit}` : "--";
  return `<div class="cell-row"><span class="cell-label">${label}<small>0 to ${(top * scale).toFixed(0)} ${unit}</small></span>` +
    `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" class="cell-plot">${ticks}<line x1="0" x2="${W}" y1="${H - 2}" y2="${H - 2}" class="cell-base"/>` +
    `<path d="${d}" fill="none" stroke="${colour}" stroke-width="1.4" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>` +
    `<line x1="${x(cursor).toFixed(1)}" x2="${x(cursor).toFixed(1)}" y1="0" y2="${H}" class="cell-cursor"/></svg><span class="cell-read">${read}</span></div>`;
}

/** A row of downwind arrows under the wind plot, every 6 hours on the same axis, faint in light air; the direction at
 * the cursor written at the right. */
function cellDirRow(w: WindField, id: number, t0: number, t1: number, cursor: number): string {
  const pts = w.frames
    .map((f, k) => {
      const { u, v } = windUV(w, k);
      return { t: Date.parse(f.valid_time) / 1000, from: ((Math.atan2(-u[id], -v[id]) * 180) / Math.PI + 360) % 360, kt: Math.hypot(u[id], v[id]) * 1.943844 };
    })
    .filter((p) => p.t >= t0 && p.t <= t1);
  const arrows = pts
    .filter((p) => Math.round(p.t / 3600) % 6 === 0)
    .map((p) => `<span class="cell-dir${p.kt < LIGHT_KT ? " faint" : ""}" style="left:${((100 * (p.t - t0)) / (t1 - t0)).toFixed(2)}%">${windArrow(p.from)}</span>`)
    .join("");
  const at = pts.reduce<(typeof pts)[number] | null>((a, p) => (!a || Math.abs(p.t - cursor) < Math.abs(a.t - cursor) ? p : a), null);
  const read = at && Math.abs(at.t - cursor) <= 3600 ? `from ${compass16(at.from)}` : "--";
  return `<div class="cell-row"><span class="cell-label">Direction<small>arrows downwind</small></span><div class="cell-dirs">${arrows}</div><span class="cell-read">${read}</span></div>`;
}

/** Draw the open cell view for the time bar's hour. */
function renderCell(): void {
  if (!cellDialog || !cellAt || !cellDialog.open) return;
  const src = pointSrc ?? {};
  const { lng, lat } = cellAt;
  const now = Math.round(Date.now() / 3.6e6) * 3600;
  const t0 = now - CELL_BACK;
  const t1 = now + CELL_AHEAD;
  const cursor = cellCursor ?? fieldT ?? Date.now() / 1000;
  const un = windUnit();
  const c = sparkColours();
  const metric = un.label === "m/s";
  const rows: string[] = [];
  const notes: string[] = [];
  if (src.wind) {
    const id = windCellFor(src.wind.mesh, lng, lat);
    if (id >= 0) {
      rows.push(cellRow("Wind", un.label, cellSeries(src.wind, id), 35 * 0.514444, un.perMs, un.digits, c.wind, t0, t1, cursor));
      rows.push(cellDirRow(src.wind, id, t0, t1, cursor));
      const k = windFrameAt(src.wind);
      if (k >= 0) notes.push(`wind ${windName(src.wind)} ${src.wind.frames[k].cycle.slice(11, 13)}Z run, ${src.wind.frames[k].lead} h ahead`);
    }
  }
  if (src.waves) {
    const id = nearestCell(src.waves.mesh, lng, lat, src.waves.mesh.cell_km ?? 2);
    if (id >= 0 && !src.waves.mesh.land[id]) {
      rows.push(cellRow("Waves", metric ? "m" : "ft", cellSeries(src.waves, id), 2.5, metric ? 1 : 3.28084, metric ? 2 : 1, c.waves, t0, t1, cursor));
      const k = windFrameAt(src.waves);
      if (k >= 0) notes.push(`waves ${waveName(src.waves)} ${runText(src.waves.frames[k], false)}`);
    }
  }
  if (src.currents) {
    const { mesh: m, currents: cur } = src.currents;
    const cos = Math.cos((lat * Math.PI) / 180);
    let e = -1;
    let d2 = Infinity;
    m.centres.forEach(([x0, y0], i) => {
      const dd = ((x0 - lng) * cos) ** 2 + (y0 - lat) ** 2;
      if (dd < d2) [e, d2] = [i, dd];
    });
    if (e >= 0 && Math.sqrt(d2) * 111.2 <= 2) {
      const s0 = Date.parse(cur.t0) / 1000;
      const pts: [number, number][] = cur.u.map((uk, j) => [s0 + j * cur.step, Math.hypot(uk[e], cur.v[j][e]) / 100]);
      rows.push(cellRow("Current", un.label, pts, 1.5, un.perMs, un.digits + 1, c.current, t0, t1, cursor));
      notes.push(`current NECOFS run of ${fmtDay.format(new Date(cur.generated_at))}`);
    }
  }
  if (src.wat) {
    const cellIx = watCellAt(src.wat, lng, lat);
    if (cellIx != null) {
      const W = 600;
      const x = (t: number) => ((t - t0) / (t1 - t0)) * W;
      let blocks = "";
      for (const f of src.wat.frames) {
        const t = Date.parse(f.valid_time) / 1000;
        const k = f.i.indexOf(cellIx);
        if (k < 0 || t < t0 || t > t1) continue;
        blocks += `<rect x="${x(t - 3600).toFixed(1)}" width="${(x(t + 3600) - x(t - 3600)).toFixed(1)}" y="0" height="14" class="cell-lv cell-lv${f.lv[k]}"><title>${WAT_LABELS[f.lv[k]]}, ${fmtProbe.format(new Date(t * 1000))}</title></rect>`;
      }
      const wf = src.wat.frames[watFrameAt(src.wat)];
      const k = wf ? wf.i.indexOf(cellIx) : -1;
      const now = k >= 0 ? WAT_LABELS[wf!.lv[k]].toLowerCase() : "none";
      rows.push(`<div class="cell-row"><span class="cell-label">Wave-current<small>darker: steeper</small></span><svg viewBox="0 0 ${W} 14" preserveAspectRatio="none" class="cell-plot cell-band">` +
        `${midnights(t0, t1).map((t) => `<line x1="${x(t).toFixed(1)}" x2="${x(t).toFixed(1)}" y1="0" y2="14" class="cell-tick"/>`).join("")}${blocks}` +
        `<line x1="${x(cursor).toFixed(1)}" x2="${x(cursor).toFixed(1)}" y1="0" y2="14" class="cell-cursor"/></svg><span class="cell-read">${now}</span></div>`);
    }
  }
  if (controls?.boat) {
    const boat = controls.boat;
    const W = 600;
    const x = (t: number) => ((t - t0) / (t1 - t0)) * W;
    let blocks = "";
    for (let t = t0; t <= t1; t += 3600) {
      const cf = comfortAt(src, lng, lat, t, boat);
      if (!cf || cf.partial) continue;
      blocks += `<rect x="${x(t - 1800).toFixed(1)}" width="${(x(t + 1800) - x(t - 1800)).toFixed(1)}" y="0" height="14" class="cell-cf" style="fill:${comfortRgba(cf.score)}"><title>${COMFORT_WORDS[cf.level]} (${cf.score.toFixed(1)}), ${fmtProbe.format(new Date(t * 1000))}${cf.level ? `: ${cf.why.join("; ")}` : ""}</title></rect>`;
    }
    const now = comfortAt(src, lng, lat, cursor, boat);
    rows.unshift(`<div class="cell-row"><span class="cell-label">Comfort<small>${BOATS[boat].name.toLowerCase()}</small></span><svg viewBox="0 0 ${W} 14" preserveAspectRatio="none" class="cell-plot cell-band">` +
      `${midnights(t0, t1).map((t) => `<line x1="${x(t).toFixed(1)}" x2="${x(t).toFixed(1)}" y1="0" y2="14" class="cell-tick"/>`).join("")}${blocks}` +
      `<line x1="${x(cursor).toFixed(1)}" x2="${x(cursor).toFixed(1)}" y1="0" y2="14" class="cell-cursor"/></svg><span class="cell-read">${now ? now.score.toFixed(1) : "--"}</span></div>`);
  }
  const days = midnights(t0, t1).map((t) => `<span style="left:${((((t - t0) / (t1 - t0)) * 100) + 0.5).toFixed(2)}%">${fmtDayShort.format(new Date((t + 6 * 3600) * 1000))}</span>`).join("");
  const nowMark = `<span class="cell-now" style="left:${(((now - t0) / (t1 - t0)) * 100).toFixed(2)}%">now</span>`;
  cellDialog.querySelector(".cell-body")!.innerHTML =
    `<p class="cell-head"><b>${lat.toFixed(3)} N, ${Math.abs(lng).toFixed(3)} W</b> <span>${fmtProbe.format(new Date(cursor * 1000))}; drag across the plots to read another hour</span></p>` +
    rows.join("") +
    `<div class="cell-row cell-axis-row"><span></span><div class="cell-axis">${days}${nowMark}</div><span></span></div>` +
    `<p class="cell-note">${notes.join("; ")}. Models, not measurements; fixed scales as on the map. 24 h back to 72 h ahead${src.wind?.model === "gfs" ? "" : " (HRRR wind to 48 h)"}.</p>`;
}

function openCell(at: { lng: number; lat: number }): void {
  if (!cellDialog) {
    cellDialog = document.createElement("dialog");
    cellDialog.className = "cell-dialog";
    cellDialog.setAttribute("aria-label", "Cell detail");
    cellDialog.innerHTML = `<div class="cell-body"></div><button type="button" class="cell-close">Close</button>`;
    document.body.append(cellDialog);
    cellDialog.querySelector(".cell-close")!.addEventListener("click", () => cellDialog!.close());
    cellDialog.addEventListener("click", (e) => {
      if (e.target === cellDialog) cellDialog!.close();
    });
    cellDialog.addEventListener("close", () => (cellAt = null));
    // Dragging across the plots moves the view's own cursor (to the hour); the page behind stays as it is.
    let dragging = false;
    const scrub = (e: PointerEvent) => {
      const plot = cellDialog!.querySelector(".cell-plot");
      if (!plot) return;
      const r = plot.getBoundingClientRect();
      const f = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
      const now = Math.round(Date.now() / 3.6e6) * 3600;
      const t = Math.round((now - CELL_BACK + f * (CELL_BACK + CELL_AHEAD)) / 3600) * 3600;
      if (t === cellCursor) return;
      cellCursor = t;
      renderCell();
    };
    cellDialog.addEventListener("pointerdown", (e) => {
      if (!(e.target as Element).closest?.(".cell-plot")) return;
      dragging = true;
      scrub(e);
    });
    cellDialog.addEventListener("pointermove", (e) => {
      if (dragging) scrub(e);
    });
    window.addEventListener("pointerup", () => (dragging = false));
  }
  cellAt = at;
  cellCursor = null; // opens at the time bar's hour
  cellDialog.showModal();
  renderCell();
}

/** The readout's (i) buttons open their About entry (lis.ts listens). */
document.addEventListener("click", (e) => {
  const b = (e.target as Element).closest?.(".pop-about") as HTMLElement | null;
  if (b?.dataset.about) document.dispatchEvent(new CustomEvent("lhzn-about", { detail: { key: b.dataset.about } }));
});

/** Escape closes the map's readout (the cell view, a dialog, closes itself first). */
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && popup && !document.querySelector("dialog[open]")) closeValue();
});

/** The popup's "Cell detail" link (the popup's HTML is rewritten as the time moves, so one listener on the page). */
document.addEventListener("click", (e) => {
  const b = (e.target as Element).closest?.(".pop-detail");
  if (b && probePoint) openCell({ ...probePoint });
});

/** The frame nearest the timeline's time (now by default), or -1 when the time is outside the model run. */
function frameAt(c: CurrentsField): number {
  const k = Math.round(((fieldT ?? Date.now() / 1000) - Date.parse(c.t0) / 1000) / c.step);
  return k >= 0 && k < c.steps ? k : -1;
}

/** Follow the page timeline: the currents move to its time; satellite fields are daily and keep their dates. */
export async function setFieldTime(t: number | null): Promise<void> {
  fieldT = t;
  void maybeWindHistory();
  void maybeWaveDays();
  syncHeld(); // after the loads above have marked what they fetch
  if (probePoint) refreshPopup();
  if (cellAt && cellCursor == null) renderCell();
  if (data.history) return showHistoryFrame(historyIndex(data.history));
  if (hazard && !data.comfort) {
    const k = hazard.wind ? windFrameAt(hazard.wind) : -1;
    if (k !== comfortHour) {
      comfortHour = k;
      const box = document.getElementById("map");
      if (box) renderPanel(box);
    }
    paintComfort(await mapReady());
  }
  if (overlay && !data.wat) {
    const k = watFrameAt(overlay);
    if (k !== watFrame) {
      watFrame = k;
      const box = document.getElementById("map");
      if (box) renderPanel(box);
      paintWat(await mapReady());
    }
  }
  if (data.wat) {
    const k = watFrameAt(data.wat);
    if (k === watFrame) return;
    watFrame = k;
    const box = document.getElementById("map");
    if (box) renderPanel(box);
    return paintWat(await mapReady());
  }
  if (data.comfort) {
    const k = data.comfort.wind ? windFrameAt(data.comfort.wind) : -1;
    if (k !== comfortHour) {
      comfortHour = k;
      const box = document.getElementById("map");
      if (box) renderPanel(box); // the key names the hour and run
    }
    return paintComfort(await mapReady());
  }
  if (data.wind) {
    const k = windFrameAt(data.wind);
    if (k === windFrame) return;
    windFrame = k;
    const box = document.getElementById("map");
    if (box) renderPanel(box); // the key shows the hour and run
    return paintWind(await mapReady());
  }
  if (data.radar) {
    const k = radarFrameAt(data.radar);
    if (k === radarFrame) return;
    radarFrame = k;
    const box = document.getElementById("map");
    if (box) renderPanel(box); // the key names the hour
    return paintRadar(await mapReady());
  }
  const c = data.currents;
  if (!c) return;
  const k = frameAt(c);
  if (k === frame) return;
  const edge = (k < 0) !== (frame < 0);
  frame = k;
  if (edge) {
    const box = document.getElementById("map");
    if (box) renderPanel(box); // the key says when there is no model hour
  }
  paintFrame(await mapReady());
}

/* ---------- HRRR wind before the main file, by day ---------- */

// The main wind file reaches 24 h back. The hours before it are one file per UTC day, fetched when the time bar goes
// back past the main file with an HRRR field in use (the day of the time bar, and its neighbor at a day's edge), and
// merged into the one WindField object the page shares between the wind layer, comfort, the discomfort zones and the
// point readout (lis.ts caches each file once). Frame indices move with the merge, so the frame times are rebuilt and
// the frames on the map worked out again; decoded frames are keyed by frame object and stay valid. A day not held
// stays "failed", and the map says the day is not archived.
const windDays = new Map<string, WindField["frames"] | "loading" | "failed">(); // keyed "YYYY-MM-DD"
const windDaysMerged = new WeakMap<WindField, Set<string>>();
// The main file's first hour (s), noted before any day is merged in (as waveMainStart).
const windMainStart = new WeakMap<WindField, number>();
const isHrrr = (w: WindField | undefined | null): w is WindField => !!w && /HRRR/.test(w.source);

/** The HRRR fields on the map or in an open readout. */
function hrrrInUse(): WindField[] {
  const out = new Set<WindField>();
  if (data.wind && !isWaves() && isHrrr(data.wind)) out.add(data.wind);
  if (isHrrr(data.comfort?.wind)) out.add(data.comfort!.wind!);
  if (isHrrr(hazard?.wind)) out.add(hazard!.wind!);
  if (isWaves() && windFlow && isHrrr(windLineField)) out.add(windLineField!); // the wind lines over the crests
  if ((probePoint || cellAt) && isHrrr(pointSrc?.wind)) out.add(pointSrc!.wind!);
  return [...out];
}

/** Merge the wind days loaded so far into an HRRR field; true when frames were added. */
function mergeWindHistory(w: WindField | undefined | null): boolean {
  if (!isHrrr(w)) return false;
  if (!windMainStart.has(w) && w.frames.length) windMainStart.set(w, Date.parse(w.frames[0].valid_time) / 1000);
  const done = windDaysMerged.get(w) ?? new Set<string>();
  windDaysMerged.set(w, done);
  const have = new Set(w.frames.map((f) => f.valid_time));
  let added = false;
  for (const [day, frames] of windDays) {
    if (typeof frames === "string" || done.has(day)) continue;
    done.add(day);
    const add = frames.filter((f) => !have.has(f.valid_time));
    if (add.length) {
      w.frames.push(...add);
      added = true;
    }
  }
  if (added) {
    w.frames.sort((a, b) => Date.parse(a.valid_time) - Date.parse(b.valid_time));
    frameTimes.delete(w);
  }
  return added;
}

/** Fetch the day files when the time bar is before the first frame of an HRRR field in use; merge them as they load. */
async function maybeWindHistory(): Promise<void> {
  const fields = hrrrInUse();
  if (fields.map(mergeWindHistory).some(Boolean)) void refreshWindFrames();
  const load = controls?.windDay;
  if (!load || fieldT == null || !fields.length) return;
  if (!fields.some((w) => fieldT! < (windMainStart.get(w) ?? Infinity))) return;
  const days = [...new Set([fieldT - 3600, fieldT, fieldT + 3600].map((t) => new Date(t * 1000).toISOString().slice(0, 10)))];
  const want = days.filter((d) => !windDays.has(d));
  if (!want.length) return;
  for (const d of want) windDays.set(d, "loading");
  const note = mapToast("Fetching past HRRR wind…");
  const ref = fields[0];
  let got = 0;
  for (const d of want) {
    try {
      const h = await load(d);
      const same =
        h.encoding?.step === ref.encoding.step &&
        h.mesh?.nx === ref.mesh.nx &&
        h.mesh?.ny === ref.mesh.ny &&
        (ref.mesh.version == null || h.mesh.version === ref.mesh.version) &&
        (!ref.box || JSON.stringify(h.box) === JSON.stringify(ref.box));
      if (!same) throw new Error(`wind day ${d}: another grid or encoding than the wind file`);
      windDays.set(d, h.frames);
      got++;
    } catch (err) {
      console.warn(err);
      windDays.set(d, "failed");
    }
  }
  if (got) note.close();
  else note.close("No past HRRR wind for this day", 4000);
  const merged = [data.wind, data.comfort?.wind, hazard?.wind, pointSrc?.wind, windLineField].map(mergeWindHistory);
  if (merged.some(Boolean)) await refreshWindFrames();
  syncHeld();
}

/* Waves before the main file: one day file per UTC day, fetched when the time bar goes back past the main file's
 * first hour, and merged into whichever waves field is drawn (the near file is replaced by the whole one). */
const waveDays = new Map<string, WindField["frames"] | "loading" | "failed">(); // keyed "model:YYYY-MM-DD"
const waveDaysMerged = new WeakMap<WindField, Set<string>>();
// The main file's first hour (s), noted before any day is merged in: days merged earlier must not hide the days
// between them and the main file (a link to 300 h back once loaded only that day, and every later day was skipped).
const waveMainStart = new WeakMap<WindField, number>();

function mergeWaveDays(w: WindField): boolean {
  if (!waveMainStart.has(w) && w.frames.length) waveMainStart.set(w, Date.parse(w.frames[0].valid_time) / 1000);
  const done = waveDaysMerged.get(w) ?? new Set<string>();
  waveDaysMerged.set(w, done);
  const have = new Set(w.frames.map((f) => f.valid_time));
  const model = w.model ?? "nwps";
  let added = false;
  for (const [day, frames] of waveDays) {
    if (typeof frames === "string" || done.has(day) || !day.startsWith(`${model}:`)) continue;
    done.add(day);
    const add = frames.filter((f) => !have.has(f.valid_time));
    if (add.length) {
      w.frames.push(...add);
      added = true;
    }
  }
  if (added) {
    w.frames.sort((a, b) => Date.parse(a.valid_time) - Date.parse(b.valid_time));
    frameTimes.delete(w);
  }
  return added;
}

async function maybeWaveDays(): Promise<void> {
  const w = data.wind;
  const load = controls?.waveDay;
  if (!isWaves() || !w || !load || fieldT == null || w.model === "gfswave") return; // GFS-Wave: no daily files
  if (mergeWaveDays(w)) void refreshWindFrames();
  const start = waveMainStart.get(w);
  if (start == null || fieldT >= start) return;
  // The day of the time bar, and its neighbour when the hour sits at a day's edge.
  const days = [...new Set([fieldT - 3600, fieldT, fieldT + 3600].map((t) => new Date(t * 1000).toISOString().slice(0, 10)))];
  const model = w.model === "necofs" ? "necofs" : "nwps"; // waves only: the days hold NWPS or NECOFS
  const want = days.filter((d) => !waveDays.has(`${model}:${d}`));
  if (!want.length) return;
  for (const d of want) waveDays.set(`${model}:${d}`, "loading");
  const note = mapToast("Fetching past waves…");
  let got = 0;
  for (const d of want) {
    try {
      const doc = await load(d, model);
      const same = model === "necofs"
        ? typeof doc.mesh === "object" && doc.mesh.n === w.mesh.nx
        : doc.encoding?.step === w.encoding.step && (w.mesh.version == null || doc.mesh === w.mesh.version);
      if (!same) throw new Error(`waves day ${d}: another grid or encoding than the waves file`);
      waveDays.set(`${model}:${d}`, doc.frames);
      got++;
    } catch (err) {
      console.warn(err);
      waveDays.set(`${model}:${d}`, "failed");
    }
  }
  if (got) note.close();
  else note.close("No past waves for this day", 4000);
  if (data.wind && mergeWaveDays(data.wind)) await refreshWindFrames();
  syncHeld();
}

/** Work out the HRRR frames on the map again after a merge, and redraw the key, the field and any open readout. */
async function refreshWindFrames(): Promise<void> {
  windFrame = -2;
  comfortHour = -3;
  await setFieldTime(fieldT);
}

/** Whether the layer on the map has a frame at the time bar's time: false when its source holds nothing for it, null
 * at now, with no time-varying layer, or while a past file loads. */
function layerHolds(): boolean | null {
  if (fieldT == null || !active) return null;
  if (data.history) return historyIndex(data.history) >= 0;
  if (data.comfort) return data.comfort.wind ? windFrameAt(data.comfort.wind) >= 0 : null;
  if (data.wat) return watFrameAt(data.wat) >= 0;
  if (data.wind) {
    if ([...windDays.values(), ...waveDays.values()].includes("loading")) return null;
    return windFrameAt(data.wind) >= 0;
  }
  if (data.radar) return radarFrameAt(data.radar) >= 0;
  if (data.currents) return frameAt(data.currents) >= 0;
  return null;
}

const fmtHeldDay = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric" });

/** "Not archived for Sep 14, 2026: Waves." over the map while the layer's source holds nothing for the time bar's
 * time, with a link that asks for the day (an email to the page's address; the site keeps nothing). Nothing is drawn
 * in the layer's place. */
function syncHeld(): void {
  const box = document.getElementById("map");
  if (!box) return;
  let el = box.querySelector<HTMLElement>(".map-held");
  if (layerHolds() !== false) return el?.remove();
  const when = new Date(fieldT! * 1000);
  const day = nyDay.format(when);
  const name = controls?.choices.find((c) => c.kind === active)?.label ?? String(active);
  const ask = controls?.requestDay?.(day, name);
  if (!el) {
    el = document.createElement("div");
    el.className = "map-held";
    el.setAttribute("role", "status");
    box.append(el);
  }
  const key = `${day}|${name}`;
  if (el.dataset.key === key) return;
  el.dataset.key = key;
  el.innerHTML = `Not archived for ${fmtHeldDay.format(when)}: ${name}.${ask ? ` <a href="${ask}">Request this day</a>` : ""}`;
}

/** A short notice over the map (styled as the hover hints). close() removes it; with a message, it shows that and
 * fades after `ms`. */
function mapToast(text: string): { close: (msg?: string, ms?: number) => void } {
  const box = document.getElementById("map");
  const el = document.createElement("div");
  el.className = "map-toast";
  el.setAttribute("role", "status");
  el.setAttribute("aria-live", "polite");
  el.textContent = text;
  box?.append(el);
  return {
    close: (msg, ms = 0) => {
      if (!msg) return el.remove();
      el.textContent = msg;
      window.setTimeout(() => {
        el.classList.add("out");
        window.setTimeout(() => el.remove(), 400);
      }, ms);
    },
  };
}

/* ---------- Panel ---------- */

const fmtDay = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" });


function scaleHtml(meta: Meta, ripKey = false): string {
  if (active === "comfort" && !ripKey) {
    const stops = comfortStops().map(([sc, c, a]) => `${hexA(c, a)} ${((sc / SCORE_TOP) * 100).toFixed(1)}%`).join(",");
    return `<div class="field-scale comfort-scale"><i class="field-bar" style="background:linear-gradient(90deg,${stops})"></i><span class="cs-ticks">${Array.from({ length: SCORE_TOP + 1 }, (_, i) => `<span title="${i < COMFORT_WORDS.length ? `${i}+: ${COMFORT_WORDS[i]}` : `${i}${i < SCORE_TOP ? "+" : ""}: Discomfort + ${i - 3}`}">${i}</span>`).join("")}</span></div>`;
  }
  if (ripKey || active === "wat") {
    return `<div class="field-scale wat-scale">${[1, 2, 3, 4].map((l) => `<span>${ripSwatch(l)}${WAT_SHORT[l]}</span>`).join("")}</div>`;
  }
  if (isWaves() && waveShade === "period") {
    const at = (s: number) => `${((s / PERIOD_TOP) * 100).toFixed(1)}%`;
    const stops = periodStops().map(([s, c]) => `${c} ${at(s)}`);
    return `<div class="field-scale"><span>0</span><i class="field-bar" style="background:linear-gradient(90deg,${stops.join(",")})"></i><span>${PERIOD_TOP} s</span></div>`;
  }
  if (isWaves()) {
    const at = (m: number) => `${((m / WAVE_TOP) * 100).toFixed(1)}%`;
    const stops = waveStops().map(([m, c]) => `${c} ${at(m)}`);
    return `<div class="field-scale"><span>0</span><i class="field-bar" style="background:linear-gradient(90deg,${stops.join(",")})"></i><span>${(WAVE_TOP * 3.28084).toFixed(0)} ft (${WAVE_TOP} m)</span></div>`;
  }
  if (active === "wind") {
    const un = windUnit();
    const at = (s: number) => `${((s / WIND_TOP) * 100).toFixed(1)}%`;
    const stops = windStops().map(([s, c]) => `${c} ${at(s)}`);
    const v = (s: number) => (s * un.perMs).toFixed(0);
    return `<div class="field-scale"><span>0</span><i class="field-bar" style="background:linear-gradient(90deg,${stops.join(",")})"></i><span>${v(WIND_TOP)} ${un.label}</span></div>`;
  }
  if (active === "radar") {
    const sp = controls?.speed ?? { label: "cm/s", perCms: 1, digits: 0 };
    const v = (ms: number) => {
      const x = ms * 100 * sp.perCms;
      return x < 10 ? x.toFixed(1) : x.toFixed(0);
    };
    const ticks = [0.25].map((ms) => `<span style="left:${((ms / MEASURED_TOP) * 100).toFixed(1)}%">${v(ms)}</span>`).join("");
    return `<div class="field-scale cur-scale"><div class="cur-key"><i class="field-bar" style="background:linear-gradient(90deg,${goldRamp().join(",")})"></i><div class="cur-ticks"><span style="left:0">0</span>${ticks}</div></div><span>${v(MEASURED_TOP)}+ ${sp.label}</span></div>`;
  }
  if (active === "currents") {
    // Currents are stored in cm/s and shown in the reader's unit, with ticks at the ramp's knots.
    const sp = controls?.speed ?? { label: "cm/s", perCms: 1, digits: 0 };
    const pct = (ms: number) => `${(curPos(ms) * 100).toFixed(1)}%`;
    const stops = curRamp().map(([ms, c]) => `${c} ${pct(ms)}`).join(",");
    const v = (ms: number) => {
      const x = ms * 100 * sp.perCms;
      return x < 0.1 ? x.toFixed(2) : x < 10 ? x.toFixed(1) : x.toFixed(0);
    };
    // The last knot sits at the bar's end (the clamp), so it is labelled there with the unit.
    const top = CURRENTS_KNOTS[CURRENTS_KNOTS.length - 1];
    const ticks = CURRENTS_KNOTS.slice(0, -1).map((ms) => `<span style="left:${pct(ms)}">${v(ms)}</span>`).join("");
    return `<div class="field-scale cur-scale"><div class="cur-key"><i class="field-bar" style="background:linear-gradient(90deg,${stops})"></i><div class="cur-ticks">${ticks}</div></div><span>${v(top)} ${sp.label}</span></div>`;
  }
  const ramp = RAMPS[meta.ramp];
  if (meta.stops && meta.range) {
    const local = sstLocal();
    const [lo, hi] = local ?? meta.range;
    // Day or the time bar's days: the core's colours over the lowest to highest; year: the whole scale.
    const grad = local
      ? meta.stops().filter(([v]) => v >= SST_CORE[0] && v <= SST_CORE[1]).map(([v, c]) => `${c} ${(((v - SST_CORE[0]) / (SST_CORE[1] - SST_CORE[0])) * 100).toFixed(1)}%`).join(",")
      : meta.stops().map(([v, c]) => `${c} ${(((v - lo) / (hi - lo)) * 100).toFixed(1)}%`).join(",");
    const fmt = (v: number) => (local ? sstShown(v).toFixed(1) : sstShown(v).toFixed(0));
    const lines = sstF() ? "lines every 2 °F, 1 °F Apr to Nov" : "lines every 1 °C, 0.5 °C Apr to Nov";
    return `<div class="field-scale"><span>${fmt(lo)}</span><i class="field-bar" style="background:linear-gradient(90deg,${grad})"></i><span>${fmt(hi)} ${sstUnit()}; ${lines}</span></div>`;
  }
  const fmt = (v: number) => (v === 0 ? "0" : meta.log && v < 1 ? v.toFixed(2) : v.toFixed(meta.digits));
  return `<div class="field-scale"><span>${fmt(range[0])}</span><i class="field-bar" style="background:linear-gradient(90deg,${ramp.join(",")})"></i><span>${fmt(range[1])} ${meta.unit}</span></div>`;
}

/** "Oct 7", or a span for a composite: "Oct 1-7", "Sep 30-Oct 7". */
function daySpan(from: Date, to: Date): string {
  const a = fmtDay.format(from);
  const b = fmtDay.format(to);
  if (a === b) return b;
  const [ma] = a.split(" ");
  const [mb, db] = b.split(" ");
  return ma === mb ? `${a}\u2013${db}` : `${a}\u2013${mb} ${db}`;
}


function renderPanel(fallback: HTMLElement): void {
  syncHeld(); // a new layer or frame
  // Below the map when the page has the slot (the key never covers the field), on the map otherwise.
  const container = document.getElementById("map-foot") ?? fallback;
  panel?.remove();
  if (!controls) return;
  syncControls();
  const meta = active
    ? isWaves() && data.wind?.model === "necofs"
      ? NECOFS_WAVES_META
      : isWaves() && data.wind?.model === "gfswave"
        ? GFS_WAVES_META
      : active === "wind" && data.wind?.model === "gfs"
        ? GFS_WIND_META
        : active === "currents" && data.currents?.label === "DOPPIO"
          ? DOPPIO_CURRENTS_META
          : META[active]
    : null;
  if (!meta || !active) {
    panel = null; // no field, no panel: the map stays clear
    return;
  }
  panel = document.createElement("div");
  panel.className = "field-panel";
  let body = "";
  {
    const r = data.raster;
    const c = data.currents;
    const rd = data.radar;
    const rf = rd && radarFrame >= 0 ? rd.frames[radarFrame] : null;
    const w = data.wind;
    const wt = data.wat;
    const tf = wt && watFrame >= 0 ? wt.frames[watFrame] : null;
    // The dates of the data, not of the job: from the oldest pixel in a composite to the newest.
    const ages = r ? r.age_days.filter((a): a is number => a != null) : [];
    // A loop, not Math.min(...ages): the shelf's raster holds about 800,000 ages, past the engine's argument limit.
    const newest = ages.length ? ages.reduce((m, x) => (x < m ? x : m), Infinity) : 0;
    const oldest = ages.length ? ages.reduce((m, x) => (x > m ? x : m), -Infinity) : 0;
    const day = (age: number) => new Date(Date.parse(r!.time) - age * 86400e3);
    const wf = w && windFrame >= 0 ? w.frames[windFrame] : null;
    const cm = data.comfort;
    const cf = cm?.wind && comfortHour >= 0 ? cm.wind.frames[comfortHour] : null;
    const when = cm
      ? cf
        ? `${fmtProbe.format(new Date(cf.valid_time))}, HRRR ${cf.cycle.slice(11, 13)}Z run${cm.waves && windFrameAt(cm.waves) < 0 ? ", wind only" : ""}`
        : "no HRRR hour"
      : wt
      ? tf
        ? `${fmtProbe.format(new Date(tf.valid_time))}, ${watRun(wt!, tf)}`
        : "no model hour"
      : rd
      ? rf
        ? `${fmtProbe.format(new Date(rf.valid_time))}${radarAge(rd, radarFrame)}, ${rf.n} cells`
        : "no radar hour"
      : r
      ? rasterHidden()
        ? "none shown"
        : daySpan(day(r.window_days > 2 ? oldest : newest), day(newest))
      : c
        ? frame >= 0
          ? "model"
          : "no model hour"
        : w
          ? wf
            ? `${fmtProbe.format(new Date(wf.valid_time))}, ${runText(wf, false)}`
            : `no ${isWaves() ? waveName(w) : windName(w)} hour`
          : "";
    const span = r && r.window_days > 2 && oldest - newest >= 1 ? ` Each pixel is the latest clear view in the last ${Math.round(oldest) + 1} days; older pixels are fainter.` : "";
    const run = cm
      ? " Each hour from HRRR wind (14 days back to 48h ahead), the wave model's waves and wind against tide (24h back; wind only before that); the time bar below moves it."
      : wt
      ? watNodes(wt)
        ? " Hourly from 24h back to 72h ahead: the day's NECOFS currents with its nearest 3-hourly waves; the time bar below moves it."
        : " Every 2 hours from 24h back to 72h ahead: the newest NWPS run for each hour with the day's NECOFS currents; the time bar below moves it."
      : rd
      ? ` Hourly, the ${rd.frames.length} hours to ${fmtProbe.format(new Date(rd.frames[rd.frames.length - 1].valid_time))} (the network publishes a few hours behind); the time bar below moves it.`
      : c
      ? c.label === "DOPPIO"
        ? ` Every 2 hours of the newest DOPPIO run, from 24h back to ${Math.round(((c.steps - 1) * c.step) / 3600) - 24}h ahead; the time bar below moves it.`
        : ` Run of ${fmtDay.format(new Date(c.generated_at))}, covering 24h back to 72h ahead; the time bar below moves it.`
      : w
        ? isWaves()
          ? w.model === "necofs"
            ? " Every 3 hours from the newest NECOFS run (daily) to 72h ahead; earlier hours, each from the newest run that held it, load from the daily files as the time bar goes back. The time bar below moves it."
            : w.model === "gfswave"
            ? " Each hour from the newest GFS-Wave run that covers it, 24h back to 72h ahead; the time bar below moves it."
            : " Each hour from the newest NWPS run that covers it (00 and 12 UTC), to 72h ahead; earlier hours load from the daily files as the time bar goes back. The time bar below moves it."
          : w.model === "gfs"
            ? " Each hour from the newest GFS run that covers it, 24h back to 72h ahead; the time bar below moves it."
            : " Each hour from the newest HRRR run that covers it, 14 days back (hours before the last 24 load on the first step back) to 48h ahead; the time bar below moves it."
        : "";
    const credit = cm ? [cm.wind?.attribution, cm.waves?.attribution].filter(Boolean).join(" ") : wt ? wt.attribution : rd ? rd.attribution : r ? r.attribution : c ? c.source : w ? w.attribution : "";
    const boat = controls?.boat ?? "console";
    const name = cm ? `${boatIcon(boat, 10)} ${meta.short}, ${BOATS[boat].name.toLowerCase()}` : meta.short;
    // The Sound's currents layer links to the same model in 3D (/long-island-sound/currents-3d/).
    const in3d = c && !cm && !wt && !r && location.pathname.startsWith("/long-island-sound/")
      ? `<a class="field-3d" href="/long-island-sound/currents-3d/" title="The same model in 3D, below the surface">In 3D</a>` : "";
    body = `<div class="field-key"><span class="field-name" title="${meta.title}">${name}</span><span class="field-when">${when}</span>
      ${active === "sst" && r ? rangeSwitch() : ""}${active === "currents" && c ? flowSwitch() : ""}${active === "radar" && rd ? flowSwitch() : ""}${active === "wind" && w ? flowSwitch() : ""}${isWaves() && w ? flowSwitch() + waveSwitch() : ""}<button type="button" class="field-info" aria-haspopup="dialog" aria-label="About this layer" title="About this layer">i</button>${in3d}</div>
      ${scaleHtml(meta)}${isWaves() && controls?.measuredWaves?.().length ? `<span class="obs-key" title="Measured at the ${w?.model === "gfswave" ? "NDBC" : "LISICOS"} wave buoys; click a ring">measured</span>` : ""}
      <p class="field-note" hidden><b>${meta.title}.</b> ${meta.note}${active === "currents" && flowMode === "lines" ? (c?.label === "DOPPIO" ? DOPPIO_FLOW_NOTE : FLOW_NOTE) : ""}${active === "wind" && flowMode === "lines" ? (w?.model === "gfs" ? GFS_WIND_NOTE : WIND_NOTE) : ""}${active === "radar" && flowMode === "lines" ? RADAR_NOTE : ""}${isWaves() ? waveNote() : ""}${span}${run} <span class="field-credit">${credit}</span></p>`;
    if (overlay && !wt) {
      const of = watFrame >= 0 ? overlay.frames[watFrame] : null;
      body += `<div class="field-key field-overlay"><span class="field-name" title="${META.wat.title}">+ ${META.wat.short}</span><span class="field-when">${of ? watRun(overlay, of) : "no model hour"}</span>
        <button type="button" class="field-info" data-about="map-wat" aria-haspopup="dialog" aria-label="About wind against tide" title="About wind against tide">i</button>${scaleHtml(META.wat, true)}</div>`;
    }
    if (hazard && !cm) {
      const hb = controls?.boat ?? "console";
      const hf = hazard.wind && comfortHour >= 0 ? hazard.wind.frames[comfortHour] : null;
      body += `<div class="field-key field-overlay"><span class="field-name" title="Where the comfort index for your boat reaches 3 (Discomfort)">+ ${boatIcon(hb, 10)} Discomfort zones, ${BOATS[hb].name.toLowerCase()}</span><span class="field-when">${hf ? `HRRR ${hf.cycle.slice(11, 13)}Z run` : "no HRRR hour"}</span>
        <button type="button" class="field-info" data-about="map-comfort" aria-haspopup="dialog" aria-label="About the comfort index" title="About the comfort index">i</button><i class="hatch-swatch" style="background:${hatchCss(comfortRose(), "0 0/100% 100%")}"></i></div>`;
    }
  }
  panel.innerHTML = body;
  container.prepend(panel);
  panel.querySelectorAll<HTMLButtonElement>(".field-range button").forEach((b) =>
    b.addEventListener("click", () => {
      const k: SstRange = b.dataset.range === "global" || b.dataset.range === "days" ? b.dataset.range : "day";
      if (k === sstRange) return;
      sstRange = k;
      try {
        localStorage.setItem(SST_RANGE_KEY, k);
      } catch {
        /* private mode: the switch holds for this page */
      }
      void repaintRaster();
    }),
  );
  panel.querySelectorAll<HTMLButtonElement>("[data-flow]").forEach((b) =>
    b.addEventListener("click", () => {
      const k: FlowMode = b.dataset.flow === "arrows" ? "arrows" : "lines";
      if (k === flowMode) return;
      flowMode = k;
      try {
        localStorage.setItem(FLOW_KEY, k);
      } catch {
        /* private mode: the switch holds for this page */
      }
      void mapReady().then(draw);
      renderPanel(fallback);
      announceFlow();
    }),
  );
  panel.querySelector<HTMLButtonElement>("[data-anim]")?.addEventListener("click", () => {
    flowAnimate = !flowAnimate;
    flow?.setAnimate(flowAnimate);
    waveFlow?.setAnimate(flowAnimate);
    windFlow?.setAnimate(flowAnimate);
    renderPanel(fallback);
    announceFlow();
  });
  panel.querySelectorAll<HTMLButtonElement>("[data-wshade]").forEach((b) =>
    b.addEventListener("click", () => {
      const k: WaveShade = b.dataset.wshade === "period" ? "period" : "height";
      if (k === waveShade) return;
      waveShade = k;
      void mapReady().then(draw); // the fill's colour scale changes with it
      renderPanel(fallback);
      announceFlow();
    }),
  );
  panel.querySelectorAll<HTMLButtonElement>("[data-wmodel]").forEach((b) =>
    b.addEventListener("click", () => {
      const k = b.dataset.wmodel === "necofs" ? "necofs" : "nwps";
      if (k !== (data.wind?.model ?? "nwps")) controls?.setWaveModel?.(k);
    }),
  );
  panel.querySelector<HTMLButtonElement>("[data-smooth]")?.addEventListener("click", () => {
    smoothLines = !smoothLines;
    for (const s of [flow, waveFlow, windFlow]) s?.setRaw(linesRaw());
    renderPanel(fallback);
    announceFlow();
  });
  panel.querySelector<HTMLButtonElement>("[data-cells]")?.addEventListener("click", () => {
    cellEdges = !cellEdges;
    void mapReady().then(draw);
    renderPanel(fallback);
    announceFlow();
  });
  panel.querySelector<HTMLButtonElement>("[data-wl]")?.addEventListener("click", () => {
    windLines = !windLines;
    void mapReady().then(draw);
    renderPanel(fallback);
    announceFlow();
  });
  panel.querySelectorAll<HTMLButtonElement>(".field-info").forEach((info) =>
    info.addEventListener("click", () => {
      if (!active) return;
      // The page shows the layer's explanation in its About dialog (lis.ts listens).
      document.dispatchEvent(new CustomEvent("lhzn-about", { detail: { key: info.dataset.about ?? `map-${active}` } }));
    }),
  );
}

/* ---------- Map controls: expand and layers ---------- */

const ICON_EXPAND = `<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M3 8V3h5M12 3h5v5M17 12v5h-5M8 17H3v-5" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>`;
const ICON_SHRINK = `<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M8 3v5H3M17 8h-5V3M12 17v-5h5M3 12h5v5" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>`;
const ICON_LAYERS = `<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M10 3l7 4-7 4-7-4z" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M3 10.5l7 4 7-4M3 14l7 4 7-4" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>`;

let expandButton: HTMLButtonElement | null = null;
let layersButton: HTMLButtonElement | null = null;
let drawer: HTMLElement | null = null;

/** Keep the controls' state in step with the page's (the wide state and the chosen layer). */
function syncControls(): void {
  if (expandButton && controls) {
    expandButton.innerHTML = controls.wide ? ICON_SHRINK : ICON_EXPAND;
    const label = controls.wide ? "Smaller map" : "Larger map";
    expandButton.title = label;
    expandButton.setAttribute("aria-label", label);
    expandButton.setAttribute("aria-pressed", String(controls.wide));
  }
  if (drawer && controls) renderDrawer();
}

function renderDrawer(): void {
  if (!drawer || !controls) return;
  const btn = (c: FieldControls["choices"][number]) =>
    `<button type="button" class="layers-choice" data-kind="${c.kind}" aria-pressed="${c.kind === controls!.chosen}">${c.label}</button>`;
  const main = controls.choices.filter((c) => !c.more);
  const more = controls.choices.filter((c) => c.more);
  const open = more.some((c) => c.kind === controls!.chosen);
  const ovs = controls.overlays ?? [];
  drawer.innerHTML = `<p class="layers-title">Layer</p>${main.map(btn).join("")}` +
    (more.length ? `<details class="layers-more"${open ? " open" : ""}><summary>More layers</summary>${more.map(btn).join("")}</details>` : "") +
    (ovs.length ? `<p class="layers-title">Overlay</p>${ovs.map((o) => `<button type="button" class="layers-choice layers-overlay" data-ov="${o.key}" aria-pressed="${o.on}">${o.label}</button>`).join("")}` : "");
}

function closeDrawer(): void {
  drawer?.remove();
  drawer = null;
  layersButton?.setAttribute("aria-expanded", "false");
}

function openDrawer(container: HTMLElement): void {
  drawer = document.createElement("div");
  drawer.className = "layers-drawer";
  drawer.setAttribute("role", "dialog");
  drawer.setAttribute("aria-label", "Map layer");
  renderDrawer();
  drawer.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>(".layers-choice");
    if (!b || !controls) return;
    closeDrawer();
    if (b.classList.contains("layers-overlay")) {
      const o = controls.overlays?.find((x) => x.key === b.dataset.ov);
      o?.onToggle(!o.on);
    }
    else controls.onPick(b.dataset.kind as FieldKind | "none");
  });
  container.appendChild(drawer);
  layersButton?.setAttribute("aria-expanded", "true");
  drawer.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
}

function addControls(map: maplibregl.Map): void {
  const group = document.createElement("div");
  group.className = "maplibregl-ctrl maplibregl-ctrl-group field-ctrls";
  expandButton = document.createElement("button");
  expandButton.type = "button";
  expandButton.addEventListener("click", () => controls?.onWide(!controls.wide));
  layersButton = document.createElement("button");
  layersButton.type = "button";
  layersButton.innerHTML = ICON_LAYERS;
  layersButton.title = "Map layer";
  layersButton.setAttribute("aria-label", "Map layer");
  layersButton.setAttribute("aria-haspopup", "dialog");
  layersButton.setAttribute("aria-expanded", "false");
  layersButton.addEventListener("click", (e) => {
    e.stopPropagation();
    if (drawer) closeDrawer();
    else openDrawer(map.getContainer());
  });
  group.append(expandButton, layersButton);
  map.addControl({ onAdd: () => group, onRemove: () => group.remove() }, "top-right");
  document.addEventListener("click", (e) => {
    if (drawer && !drawer.contains(e.target as Node)) closeDrawer();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && drawer) {
      closeDrawer();
      layersButton?.focus();
    }
  });
  syncControls();
}

/* ---------- Public ---------- */

function draw(map: maplibregl.Map): void {
  clear(map);
  if (!active) return;
  if (data.wat) addWat(map, data.wat);
  else if (data.raster) addRaster(map, data.raster);
  else if (data.mesh && data.currents) addCurrents(map, data.mesh, data.currents);
  else if (data.radar) addRadar(map, data.radar);
  else if (data.wind) addWind(map, data.wind);
  else if (data.comfort) addComfort(map, data.comfort, true, zonesOnComfort);
  if (overlay && !data.wat) addWat(map, overlay, !(data.wind || data.currents));
  if (hazard && !data.comfort) addComfort(map, hazard, false, true);
  addCellEdges(map);
  drawProbeCell(map); // after a theme switch, the outline comes back on top
}

/** The cells' outlines over the currents, HF radar, wind or waves shading, beneath the arrows, when asked for. */
function addCellEdges(map: maplibregl.Map): void {
  if (!cellEdges) return;
  const cur = !!map.getLayer("cur-fill");
  const rad = !cur && !!map.getLayer("radar-fill");
  if (!cur && !rad && !map.getLayer("wind-fill")) return;
  const before = cur ? "cur-arrows" : rad ? "radar-arrows" : "wind-arrows";
  map.addLayer(
    {
      id: "cell-edge",
      type: "line",
      source: cur ? "cur-mesh" : rad ? "radar-cells" : "wind-cells",
      ...(isWaves() ? { filter: ["!=", ["get", "land"], 1] as maplibregl.FilterSpecification } : {}),
      paint: { "line-color": mapTheme() === "light" ? "#1c2a48" : "#f4f1e8", "line-opacity": 0.3, "line-width": 0.5 },
    },
    map.getLayer(before) ? before : undefined,
  );
}

/** Show a field (or none) with its data, and the panel with the page's controls. */
export async function showField(kind: FieldKind | null, payload: FieldData, ctl: FieldControls): Promise<void> {
  const sameLayer = kind === active && payload.raster === shownRaster && payload.currents === data.currents && payload.radar === data.radar && payload.wind === data.wind && payload.wat === data.wat && payload.comfort === data.comfort && (payload.overlay ?? null) === overlay && (kind === "comfort" ? !!payload.hazard === zonesOnComfort : (payload.hazard ?? null) === hazard);
  if (!sameLayer) closeValue(); // a value from another layer
  active = kind;
  data = kind ? { ...payload } : {};
  overlay = kind && kind !== "wat" ? (payload.overlay ?? null) : null;
  hazard = kind && kind !== "comfort" ? (payload.hazard ?? null) : null;
  zonesOnComfort = kind === "comfort" && !!payload.hazard;
  delete data.overlay;
  delete data.hazard;
  shownRaster = payload.raster;
  controls = ctl;
  histIndex = -1;
  if (data.history?.lazy) histIndex = data.history.header.days.length - 1; // the payload's raster: the newest day
  else if (data.history) {
    histIndex = historyIndex(data.history);
    data.raster = historyRaster(data.history, Math.max(0, histIndex)); // hidden at -1 (addRaster)
  }
  if (data.currents) frame = frameAt(data.currents);
  radarFrame = data.radar ? radarFrameAt(data.radar) : -1;
  for (const w of [data.wind, data.comfort?.wind, hazard?.wind]) mergeWindHistory(w); // the history, once loaded
  if (data.wind) windFrame = windFrameAt(data.wind);
  const cmSrc = data.comfort ?? hazard;
  comfortHour = cmSrc?.wind ? windFrameAt(cmSrc.wind) : -1;
  const wat = watOf();
  watFrame = wat ? watFrameAt(wat) : -1;
  if (sameLayer) refreshPopup(); // e.g. the unit changed
  if (data.history) range = historyRange(data.history);
  else if (data.raster) range = rangeOf(META[data.raster.kind], data.raster.values.map((v) => (v == null ? NaN : v * data.raster!.scale)));
  else if (data.currents) range = META.currents.range!;
  else if (data.radar) range = META.radar.range!;
  else if (data.wind) range = META[isWaves() ? "waves" : "wind"].range!;
  // The panel first, so the picker, colour bar and source show while the map is still loading its tiles.
  const box = document.getElementById("map");
  if (box) renderPanel(box);
  void maybeWindHistory(); // a layer shown with the time bar already back past the main wind file
  void maybeWaveDays(); // the same for the waves
  const map = await mapReady();
  if (!clickBound) {
    clickBound = true;
    addControls(map);
    onStyle((m) => draw(m)); // a theme switch drops the layers; draw them again
    if (window.matchMedia("(hover: hover)").matches) {
      const ml = (await import("maplibre-gl")).default;
      let tip: maplibregl.Popup | null = null;
      const hide = () => {
        tip?.remove();
        tip = null;
      };
      map.on("mousemove", (e) => {
        const f = active === "comfort" && !popup && map.getLayer("comfort-fill") ? map.queryRenderedFeatures(e.point, { layers: ["comfort-fill"] })[0] : undefined;
        const s = f && typeof f.id === "number" ? (map.getFeatureState({ source: "comfort-cells", id: f.id }).s as number | undefined) : undefined;
        if (s == null || s < 0) return hide();
        tip ??= new ml.Popup({ closeButton: false, closeOnClick: false, className: "pin-pop hover-pop", offset: 14, focusAfterOpen: false }).addTo(map);
        tip.setLngLat(e.lngLat).setHTML(`<b>${COMFORT_WORDS[Math.max(0, Math.min(3, Math.floor(s)))]}</b> ${comfortGauge(s)}`);
      });
      map.on("mouseout", hide);
      map.on("click", hide);
    }
    map.on("click", async (e) => {
      const rd = active === "radar" ? data.radar : undefined;
      if (rd) {
        const hit = map.queryRenderedFeatures(e.point, { layers: ["radar-fill"] })[0];
        if (hit && typeof hit.id === "number") void showValue(map, e.lngLat, radarText(rd, hit.id), hit.id);
        else closeValue();
        return;
      }
      const r = data.raster;
      const obs = data.wind && map.getLayer("wave-obs") ? map.queryRenderedFeatures(e.point, { layers: ["wave-obs"] })[0] : undefined;
      const obsText = obs && data.wind ? measuredText(data.wind, String(obs.properties?.id)) : null;
      if (obsText) {
        void showValue(map, e.lngLat, obsText, null, null, null, "260px", true);
        return;
      }
      if (controls?.point) {
        const load = controls.point;
        pointSrc ??= await load().catch(() => ({}));
        mergeWindHistory(pointSrc?.wind);
        const at = { lng: e.lngLat.lng, lat: e.lngLat.lat };
        // 304 px: the widest value line (Current, with its arrow and sparkline) across units and values, in the popup's fonts.
        const ring = pointSrc ? cellRing(pointSrc, at.lng, at.lat) : null;
        await showValue(map, e.lngLat, pointText(at.lng, at.lat), null, null, null, "304px", true, ring);
        probePoint = at;
        probeRing = ring;
        drawProbeCell(map);
        return;
      }
      if (!active) return;
      if (r) {
        if (rasterHidden()) return;
        const text = rasterText(r, e.lngLat.lng, e.lngLat.lat);
        if (text) void showValue(map, e.lngLat, text, null, { lng: e.lngLat.lng, lat: e.lngLat.lat });
        return;
      }
      const wt = data.wat;
      if (wt) {
        const hit = map.queryRenderedFeatures(e.point, { layers: ["wat-fill"] })[0];
        const cell = hit ? Number(hit.properties?.cell) : NaN;
        if (Number.isFinite(cell)) void showValue(map, e.lngLat, watText(wt, cell), cell);
        return;
      }
      const ovHit = overlay && map.getLayer("wat-fill") ? map.queryRenderedFeatures(e.point, { layers: ["wat-fill"] })[0] : undefined;
      const ovCell = ovHit ? Number(ovHit.properties?.cell) : NaN;
      const w = data.wind;
      if (w) {
        const cell = map.queryRenderedFeatures(e.point, { layers: ["wind-fill"] })[0];
        if (cell && typeof cell.id === "number") void showValue(map, e.lngLat, windText(w, cell.id), cell.id, null, Number.isFinite(ovCell) ? ovCell : null);
        return;
      }
      const hit = map.queryRenderedFeatures(e.point, { layers: ["cur-fill"] })[0];
      const c = data.currents;
      if (hit && c && typeof hit.id === "number") void showValue(map, e.lngLat, currentText(c, hit.id), hit.id, null, Number.isFinite(ovCell) ? ovCell : null);
    });
  }
  draw(map);
  if (data.history?.lazy) {
    const k = historyIndex(data.history); // the time bar already back: that day's file, once the newest is drawn
    if (k !== histIndex) await showHistoryFrame(k);
  }
}

let popup: maplibregl.Popup | null = null;
let probe: number | null = null; // the current element the popup reads, so it can follow the timeline
let probeAt: { lng: number; lat: number } | null = null; // the raster point it reads, for history frames

async function showValue(map: maplibregl.Map, at: maplibregl.LngLat, text: string, element: number | null = null, point: { lng: number; lat: number } | null = null, ovCell: number | null = null, maxWidth = "240px", closable = false, beside: [number, number][] | null = null): Promise<void> {
  const ml = (await import("maplibre-gl")).default;
  closeValue();
  probe = element;
  probeAt = point;
  probeOv = ovCell;
  // Beside a cell: anchored on the side with more room, just past the cell's edge, so the cell stays in view.
  let place: { anchor?: maplibregl.PositionAnchor; offset?: [number, number] } = {};
  if (beside) {
    const c = map.project(at);
    const xs = beside.map((q) => map.project(q).x);
    const right = map.getContainer().clientWidth - c.x > c.x;
    place = right ? { anchor: "left", offset: [Math.max(...xs) - c.x + 10, 0] } : { anchor: "right", offset: [Math.min(...xs) - c.x - 10, 0] };
  }
  const p = new ml.Popup({ closeButton: closable, className: "pin-pop", maxWidth, focusAfterOpen: false, ...place }).setLngLat(at).setHTML(withOverlay(text)).addTo(map);
  p.on("close", () => {
    if (popup === p) {
      popup = null;
      probe = null;
      probeAt = null;
      probePoint = null;
      clearProbeCell();
    }
  });
  popup = p;
}

function closeValue(): void {
  popup?.remove();
  popup = null;
  probe = null;
  probeAt = null;
  probeOv = null;
  probePoint = null;
  clearProbeCell();
}

function clearProbeCell(): void {
  if (!probeRing) return;
  probeRing = null;
  void mapReady().then(drawProbeCell);
}
