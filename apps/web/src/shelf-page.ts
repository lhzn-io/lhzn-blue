/**
 * "Ocean models compared" (/northeast-shelf/ocean-models/): two regional ocean models' currents side by side, each on its
 * own cells, from Cape Hatteras to Nova Scotia: NECOFS (FVCOM, an unstructured triangle mesh, UMass Dartmouth)
 * and DOPPIO (ROMS, a 7 km curvilinear grid, Rutgers for MARACOOS). Each panel is a small MapLibre map, as on the
 * wind models page: the cells as a translucent fill colored by speed, thin cell outlines, and the direction as
 * streamlines traced through each model's own cells (streamlets.ts, as on the Sound's currents layer), or, if chosen, a
 * light arrow per cell (MapLibre's symbol collision thins them, the coarse lattice first). One slider steps both
 * through the same frames; pan or zoom one map and the other follows.
 *
 * Period: the latest daily run (2-hourly, 24 hours back to 72 ahead), or a span of archived UTC days (hourly), each
 * day its own files. A period is a list of sources (the run, or one per day) and the frames point into them. The
 * address bar holds the period, the hour and the map's box (?from=&to=&t=&bbox=), so a link reopens the same view.
 *
 * Level of detail: DOPPIO's whole grid (about 19,500 cells) is one file, drawn at every zoom. NECOFS's 265,000 cells
 * are cut into tiles; at a wide view, where they are smaller than a pixel, the page draws NECOFS averaged into
 * DOPPIO's cells (labeled so), and once zoomed in it fetches only the tiles in view, by HTTP range from one pack.
 *
 * Data: the tile store (jobs: shelf.py, tiles.py), served from its own host. latest.json names the current files and
 * indexes the NECOFS tiles; days.json lists the archived days, each with its own index.json. Each blob is gzip of
 * "LHZT", a uint32 header length, a JSON header, float32 node lon, lat pairs, the element node indices (uint16 or
 * uint32), a uint8 arrow level per element, then per step one int8 per element east and one north, in step_cms cm/s.
 *
 * Measured currents: on archived days that have them (jobs: shelf_obs.py), the OOI Pioneer Array's moorings as gold
 * rings filled by measured speed with a gold arrow, the same on both maps, at the chosen depth; each caption gives its
 * model's vector RMS difference from them that day. A mooring clicked opens its time series under the maps: the
 * current along and across the shelf, measured and both models, hourly over the period shown.
 *
 * Satellite: on archived days that have it (jobs: shelf_sst.py), the field "vs satellite SST" colors each cell by
 * the model's surface temperature minus the night's satellite SST (ACSPO L3S-LEO, clear pixels averaged in the cell),
 * one value per cell for the whole day, from value files of one step (fields dsst and sat) beside the day's others;
 * each caption gives its model's mean and RMS difference over the night's clear pixels, each against its cell.
 * Cells with no clear pixel get a flat cloud tint. A strip of the nights near the day shows each one's clear
 * share of the shelf's water; a short note beside it says when the night is mostly cloud. A day with no night on file
 * is labeled on the maps in the data-problem color, so cloud never reads as a gap in the archive.
 */
import "./site.css";
import "./away-links";
import "./models-page.css";
import "./shelf-page.css";
import { setPlayButton, timeTrack } from "@lhzn-io/timecharts/time-axis";
import { cssVar, markAsOf, renderLines, type Line, type Rendered } from "@lhzn-io/timecharts/chart";
import { CURRENTS_RAMP, CURRENTS_RAMP_DARK } from "@lhzn-io/timecharts/currents-ramp";
import "maplibre-gl/dist/maplibre-gl.css";
import maplibregl from "maplibre-gl";
import type { Feature, FeatureCollection } from "geojson";
import { BASEMAP_STYLES } from "./basemap";
import { Streamlets, type FlowMesh } from "./streamlets";
import { openSection, type SectionContext } from "./shelf-section";

const TILES = import.meta.env.DEV ? "/tiles/shelf/v1/" : "https://tiles.lhzn.blue/shelf/v1/";
const $ = (id: string) => document.getElementById(id)!;
const MS_TO_KT = 1.943844;
const TZ = "America/New_York";
const STYLES = BASEMAP_STYLES;
type Theme = keyof typeof STYLES;
const ARROW = { light: "#1c2a48", dark: "#f4f1e8" };
const PLAY_MS = 900;
const OPEN_BOUNDS: [number, number, number, number] = [-71.654, 39.257, -68.864, 42.275]; // Cape Cod and Nantucket Shoals to the shelf break, close enough for NECOFS's own triangles
const NATIVE_MIN_ZOOM = 7; // below this, NECOFS's cells are a pixel or less: the averaged view
const MAX_NATIVE = window.matchMedia("(pointer: coarse)").matches ? 25_000 : 50_000; // NECOFS cells drawn at once
const CACHE_CELLS = 250_000; // NECOFS tile cells kept in memory, oldest dropped first
const FETCHES = 6;
const MAX_DAYS = 7; // archived days shown at once
const PIONEER = { from: "2022-08-11", to: "2022-08-17", depth: 50 }; // the period menu's measured-currents week
const DAY_MS = 86_400_000;
const theme = (): Theme => (document.documentElement.dataset.theme === "light" ? "light" : "dark");
const EMPTY: FeatureCollection = { type: "FeatureCollection", features: [] };

// ---------- Data ----------

type Id = "necofs" | "doppio";
/** Hours `from` to `to` (inclusive) of a model came from `url`: from a run (DOPPIO's best time series), or a file
 * written at `written` (NECOFS, on the server's clock); `product` and `title` name the source. */
interface Prov {
  from: string;
  to: string;
  url: string;
  product?: string;
  title?: string;
  run?: string;
  written?: string;
}
interface Model {
  source: string;
  url: string | null;
  run: string;
  t0: string;
  step: number;
  steps: number;
  wide: string;
  pack?: string;
  cells: number;
  wide_cells?: number;
  tiles?: Record<string, [number, number, number]>; // offset, length, elements
  depths?: Record<string, Partial<Model>>; // the same model at a fixed depth (m): its own files and counts
  ts?: { wide: string; pack?: string; tiles?: Record<string, [number, number, number]> }; // temperature and salinity
  // The night's satellite SST against the model (one step), and its mean and RMS difference over the clear pixels.
  sst?: { wide: string; pack?: string; tiles?: Record<string, [number, number, number]>; cells?: number; pixels?: number; bias?: number; rms?: number };
  prov?: Prov[]; // the source of each hour (jobs: shelf.py, doppio_prov and necofs_prov)
}
type Models = Partial<Record<Id, Model>>;
interface Latest {
  generated_at: string;
  base_zoom: number;
  models: Models;
}
interface DayIndex {
  day: string;
  complete: boolean;
  models: Models;
  obs?: ObsRef;
  sst?: SstNight;
}
/** An archived day's satellite night (jobs: shelf_sst.py): its files, the span of its pixels' times, pixel counts. */
interface SstNight {
  source: string;
  files: string[];
  night: [string, string] | null;
  clear: number;
  water: number;
}
/** An archived day's measured currents (jobs: shelf_obs.py): the file, its source, and the depths it holds. */
interface ObsRef {
  file: string;
  source: string;
  moorings: number;
  depths: number[];
}
type Score = { rms: number; n: number }; // m/s, vector RMS difference over n mooring hours
interface ObsDay {
  t0: string;
  step: number;
  source: string;
  moorings: {
    id: string;
    name: string;
    lon: number;
    lat: number;
    uv: Record<string, ([number, number] | null)[]>; // measured, by depth (m): hourly east and north, m/s
    models?: Partial<Record<Id, Record<string, ([number, number] | null)[]>>>; // each model's cell holding the mooring
  }[];
  scores: Record<string, { moorings: number; necofs?: Score; doppio?: Score }>; // by depth (m)
}
/** One blob's cells and forecast. */
interface Cells {
  m: number;
  verts: number;
  nodes: Float32Array; // lon, lat pairs
  elems: Uint16Array | Uint32Array;
  levels: Uint8Array;
  cx: Float32Array; // element centers
  cy: Float32Array;
  steps: number;
  k: number; // cm/s per unit
  q: Int8Array; // per step: m east, then m north
}
/** The files behind some of the frames: the latest run, or one archived day. */
interface Source {
  key: string;
  models: Models;
  wide: Record<string, Cells | null>; // "<model>@<depth>"
  loading: Record<number, Promise<void>>; // by depth
  vals: Record<string, Vals | null>; // temperature and salinity for the wide files, "<model>@<depth>"
  vloading: Record<string, Promise<void>>; // by depth and kind of file
  obsRef?: ObsRef; // measured currents, on archived days that have them
  sst?: SstNight; // the satellite night, on archived days that have it
  obs?: ObsDay | null;
  obsLoading?: Promise<void>;
}
/** A value blob: scalar fields for the elements of the currents blob with the same key, in its order. */
interface Vals {
  m: number;
  steps: number;
  f: Record<string, { q: Uint8Array; offset: number; scale: number }>; // q: per step, m values; 255 is none
  s: Record<string, { q: Uint16Array; offset: number; scale: number }>; // static: one per element (the model's depth); 65535 is none
}
type Frame = { t: number; s: number }; // epoch seconds, and the source that holds it

async function gunzip(buf: ArrayBuffer): Promise<Uint8Array> {
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function parse(raw: Uint8Array): Cells {
  if (String.fromCharCode(...raw.subarray(0, 4)) !== "LHZT") throw new Error("not a tile");
  const n = new DataView(raw.buffer, raw.byteOffset).getUint32(4, true);
  const h = JSON.parse(new TextDecoder().decode(raw.subarray(8, 8 + n))) as { nodes: number; elements: number; verts: number; steps: number; step_cms: number; index: string };
  let off = raw.byteOffset + 8 + n;
  const take = (bytes: number) => {
    const b = raw.buffer.slice(off, off + bytes); // a copy, aligned for the typed arrays
    off += bytes;
    return b;
  };
  const nodes = new Float32Array(take(h.nodes * 8));
  const big = h.index === "u32";
  const elems = big ? new Uint32Array(take(h.elements * h.verts * 4)) : new Uint16Array(take(h.elements * h.verts * 2));
  const levels = new Uint8Array(take(h.elements));
  const q = new Int8Array(take(h.steps * 2 * h.elements));
  const cx = new Float32Array(h.elements);
  const cy = new Float32Array(h.elements);
  for (let i = 0; i < h.elements; i++) {
    // The mean of its distinct nodes: the wide view stores NECOFS's large triangles as four nodes, the last repeated.
    let x = 0;
    let y = 0;
    let k = 0;
    for (let j = 0; j < h.verts; j++) {
      const nd = elems[i * h.verts + j];
      if (j > 0 && nd === elems[i * h.verts + j - 1]) continue;
      x += nodes[2 * nd];
      y += nodes[2 * nd + 1];
      k++;
    }
    cx[i] = x / k;
    cy[i] = y / k;
  }
  return { m: h.elements, verts: h.verts, nodes, elems, levels, cx, cy, steps: h.steps, k: h.step_cms, q };
}

function parseValues(raw: Uint8Array): Vals {
  if (String.fromCharCode(...raw.subarray(0, 4)) !== "LHZS") throw new Error("not a value blob");
  const n = new DataView(raw.buffer, raw.byteOffset).getUint32(4, true);
  type Meta = { name: string; offset: number; scale: number };
  const h = JSON.parse(new TextDecoder().decode(raw.subarray(8, 8 + n))) as { elements: number; steps: number; fields: Meta[]; static?: Meta[] };
  let off = raw.byteOffset + 8 + n;
  const size = h.elements * h.steps;
  const f: Vals["f"] = {};
  for (const x of h.fields) {
    f[x.name] = { q: new Uint8Array(raw.buffer.slice(off, off + size)), offset: x.offset, scale: x.scale };
    off += size;
  }
  const s: Vals["s"] = {};
  for (const x of h.static ?? []) {
    // uint16, little-endian as written; a copy, aligned for the typed array (every browser in use is little-endian)
    s[x.name] = { q: new Uint16Array(raw.buffer.slice(off, off + 2 * h.elements)), offset: x.offset, scale: x.scale };
    off += 2 * h.elements;
  }
  return { m: h.elements, steps: h.steps, f, s };
}

async function loadWholeValues(path: string): Promise<Vals> {
  const r = await fetch(TILES + path);
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return parseValues(await gunzip(await r.arrayBuffer()));
}

async function loadRange(pack: string, off: number, len: number): Promise<Uint8Array> {
  const r = await fetch(TILES + pack, { headers: { Range: `bytes=${off}-${off + len - 1}` } });
  if (!r.ok) throw new Error(`tile: HTTP ${r.status}`);
  let buf = await r.arrayBuffer();
  if (r.status === 200) buf = buf.slice(off, off + len); // a server that ignored the range sent the whole pack
  return gunzip(buf);
}

async function loadWhole(path: string): Promise<Cells> {
  const r = await fetch(TILES + path);
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return parse(await gunzip(await r.arrayBuffer()));
}

async function loadTile(pack: string, off: number, len: number): Promise<Cells> {
  return parse(await loadRange(pack, off, len));
}

async function getJson<T>(path: string, init?: RequestInit): Promise<T | null> {
  try {
    const r = await fetch(TILES + path, init);
    return r.ok ? ((await r.json()) as T) : null;
  } catch {
    return null;
  }
}

const DEPTHS = [0, 10, 25, 50, 100, 200, 500]; // m below the surface; 0 is the top layer
let depth = 0;
type Field = "currents" | "temp" | "salt" | "sst";
const FIELDS: Field[] = ["currents", "temp", "salt", "sst"];
let field: Field = "currents";
const FIELD_NAME: Record<Field, string> = { currents: "current", temp: "temperature", salt: "salinity", sst: "satellite comparison" };
const wideKey = (id: Id) => `${id}@${depth}`;

/** A source's model at the chosen depth: the surface entry, or its depth entry over it (none if not made). */
function modelAt(src: Source | null, id: Id): Model | undefined {
  const m = src?.models[id];
  if (!m || depth === 0) return m;
  const e = m.depths?.[String(depth)];
  return e ? ({ ...m, ...e, ts: e.ts } as Model) : undefined; // never the surface's values at a depth
}

/** The value files the field draws from: the satellite comparison (at the surface only), else temperature and
 * salinity. They are cached by depth and by kind. */
const valsOf = (m: Model | undefined) => (field === "sst" ? (depth ? undefined : m?.sst) : m?.ts);
const valKind = () => (field === "sst" ? "sst" : "ts");
const valKey = (id: Id) => `${wideKey(id)}:${valKind()}`;

/** A source's values for its wide files at the chosen depth (temperature, salinity, each model's depth; or the
 * satellite comparison), fetched once. */
function ensureVals(src: Source): Promise<void> {
  const slot = `${depth}:${valKind()}`;
  src.vloading[slot] ??= Promise.all(
    (["necofs", "doppio"] as Id[]).map(async (id) => {
      const w = valsOf(modelAt(src, id))?.wide;
      const key = valKey(id);
      try {
        src.vals[key] = w ? await loadWholeValues(w) : null;
      } catch {
        src.vals[key] = null;
      }
    }),
  ).then(() => undefined);
  return src.vloading[slot];
}

/** A source's two whole files at the chosen depth (DOPPIO's grid, NECOFS's averaged view), fetched once. */
function ensureWide(src: Source): Promise<void> {
  const d = depth;
  src.loading[d] ??= Promise.all(
    (["necofs", "doppio"] as Id[]).map(async (id) => {
      const m = modelAt(src, id);
      const key = `${id}@${d}`;
      try {
        src.wide[key] = m ? await loadWhole(m.wide) : null;
      } catch {
        src.wide[key] = null;
      }
    }),
  ).then(() => undefined);
  return src.loading[d];
}

/** A day's measured currents, fetched once (a few kilobytes). */
function ensureObs(src: Source): Promise<void> {
  if (!src.obsRef) return Promise.resolve();
  src.obsLoading ??= getJson<ObsDay>(src.obsRef.file).then((d) => {
    src.obs = d;
  });
  return src.obsLoading;
}

// ---------- Tiles in view ----------

function tileBounds(key: string): [number, number, number, number] {
  const [z, x, y] = key.split("/").map(Number);
  const n = 2 ** z;
  const lat = (t: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * t) / n))) * 180) / Math.PI;
  return [(x / n) * 360 - 180, lat(y + 1), ((x + 1) / n) * 360 - 180, lat(y)];
}

const tileBox = new Map<string, [number, number, number, number]>();
/** The tiles touching the view, and about how many of their elements are in it (each tile's count times the share of
 * its box in view): a tile mostly outside the view counts for little. */
function inView(map: maplibregl.Map, index: Record<string, [number, number, number]>): { keys: string[]; count: number } {
  const b = map.getBounds();
  const [w, s, e, n] = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
  const keys: string[] = [];
  let count = 0;
  for (const key of Object.keys(index)) {
    let t = tileBox.get(key);
    if (!t) tileBox.set(key, (t = tileBounds(key)));
    const dx = Math.min(t[2], e) - Math.max(t[0], w);
    const dy = Math.min(t[3], n) - Math.max(t[1], s);
    if (dx <= 0 || dy <= 0) continue;
    keys.push(key);
    count += (index[key][2] * dx * dy) / ((t[2] - t[0]) * (t[3] - t[1]));
  }
  return { keys, count };
}

// ---------- Color ----------

function hexRgb(h: string): number[] {
  const s = h.replace("#", "");
  return [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16));
}
function mix(a: string, b: string, t: number): string {
  const [x, y] = [hexRgb(a), hexRgb(b)];
  const k = Math.max(0, Math.min(1, t));
  return "#" + x.map((v, i) => Math.round(v + (y[i] - v) * k).toString(16).padStart(2, "0")).join("");
}
/** The site's currents speed ramp (m/s, log speed), the dark-basemap twin on the dark theme. */
function speedColor(ms: number): string {
  const ramp = theme() === "light" ? CURRENTS_RAMP : CURRENTS_RAMP_DARK;
  if (!(ms > ramp[0][0])) return ramp[0][1];
  for (let i = 1; i < ramp.length; i++) {
    const [a, ca] = ramp[i - 1];
    const [b, cb] = ramp[i];
    if (ms <= b) return mix(ca, cb, Math.log(ms / a) / Math.log(b / a));
  }
  return ramp[ramp.length - 1][1];
}

/** Temperature and salinity on fixed scales: colors after cmocean's thermal and haline (Thyng et al. 2016). */
const SCALAR_RAMPS = {
  temp: { lo: 0, hi: 30, stops: ["#042333", "#2c3395", "#744992", "#b15f82", "#eb7655", "#fbb43d", "#e8fa5b"] },
  salt: { lo: 29, hi: 37, stops: ["#2a186c", "#14439c", "#206e8b", "#3c9387", "#5ab978", "#aad85c", "#fdef9a"] },
};
function scalarColor(f: "temp" | "salt", x: number): string {
  const r = SCALAR_RAMPS[f];
  const t = Math.max(0, Math.min(1, (x - r.lo) / (r.hi - r.lo))) * (r.stops.length - 1);
  const k = Math.min(r.stops.length - 2, Math.floor(t));
  return mix(r.stops[k], r.stops[k + 1], t - k);
}

/** Model minus satellite, -DIFF_MAX to +DIFF_MAX deg C, one stop per degree: teal (model cooler) through a pale butter
 * zero to plum (warmer). The zero stands apart from the land and the cloud tint; the teal side runs a little lighter
 * than the plum side, so the sign holds for red-green colorblind readers. No red: brick is kept for NWS advisories.
 * On the dark theme the zero is navy and the ends light, so a larger difference stands further from the map. Stepped
 * by default (seven flat classes, the zero from -0.5 to +0.5 deg C); "Steps" off blends between the stops. */
const DIFF_MAX = 3;
const DIFF_RAMPS: Record<Theme, string[]> = {
  light: ["#2a8582", "#67b3ae", "#aedfda", "#fbf4c5", "#c9b6e0", "#9a83b8", "#644d82"],
  dark: ["#6bd6cd", "#1d968e", "#144945", "#1f2433", "#352947", "#7d63a2", "#ba9fe3"],
};
let diffSteps = new URLSearchParams(location.search).get("smooth") !== "1";
function diffColor(x: number): string {
  const stops = DIFF_RAMPS[theme()];
  const v = Math.max(-DIFF_MAX, Math.min(DIFF_MAX, x));
  if (diffSteps) return stops[Math.sign(v) * Math.round(Math.abs(v)) + DIFF_MAX];
  const t = ((v / DIFF_MAX + 1) / 2) * (stops.length - 1);
  const k = Math.min(stops.length - 2, Math.floor(t));
  return mix(stops[k], stops[k + 1], t - k);
}
/** "+0.4", "−1.2" (a true minus sign), "0.0" (no sign on what rounds to zero). */
function signed(x: number, digits = 1): string {
  const r = Math.abs(x).toFixed(digits);
  return `${Number(r) === 0 ? "" : x > 0 ? "+" : "&minus;"}${r}`;
}

// ---------- Formatting ----------

const fmtEastern = new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric" });
const fmtEasternYear = new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric" });
const fmtDay = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });
const fmtUtcDay = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", year: "numeric" });
const fmtEasternHour = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric" });
const fmtDayShort = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
const fmtUtc = (d: Date) => `${String(d.getUTCHours()).padStart(2, "0")} UTC`;
const eastern = (d: Date) => (d.getUTCFullYear() === new Date().getUTCFullYear() ? fmtEastern : fmtEasternYear).format(d);
const nf = new Intl.NumberFormat("en-US");
const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`);
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** "Aug 11 to 13, 2022", "Nov 30 to Dec 2, 2026", "Aug 11, 2022". */
function dayRange(a: string, b: string): string {
  const [x, y] = [new Date(dayMs(a)), new Date(dayMs(b))];
  if (a === b) return fmtDay.format(x);
  if (x.getUTCFullYear() !== y.getUTCFullYear()) return `${fmtDay.format(x)} to ${fmtDay.format(y)}`;
  const end = x.getUTCMonth() === y.getUTCMonth() ? String(y.getUTCDate()) : fmtDayShort.format(y);
  return `${fmtDayShort.format(x)} to ${end}, ${y.getUTCFullYear()}`;
}

// ---------- State ----------

interface Panel {
  id: Id;
  label: string;
  unit: string; // what its cells are called in the caption
  iso: FeatureCollection | null; // the model's own depth contours
  box: HTMLElement;
  cap: HTMLElement;
  map: maplibregl.Map | null;
  popup: maplibregl.Popup | null; // the cell's values at the reader's point
  flow: Streamlets | null; // the streamlines, while shown
  flowOf: Cells[]; // the blobs they are traced through
  flowMesh: FlowGrid | null;
}
type Period = { kind: "forecast" } | { kind: "days"; from: string; to: string };
/** What each map draws, the same on both: the currents (cells by speed; direction by streamlines or arrows), the cell
 * outlines, the depth lines. */
type Layer = "color" | "lines" | "arrows" | "grid" | "depth" | "names" | "mpa" | "obs";
const LAYERS: Layer[] = ["color", "lines", "arrows", "grid", "depth", "names", "mpa", "obs"];
// Undersea names, protected areas and arrows are off until asked for; the moorings are on, on the days that have them.
// A link from before the streamlines lists its layers, arrows among them and lines not, so it opens as it did.
const DEFAULT_LAYERS: Layer[] = ["color", "lines", "grid", "depth", "obs"];
const LAYER_IDS: Record<Layer, string[]> = {
  color: ["cells", "cloud"],
  lines: [], // a canvas over the map (streamlets.ts), not a map layer
  arrows: ["arrows"],
  grid: ["cell-lines"],
  depth: ["isobaths", "isobaths-50", "isobath-labels"],
  names: ["names"],
  mpa: ["mpa-hit", "mpa-line", "mpa-label"],
  obs: ["obs-ring", "obs-arrow"],
};
/** The overlays' static files (scripts/fetch-marine-names.py), fetched the first time each is shown. */
type Overlay = "names" | "mpa";
const OVERLAY_URL: Record<Overlay, string> = { names: "/northeast-shelf/names.geojson", mpa: "/northeast-shelf/mpa.geojson" };
const overlay: Record<Overlay, FeatureCollection | null> = { names: null, mpa: null };
const overlayLoading = new Set<Overlay>();

const panels: Panel[] = [];
let period: Period = { kind: "forecast" };
let sources: Source[] = [];
let frames: Frame[] = [];
let frame = 0;
let latest: Latest | null = null;
let archived: Record<string, boolean> = {}; // day -> complete
let syncing = false;
let viewReady = false; // the opening view is set: moves from here on are the reader's
let shownBox: string | null = null; // the map's box for the address bar: the link's own until the reader moves
// The arrow level of a wide-view piece that draws none: the part of a DOPPIO cell left outside NECOFS's large triangles.
const NO_ARROW = 255;
// NECOFS's level of detail: "wide" (averaged into DOPPIO's cells) or "native" (its own cells, the tiles in view).
let lod: "wide" | "native" = "wide";
let tooMany = false; // zoomed in, but more NECOFS cells in view than the page draws at once
let inViewKeys: string[] = [];
let doppioInView = -1;
let shown = new Set<Layer>(DEFAULT_LAYERS);
const tileCache = new Map<string, Cells>(); // "<source>|<depth>|<tile>"
const valCache = new Map<string, Vals>(); // the same keys and the kind of file, for the scalar fields
const pending = new Map<string, Promise<void>>();

const cur = (): Source | null => (frames.length && frame >= 0 ? sources[frames[frame].s] : null);
const tileKey = (src: Source, key: string) => `${src.key}|${depth}|${key}`;
const valTileKey = (src: Source, key: string) => `${tileKey(src, key)}:${valKind()}`;

/** The blobs a panel draws now, each with its temperature and salinity when they are loaded. */
function drawn(p: Panel): { c: Cells; v: Vals | null }[] {
  const src = cur();
  if (!src) return [];
  const wide = src.wide[wideKey(p.id)];
  const whole = wide ? [{ c: wide, v: src.vals[valKey(p.id)] ?? null }] : [];
  if (p.id === "doppio" || lod === "wide") return whole;
  const loaded = inViewKeys
    .map((k) => ({ c: tileCache.get(tileKey(src, k)), v: valCache.get(valTileKey(src, k)) ?? null }))
    .filter((x): x is { c: Cells; v: Vals | null } => !!x.c);
  return loaded.length ? loaded : whole;
}
const nativeNow = (p: Panel) => {
  const src = cur();
  return !!src && p.id === "necofs" && lod === "native" && inViewKeys.some((k) => tileCache.has(tileKey(src, k)));
};

/** The panel's step at the current frame, or -1 where its model has none. */
function stepOf(p: Panel): number {
  const m = modelAt(cur(), p.id);
  if (!m) return -1;
  const j = Math.round((frames[frame].t - Date.parse(m.t0) / 1000) / m.step);
  return j >= 0 && j < m.steps ? j : -1;
}

/** The panel's cells and arrows at the current frame (empty where its model does not reach). */
function features(p: Panel): { cells: FeatureCollection; arrows: FeatureCollection; cloud: FeatureCollection } {
  const j = stepOf(p);
  if (j < 0) return { cells: EMPTY, arrows: EMPTY, cloud: EMPTY };
  const cells: Feature[] = [];
  const arrows: Feature[] = [];
  const cloud: Feature[] = []; // satellite comparison: the cells with no clear pixel that night
  for (const [b, { c, v: vals }] of drawn(p).entries()) {
    if (j >= c.steps) continue;
    const jv = field === "sst" ? 0 : j; // the satellite comparison is one night, the same at every hour of its day
    const vf = field !== "currents" && vals && vals.m === c.m && jv < vals.steps ? vals.f[field === "sst" ? "dsst" : field] : undefined;
    if (field !== "currents" && !vf) continue; // no values for this blob (yet): nothing drawn rather than currents
    const sat = field === "sst" ? vals?.f.sat : undefined;
    const base = j * 2 * c.m;
    for (let i = 0; i < c.m; i++) {
      let x: number | null = null;
      let y: number | null = null; // the satellite's own value, for the readout
      if (vf) {
        const q = vf.q[jv * c.m + i];
        if (q === 255) {
          if (field === "sst") cloud.push({ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [ringOf(c, i)] } });
          continue;
        }
        x = vf.offset + q * vf.scale;
        const qs = sat ? sat.q[i] : 255;
        if (sat && qs !== 255) y = sat.offset + qs * sat.scale;
      }
      const u = c.q[base + i] * c.k;
      const v = c.q[base + c.m + i] * c.k;
      const ms = Math.hypot(u, v) / 100;
      const ring = ringOf(c, i);
      const dir = ((Math.atan2(u, v) * 180) / Math.PI + 360) % 360;
      const color = x === null ? speedColor(ms) : field === "sst" ? diffColor(x) : scalarColor(field as "temp" | "salt", x);
      // b and i find the cell's blob and element again for the readout (its centroid and the model's depth).
      cells.push({ type: "Feature", properties: { c: color, s: ms, d: dir, x, y, b, i }, geometry: { type: "Polygon", coordinates: [ring] } });
      if (ms >= 0.03 && c.levels[i] !== NO_ARROW)
        arrows.push({
          type: "Feature",
          properties: { dir, lvl: c.levels[i] },
          geometry: { type: "Point", coordinates: [c.cx[i], c.cy[i]] },
        });
    }
  }
  return {
    cells: { type: "FeatureCollection", features: cells },
    arrows: { type: "FeatureCollection", features: arrows },
    cloud: { type: "FeatureCollection", features: cloud },
  };
}

/** A cell's outline, closed. */
function ringOf(c: Cells, i: number): [number, number][] {
  const ring: [number, number][] = [];
  for (let t = 0; t < c.verts; t++) {
    const nd = c.elems[i * c.verts + t];
    ring.push([c.nodes[2 * nd], c.nodes[2 * nd + 1]]);
  }
  ring.push(ring[0]);
  return ring;
}

// ---------- Streamlines ----------

/** The streamlines' mesh: the blobs' cells as triangles (a quad as two), nodes shared across tile seams, and for each
 * triangle the blob and element whose vector it takes. */
interface FlowGrid {
  mesh: FlowMesh;
  blob: Int32Array;
  elem: Int32Array;
}

/** The blobs a panel's streamlines are traced through: only its model's own cells. NECOFS's averaged view holds its
 * means in DOPPIO's cells, a regridded field, so it gets none (arrows stand in, see arrowsInstead); its lines come
 * with its own triangles, from zoom 7. */
function flowBlobs(p: Panel): Cells[] {
  if (!shown.has("lines") || (p.id === "necofs" && !nativeNow(p))) return [];
  return drawn(p).map((x) => x.c);
}

function flowGrid(blobs: Cells[]): FlowGrid {
  const nodes: [number, number][] = [];
  const at = new Map<string, number>();
  const triangles: [number, number, number][] = [];
  const blob: number[] = [];
  const elem: number[] = [];
  blobs.forEach((c, b) => {
    const id = new Int32Array(c.nodes.length / 2);
    for (let n = 0; n < id.length; n++) {
      // Tiles cut from one mesh repeat their seam nodes with the same float32 values: one node, so lines run on.
      const key = `${c.nodes[2 * n]},${c.nodes[2 * n + 1]}`;
      let k = at.get(key);
      if (k === undefined) {
        k = nodes.length;
        nodes.push([c.nodes[2 * n], c.nodes[2 * n + 1]]);
        at.set(key, k);
      }
      id[n] = k;
    }
    const tri = (a: number, b2: number, d: number, i: number) => {
      if (a === b2 || b2 === d || a === d) return; // degenerate
      triangles.push([a, b2, d]);
      blob.push(b);
      elem.push(i);
    };
    for (let i = 0; i < c.m; i++) {
      const v = (t: number) => id[c.elems[i * c.verts + t]];
      tri(v(0), v(1), v(2), i);
      if (c.verts === 4) tri(v(0), v(2), v(3), i); // a quad's second half; nothing for a triangle stored as four nodes
    }
  });
  return { mesh: { nodes, triangles }, blob: Int32Array.from(blob), elem: Int32Array.from(elem) };
}

/** Streamlines chosen, but the panel has no lines of its own to draw: NECOFS's averaged view shows its arrows. */
const arrowsInstead = (p: Panel) => p.id === "necofs" && shown.has("lines") && !nativeNow(p);

/** Ink and rim for the lines, as on the Sound's currents layer. */
function styleFlow(p: Panel): void {
  const light = theme() === "light";
  p.flow?.setStyle(light ? "#1c2a48" : "#f4f1e8", light ? "#fbf8f1" : "#10182a");
}

/** The streamlines' marks move by default ("anim=0" in the link stops them), unless the reader asks for reduced motion;
 * as fields.ts on the Sound's and the Piscataqua Region's maps. */
let animate = ((): boolean => {
  const a = new URLSearchParams(location.search).get("anim");
  if (a === "0" || a === "1") return a === "1";
  try {
    return !matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return true;
  }
})();

/** The panel's streamlines at the current frame: a new mesh when the blobs drawn change, else only the vectors. */
function drawFlow(p: Panel): void {
  if (p.map?.getLayer("arrows"))
    p.map.setLayoutProperty("arrows", "visibility", shown.has("arrows") || arrowsInstead(p) ? "visible" : "none");
  const blobs = p.map ? flowBlobs(p) : [];
  if (!blobs.length) {
    p.flow?.destroy();
    p.flow = null;
    p.flowOf = [];
    p.flowMesh = null;
    return;
  }
  if (!p.flow || !p.flowMesh || blobs.length !== p.flowOf.length || blobs.some((c, k) => c !== p.flowOf[k])) {
    p.flow?.destroy();
    p.flowMesh = flowGrid(blobs);
    p.flowOf = blobs;
    p.flow = new Streamlets(p.map!, p.flowMesh.mesh); // cm/s, as the blobs hold them
    styleFlow(p);
    p.flow.setAnimate(animate);
  }
  const j = stepOf(p);
  if (j < 0) return p.flow.setField(null, null);
  const g = p.flowMesh;
  const n = g.blob.length;
  const u = new Float32Array(n);
  const v = new Float32Array(n);
  for (let t = 0; t < n; t++) {
    const c = blobs[g.blob[t]];
    const i = g.elem[t];
    if (j >= c.steps) {
      u[t] = v[t] = NaN; // a gap: lines stop at its edge
      continue;
    }
    u[t] = c.q[j * 2 * c.m + i] * c.k;
    v[t] = c.q[j * 2 * c.m + c.m + i] * c.k;
  }
  p.flow.setField(u, v);
}

/** The moorings at the current hour and chosen depth, each with its hour mean (none at the surface or in a gap). */
function obsAt(src: Source | null): { m: ObsDay["moorings"][number]; uv: [number, number] | null }[] {
  const o = src?.obs;
  if (!o || !frames.length || frame < 0) return [];
  const j = Math.round((frames[frame].t - Date.parse(o.t0) / 1000) / o.step);
  return o.moorings.map((m) => ({ m, uv: depth && j >= 0 ? (m.uv[String(depth)]?.[j] ?? null) : null }));
}

/** The moorings as points: filled by measured speed on the currents scale, empty (a ring only) where none. */
function obsFeatures(): FeatureCollection {
  if (field !== "currents") return EMPTY;
  const features: Feature[] = obsAt(cur()).map(({ m, uv }, i) => {
    const ms = uv ? Math.hypot(uv[0], uv[1]) : 0;
    const dir = uv ? ((Math.atan2(uv[0], uv[1]) * 180) / Math.PI + 360) % 360 : 0;
    return { type: "Feature", properties: { i, has: !!uv, c: uv ? speedColor(ms) : "rgba(0,0,0,0)", dir }, geometry: { type: "Point", coordinates: [m.lon, m.lat] } };
  });
  return { type: "FeatureCollection", features };
}

// ---------- Mooring time series ----------

/** The along-shelf direction at the Pioneer moorings: the isobaths there run about 080 to 260 degrees, and the
 * shelf-break current flows west-southwest. Across the shelf is 90 degrees to its right: onshore, toward 350. */
const ALONG_DEG = 260;
let seriesId: string | null = null; // the mooring whose time series is open
let seriesPlots: Rendered[] = [];
let seriesData: { xs: number[]; got: Record<"obs" | Id, ([number, number] | null)[]> } | null = null;
const HOVER = window.matchMedia("(hover: hover)").matches;
const HIT_PX = window.matchMedia("(pointer: coarse)").matches ? 22 : 9; // how far from a mooring a click or tap still counts

/** The mooring nearest a point on the map, within HIT_PX. */
function mooringAt(map: maplibregl.Map, at: maplibregl.LngLat): { m: ObsDay["moorings"][number]; uv: [number, number] | null } | undefined {
  if (!shown.has("obs") || field !== "currents" || !map.getLayer("obs-ring")) return undefined;
  const pt = map.project(at);
  const near = map.queryRenderedFeatures([[pt.x - HIT_PX, pt.y - HIT_PX], [pt.x + HIT_PX, pt.y + HIT_PX]], { layers: ["obs-ring"] });
  const f = near.sort((a, b) => {
    const d = (g: typeof a) => {
      const [x, y] = (g.geometry as GeoJSON.Point).coordinates;
      const q = map.project([x, y]);
      return (q.x - pt.x) ** 2 + (q.y - pt.y) ** 2;
    };
    return d(a) - d(b);
  })[0];
  return f ? obsAt(cur())[Number(f.properties.i)] : undefined;
}

/** The mooring under a click, if any: opens its time series. */
function pickMooring(map: maplibregl.Map, at: maplibregl.LngLat): boolean {
  const hit = mooringAt(map, at);
  if (!hit) return false;
  seriesId = hit.m.id;
  void drawSeries().then(() => $("sh-ts").scrollIntoView({ behavior: "smooth", block: "nearest" }));
  return true;
}

/** The seabed section (shelf-section.ts): its files, the maps' depth, and DOPPIO's surface cells with their depths. */
const sectionCtx: SectionContext = {
  tiles: TILES,
  get depth() {
    return depth;
  },
  doppio: async () => {
    const m = cur()?.models.doppio ?? latest?.models.doppio; // the surface entry: every water cell and its depth
    if (!m?.wide) return null;
    const [c, v] = await Promise.all([loadWhole(m.wide), m.ts?.wide ? loadWholeValues(m.ts.wide).catch(() => null) : Promise.resolve(null)]);
    return { c, v };
  },
};
const section = (at: maplibregl.LngLat) => void openSection(sectionCtx, at.lng, at.lat);

/** A current's component toward `deg` (degrees clockwise from north), or NaN where there is none. */
const toward = (uv: [number, number] | null | undefined, deg: number) =>
  uv ? uv[0] * Math.sin((deg * Math.PI) / 180) + uv[1] * Math.cos((deg * Math.PI) / 180) : NaN;

/** The open mooring's hours over the period at the chosen depth: measured and each model, along and across the shelf. */
async function drawSeries(): Promise<void> {
  const box = $("sh-ts");
  if (!seriesId || period.kind !== "days" || !depth || field !== "currents" || !shown.has("obs")) {
    box.hidden = true;
    return;
  }
  await Promise.all(sources.map(ensureObs));
  const k = String(depth);
  const xs: number[] = [];
  const got: Record<"obs" | Id, ([number, number] | null)[]> = { obs: [], necofs: [], doppio: [] };
  let name = "";
  for (const f of frames) {
    const o = sources[f.s].obs;
    const m = o?.moorings.find((x) => x.id === seriesId);
    const j = o ? Math.round((f.t - Date.parse(o.t0) / 1000) / o.step) : -1;
    xs.push(f.t);
    if (m) name = m.name;
    got.obs.push(m?.uv[k]?.[j] ?? null);
    got.necofs.push(m?.models?.necofs?.[k]?.[j] ?? null);
    got.doppio.push(m?.models?.doppio?.[k]?.[j] ?? null);
  }
  if (!name) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  $("sh-ts-title").textContent = `${name}, ${depth} m`;
  const ink = cssVar("--ink");
  const fmt = (v: number) => `${v.toFixed(2)} m/s`; // the tooltip's unit; the axis leaves it to the plot's title
  const lines = (deg: number): Line[] => [
    { ys: got.necofs.map((v) => toward(v, deg)), color: ink, width: 1.3, label: "NECOFS", fmt },
    { ys: got.doppio.map((v) => toward(v, deg)), color: ink, width: 1.3, dash: "5 3", label: "DOPPIO", fmt },
    { ys: got.obs.map((v) => toward(v, deg)), color: cssVar("--now"), width: 2.6, label: "Measured", fmt }, // on top
  ];
  const none = !got.obs.some(Boolean) && !got.necofs.some(Boolean) && !got.doppio.some(Boolean);
  const opts = { xs: none ? [] : xs, unit: "", zero: true, hoverDigits: 2, timeZone: "UTC", asOfColor: cssVar("--chart-cursor"), empty: `Nothing at ${depth} m here in this period` };
  seriesPlots = [
    renderLines($("sh-ts-along"), { ...opts, lines: none ? [] : lines(ALONG_DEG) }),
    renderLines($("sh-ts-across"), { ...opts, lines: none ? [] : lines(ALONG_DEG + 90) }),
  ];
  $("sh-ts-note").textContent = got.obs.some(Boolean) ? "" : `No measurement at ${depth} m at this mooring in this period; the models alone.`;
  seriesData = { xs, got };
  markAsOf(frames[frame]?.t ?? null);
  seriesRead();
}

/** Under the chart: the three values at the page's hour, along and across the shelf. */
function seriesRead(): void {
  const el = $("sh-ts-read");
  const d = seriesData;
  const i = d && frames.length ? d.xs.indexOf(frames[frame].t) : -1;
  if (!d || i < 0 || $("sh-ts").hidden) {
    el.textContent = "";
    return;
  }
  const v = (uv: [number, number] | null, deg: number) => (uv ? `${toward(uv, deg) >= 0 ? "+" : ""}${toward(uv, deg).toFixed(2)}` : "none");
  const part = (label: string, deg: number) =>
    `${label}: <span class="sh-val-obs">measured ${v(d.got.obs[i], deg)}</span>, NECOFS ${v(d.got.necofs[i], deg)}, DOPPIO ${v(d.got.doppio[i], deg)}`;
  el.innerHTML = `<b>${stamp(d.xs[i] * 1000)}</b>, m/s<br>${part("Along", ALONG_DEG)}<br>${part("Across", ALONG_DEG + 90)}`;
}

/** The chart's controls: close, and a click on a plot moves both maps to that hour. */
function wireSeries(): void {
  $("sh-ts-close").addEventListener("click", () => {
    seriesId = null;
    $("sh-ts").hidden = true;
  });
  (["sh-ts-along", "sh-ts-across"] as const).forEach((id, n) =>
    $(id).addEventListener("click", (e) => {
      const r = seriesPlots[n];
      if (!r || !frames.length) return;
      const t = r.timeAt(e.clientX);
      const k = frames.reduce((best, f, i) => (Math.abs(f.t - t) < Math.abs(frames[best].t - t) ? i : best), 0);
      setPlaying(false);
      userTime = true;
      void setFrame(k).then(writeUrl);
    }),
  );
}

// ---------- Address bar ----------

const pad2 = (n: number) => String(n).padStart(2, "0");
/** "2022-08-12T14Z": an hour, UTC. */
const hourParam = (t: number) => {
  const d = new Date(t * 1000);
  return `${d.toISOString().slice(0, 10)}T${pad2(d.getUTCHours())}Z`;
};
function readHour(s: string | null): number | null {
  const m = s?.match(/^(\d{4}-\d{2}-\d{2})T(\d{1,2})(?::00)?Z?$/);
  if (!m) return null;
  const t = Date.parse(`${m[1]}T${pad2(Number(m[2]))}:00:00Z`);
  return Number.isFinite(t) ? t / 1000 : null;
}
const isDay = (s: string | null): s is string => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(dayMs(s));

interface Wanted {
  period: Period | null;
  t: number | null;
  bbox: [number, number, number, number] | null;
  layers: Set<Layer> | null;
  depth: number;
  field: Field;
}
function readUrl(): Wanted {
  const q = new URLSearchParams(location.search);
  const from = q.get("from");
  const to = q.get("to") ?? from;
  const t = readHour(q.get("t"));
  const b = q.get("bbox")?.split(",").map(Number);
  const bbox = b?.length === 4 && b.every(Number.isFinite) && b[0] < b[2] && b[1] < b[3] ? (b as [number, number, number, number]) : null;
  const days = isDay(from) && isDay(to) && dayMs(to) >= dayMs(from);
  const ls = q.get("layers");
  const layers = ls === null ? null : new Set(ls.split(",").filter((x): x is Layer => (LAYERS as string[]).includes(x)));
  const dq = Number(q.get("depth"));
  const fq = q.get("field") as Field | null;
  return { period: days ? { kind: "days", from, to } : null, t, bbox, layers, depth: DEPTHS.includes(dq) ? dq : 0, field: fq && FIELDS.includes(fq) ? fq : "currents" };
}

let userTime = false; // the reader chose the hour: it goes to the address bar
function writeUrl(): void {
  const q = new URLSearchParams();
  if (period.kind === "days") {
    q.set("from", period.from);
    if (period.to !== period.from) q.set("to", period.to);
  }
  if (userTime && frames.length) q.set("t", hourParam(frames[frame].t));
  if (shownBox) q.set("bbox", shownBox);
  const asDefault = shown.size === DEFAULT_LAYERS.length && DEFAULT_LAYERS.every((l) => shown.has(l));
  if (!asDefault) q.set("layers", LAYERS.filter((l) => shown.has(l)).join(","));
  if (depth) q.set("depth", String(depth));
  if (field !== "currents") q.set("field", field);
  if (!animate) q.set("anim", "0");
  if (!diffSteps) q.set("smooth", "1");
  const s = q.toString().replace(/%2C/g, ",");
  const url = `${location.pathname}${s ? `?${s}` : ""}${location.hash}`;
  if (url !== location.pathname + location.search + location.hash) history.replaceState(null, "", url);
}

// ---------- Maps ----------

/** An arrow pointing north, as an alpha mask for an SDF icon (colored by the layer). */
function arrowImage(): ImageData {
  const n = 32;
  const cv = document.createElement("canvas");
  cv.width = cv.height = n;
  const g = cv.getContext("2d")!;
  g.strokeStyle = "#000";
  g.fillStyle = "#000";
  g.lineWidth = 2.5;
  g.lineCap = "round";
  g.beginPath();
  g.moveTo(16, 28);
  g.lineTo(16, 9);
  g.stroke();
  g.beginPath();
  g.moveTo(16, 3);
  g.lineTo(22, 12);
  g.lineTo(10, 12);
  g.closePath();
  g.fill();
  return g.getImageData(0, 0, n, n);
}

function addLayers(p: Panel): void {
  const map = p.map!;
  const data = features(p);
  if (!map.hasImage("sh-arrow")) map.addImage("sh-arrow", arrowImage(), { sdf: true });
  // No simplification: at a wide zoom it drops NECOFS's smallest triangles (canyon heads) and leaves holes.
  map.addSource("cells", { type: "geojson", data: data.cells, tolerance: 0 });
  map.addSource("cloud", { type: "geojson", data: data.cloud, tolerance: 0 });
  map.addSource("arrows", { type: "geojson", data: data.arrows });
  map.addSource("isobaths", { type: "geojson", data: p.iso ?? EMPTY });
  map.addSource("names", { type: "geojson", data: overlay.names ?? EMPTY });
  map.addSource("mpa", { type: "geojson", data: overlay.mpa ?? EMPTY, tolerance: 0.5 });
  map.addSource("obs", { type: "geojson", data: obsFeatures() });
  // Over the basemap's land, water and roads but under its labels.
  const layers = map.getStyle().layers;
  let last = -1;
  layers.forEach((l, i) => {
    if (l.type !== "symbol") last = i;
  });
  const before = layers.slice(last + 1).find((l) => l.type === "symbol")?.id;
  const ink = theme() === "light" ? "#1c2a48" : "#ffffff";
  map.addLayer({ id: "cells", type: "fill", source: "cells", paint: { "fill-color": ["get", "c"], "fill-opacity": 0.8, "fill-antialias": false } }, before);
  // Cloud: a flat tint, away from the difference ramp gray midpoint (so it never reads as "no difference") and from
  // the land: in light a cool gray a step darker than the water, in dark a light veil.
  const cloud = theme() === "light" ? { c: "#5b6b78", o: 0.22 } : { c: "#ffffff", o: 0.28 };
  map.addLayer({ id: "cloud", type: "fill", source: "cloud", paint: { "fill-color": cloud.c, "fill-opacity": cloud.o, "fill-antialias": false } }, before);
  map.addLayer(
    {
      id: "cell-lines",
      type: "line",
      source: "cells",
      // Outlines come in as the map zooms: at the opening view the cells are a few pixels wide.
      paint: { "line-color": ink, "line-opacity": ["interpolate", ["linear"], ["zoom"], 6, 0, 8, p.id === "necofs" ? 0.08 : 0.15, 10, 0.2], "line-width": 0.5 },
    },
    before,
  );
  // The model's own depth contours, over its cells and under the arrows; 50 m only once the coast is resolved.
  const iso = { "line-color": ink, "line-opacity": 0.45, "line-width": 0.7 };
  map.addLayer({ id: "isobaths", type: "line", source: "isobaths", filter: [">=", ["get", "d"], 100], paint: iso }, before);
  map.addLayer({ id: "isobaths-50", type: "line", source: "isobaths", minzoom: 7, filter: ["==", ["get", "d"], 50], paint: iso }, before);
  // Protected areas: a dashed outline over the cells and under the arrows, and an invisible fill for the readout.
  map.addLayer({ id: "mpa-hit", type: "fill", source: "mpa", paint: { "fill-color": ink, "fill-opacity": 0 } }, before);
  map.addLayer(
    { id: "mpa-line", type: "line", source: "mpa", paint: { "line-color": ink, "line-opacity": 0.7, "line-width": 1, "line-dasharray": [3, 2] } },
    before,
  );
  map.addLayer(
    {
      id: "arrows",
      type: "symbol",
      source: "arrows",
      layout: {
        "icon-image": "sh-arrow",
        "icon-rotate": ["get", "dir"],
        "icon-rotation-alignment": "map",
        "icon-size": 0.5, // one length for every arrow: the color gives the speed, the arrow only the direction
        "icon-allow-overlap": false,
        "icon-padding": 1,
        "symbol-sort-key": ["get", "lvl"],
      },
      paint: { "icon-color": ARROW[theme()], "icon-opacity": 0.55 },
    },
    before,
  );
  // Above the arrows: symbols on top are placed first, so a label wins its place and the arrows under it give way.
  map.addLayer(
    {
      id: "isobath-labels",
      type: "symbol",
      source: "isobaths",
      minzoom: 6,
      filter: ["any", [">=", ["get", "d"], 100], [">=", ["zoom"], 7]],
      layout: {
        "symbol-placement": "line",
        "symbol-spacing": 400,
        "text-field": ["concat", ["to-string", ["get", "d"]], " m"],
        "text-font": ["Noto Sans Regular"],
        "text-size": 10,
        "text-max-angle": 30,
      },
      paint: { "text-color": ink, "text-opacity": 0.7, "text-halo-color": theme() === "light" ? "#ffffff" : "#1c2a48", "text-halo-width": 1.2 },
    },
    before,
  );
  // Protected-area names: the large sites from the opening view, the rest as the map closes in.
  map.addLayer(
    {
      id: "mpa-label",
      type: "symbol",
      source: "mpa",
      filter: ["any", [">=", ["get", "km2"], 1000], ["all", [">=", ["get", "km2"], 50], [">=", ["zoom"], 8]], [">=", ["zoom"], 10]],
      layout: {
        "text-field": ["get", "name"],
        "text-font": ["Noto Sans Regular"],
        "text-size": 10.5,
        "text-max-width": 9,
        "text-padding": 4,
        "symbol-sort-key": ["-", 0, ["get", "km2"]],
      },
      paint: { "text-color": ink, "text-opacity": 0.8, "text-halo-color": theme() === "light" ? "#ffffff" : "#1c2a48", "text-halo-width": 1.4 },
    },
    before,
  );
  // Undersea feature names, in italic as charts set them; on top, so they win their place over the depth labels.
  map.addLayer(
    {
      id: "names",
      type: "symbol",
      source: "names",
      filter: ["any", ["==", ["get", "rank"], 1], ["all", ["==", ["get", "rank"], 2], [">=", ["zoom"], 6.5]], [">=", ["zoom"], 8.5]],
      layout: {
        "text-field": ["get", "name"],
        "text-font": ["Noto Sans Italic"],
        "text-size": ["match", ["get", "rank"], 1, 13, 2, 11.5, 10.5],
        "text-max-width": 8,
        "text-padding": 3,
        "symbol-sort-key": ["get", "rank"],
      },
      paint: { "text-color": ink, "text-halo-color": theme() === "light" ? "#ffffff" : "#1c2a48", "text-halo-width": 1.4 },
    },
    before,
  );
  // Measured currents: the site's gold marks a measurement; the fill is the same speed scale as the cells.
  const gold = getComputedStyle(document.documentElement).getPropertyValue("--now").trim() || "#d8a23a";
  map.addLayer({ id: "obs-ring", type: "circle", source: "obs", paint: { "circle-radius": 7, "circle-color": ["get", "c"], "circle-stroke-color": gold, "circle-stroke-width": 2.5 } });
  map.addLayer({
    id: "obs-arrow",
    type: "symbol",
    source: "obs",
    filter: ["get", "has"],
    layout: {
      "icon-image": "sh-arrow",
      "icon-rotate": ["get", "dir"],
      "icon-rotation-alignment": "map",
      "icon-size": 0.8,
      "icon-offset": [0, -25], // outside the ring, along the flow: the offset turns with the icon
      "icon-allow-overlap": true,
      "icon-ignore-placement": true,
    },
    paint: { "icon-color": gold, "icon-halo-color": ink === "#ffffff" ? "#1c2a48" : "#ffffff", "icon-halo-width": 1.2 },
  });
  applyLayers(map);
  styleFlow(p);
  drawFlow(p);
}

/** An overlay's file, once: both maps get it as soon as it arrives. */
async function loadOverlay(o: Overlay): Promise<void> {
  if (overlay[o] || overlayLoading.has(o)) return;
  overlayLoading.add(o);
  try {
    const r = await fetch(OVERLAY_URL[o]);
    if (!r.ok) throw new Error(`${r.status}`);
    overlay[o] = (await r.json()) as FeatureCollection;
    for (const p of panels) (p.map?.getSource(o) as maplibregl.GeoJSONSource | undefined)?.setData(overlay[o]!);
  } catch (e) {
    console.warn(`overlay ${o}:`, e);
  } finally {
    overlayLoading.delete(o);
  }
}

function applyLayers(map: maplibregl.Map): void {
  for (const o of ["names", "mpa"] as const) if (shown.has(o)) void loadOverlay(o);
  for (const l of LAYERS)
    for (const id of LAYER_IDS[l]) if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", shown.has(l) ? "visible" : "none");
}

/** The field menu: currents, temperature, salinity or the satellite comparison, from the same depth and hour. */
function wireField(): void {
  const sel = $("field") as HTMLSelectElement;
  sel.value = field;
  sel.addEventListener("change", async () => {
    field = sel.value as Field;
    // The satellite comparison is a surface field on archived days: go to the surface, and off the forecast to the
    // latest day that has a satellite night.
    if (field === "sst" && depth) {
      depth = 0;
      ($("depth") as HTMLSelectElement).value = "0";
    }
    legend();
    writeUrl();
    satRow();
    if (field === "sst" && period.kind === "forecast" && (await showSatelliteNight())) return;
    if (!frames.length) return;
    const k = frame;
    frame = -1;
    inViewKeys = [];
    await setFrame(k);
    void drawSeries();
  });
}

/** Show the latest archived day with a satellite night: the last day, or the one before when that night's files
 * came out late (a later run adds them). False when neither has one. */
async function showSatelliteNight(): Promise<boolean> {
  for (const d of Object.keys(archived).sort().slice(-2).reverse()) {
    if (!(await getJson<DayIndex>(`days/${d}/index.json`))?.sst) continue;
    userTime = false;
    return showPeriod({ kind: "days", from: d, to: d });
  }
  return false;
}

/** The depth menu: redraw both maps from that depth's files, at the same hour and view. */
function wireDepth(): void {
  const sel = $("depth") as HTMLSelectElement;
  sel.value = String(depth);
  sel.addEventListener("change", async () => {
    depth = Number(sel.value);
    legend();
    writeUrl();
    if (!frames.length) return;
    const k = frame;
    frame = -1; // no current source: setFrame refreshes the level of detail and the counts
    inViewKeys = [];
    await setFrame(k);
    void drawSeries();
  });
}

function wireLayers(): void {
  const boxes = [...document.querySelectorAll<HTMLInputElement>("#layers input[type=checkbox][value]")];
  const anim = $("anim") as HTMLInputElement;
  anim.checked = animate;
  anim.addEventListener("change", () => {
    animate = anim.checked;
    for (const p of panels) p.flow?.setAnimate(animate);
    writeUrl();
  });
  const steps = $("steps") as HTMLInputElement;
  steps.checked = diffSteps;
  steps.addEventListener("change", () => {
    diffSteps = steps.checked;
    legend();
    for (const p of panels) drawPanel(p);
    writeUrl();
  });
  const show = () => {
    for (const b of boxes) b.checked = shown.has(b.value as Layer);
    anim.disabled = !shown.has("lines");
    anim.parentElement!.classList.toggle("sh-off", !shown.has("lines"));
    $("key").classList.toggle("sh-off", !shown.has("color")); // the key, faint while the colors are off
  };
  show();
  for (const b of boxes)
    b.addEventListener("change", () => {
      if (b.checked) shown.add(b.value as Layer);
      else shown.delete(b.value as Layer);
      show();
      for (const p of panels) if (p.map) applyLayers(p.map);
      for (const p of panels) drawFlow(p);
      for (const p of panels) p.cap.innerHTML = caption(p);
      void drawSeries();
      if (valuesAt) showValues(valuesAt);
      writeUrl();
    });
}

function webglOk(): boolean {
  try {
    const cv = document.createElement("canvas");
    return !!(cv.getContext("webgl2") || cv.getContext("webgl"));
  } catch {
    return false;
  }
}

function sync(from: maplibregl.Map): void {
  if (syncing) return;
  syncing = true;
  try {
    const view = { center: from.getCenter(), zoom: from.getZoom() };
    for (const p of panels) if (p.map && p.map !== from) p.map.jumpTo(view);
  } finally {
    syncing = false;
  }
}

function makeMap(p: Panel, bounds: [number, number, number, number]): void {
  const box = p.box;
  const map = new maplibregl.Map({
    container: box,
    style: STYLES[theme()],
    bounds,
    fitBoundsOptions: { padding: 4 },
    attributionControl: { compact: true },
    cooperativeGestures: !window.matchMedia("(pointer: fine)").matches,
    dragRotate: false,
    pitchWithRotate: false,
  });
  p.map = map;
  // The opening view keeps NECOFS's own triangles in a narrow panel too: no farther out than they are drawn.
  if (bounds === OPEN_BOUNDS && map.getZoom() < NATIVE_MIN_ZOOM) map.setZoom(NATIVE_MIN_ZOOM);
  map.touchZoomRotate.disableRotation();
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
  const collapse = () => box.querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show");
  map.once("load", collapse);
  map.once("idle", collapse);
  map.on("style.load", () => addLayers(p)); // a theme switch drops custom layers: add them back at the current frame
  map.on("move", () => sync(map));
  if (window.matchMedia("(hover: hover)").matches) {
    map.on("mousemove", (e) => showValues(e.lngLat));
    map.getCanvas().addEventListener("mouseleave", hideValues);
    map.on("click", (e) => pickMooring(map, e.lngLat) || section(e.lngLat));
  } else
    map.on("click", (e) => {
      pickMooring(map, e.lngLat);
      showValues(e.lngLat);
    });
  if (p.id === "necofs") {
    map.on("moveend", () => {
      void updateLod();
      countDoppio();
      if (!viewReady) return;
      const b = map.getBounds();
      shownBox = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()].map((v) => v.toFixed(3)).join(",");
      writeUrl();
    });
    map.once("idle", () => {
      viewReady = true;
      countDoppio();
      void updateLod(); // a link may open zoomed in
    });
  }
  // A readout wider than about 0.6 of the map can fit neither beside nor centered on a point near the middle: wrap it there.
  new ResizeObserver(() => {
    map.resize();
    box.style.setProperty("--sh-pop-max", `${Math.round(box.clientWidth * 0.6)}px`);
  }).observe(box);
}

// ---------- Level of detail ----------

// ---------- Values at a point ----------

const COMPASS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
let valuesAt: maplibregl.LngLat | null = null;

/** The cell under one point, on both maps: speed and the direction it flows toward, from the drawn cells. */
function showValues(at: maplibregl.LngLat): void {
  valuesAt = at;
  if (!shown.has("color")) return hideValues();
  const where = depth ? `at ${depth} m` : "surface";
  for (const p of panels) {
    const map = p.map;
    if (!map?.getLayer("cells")) continue;
    const f = map.queryRenderedFeatures(map.project(at), { layers: ["cells"] })[0];
    let body: string;
    if (f) {
      const ms = Number(f.properties.s);
      const d = Number(f.properties.d);
      const avg = p.id === "necofs" && !nativeNow(p) ? "; averaged to DOPPIO cell" : "";
      const x = f.properties.x === null || f.properties.x === undefined ? null : Number(f.properties.x);
      const flow = `${(ms * MS_TO_KT).toFixed(2)} kt (${ms.toFixed(2)} m/s) toward ${Math.round(d)}&deg; ${COMPASS[Math.round(d / 22.5) % 16]}`;
      const y = f.properties.y === null || f.properties.y === undefined ? null : Number(f.properties.y);
      const head =
        x === null
          ? ""
          : field === "temp"
            ? `<b>${x.toFixed(1)} &deg;C</b><br>`
            : field === "sst"
              ? `<b>${signed(x)} &deg;C</b> model minus satellite${y === null ? "" : ` (satellite ${y.toFixed(1)} &deg;C)`}, the night's mean<br>`
              : `<b>salinity ${x.toFixed(2)}</b><br>`;
      body = x === null ? `<b>${flow.replace(" kt", " kt</b>")}<br>${where}${avg}` : `${head}${flow}, ${where}${avg}`;
      body += `<br>${cellPlace(p, Number(f.properties.b), Number(f.properties.i))}${provenance(p)}`;
    } else body = stepOf(p) < 0 ? "no data for this hour" : `no cell here ${where}`;
    body += obsLine(map, at);
    body += overlayAt(map, at);
    body += HOVER
      ? `<br><span class="sh-val-prov">Click for a seabed section</span>`
      : `<br><button type="button" class="tab sh-sec-open" data-lng="${at.lng}" data-lat="${at.lat}">Seabed section</button>`;
    p.popup ??= new maplibregl.Popup({ closeButton: false, closeOnClick: false, className: "pin-pop hover-pop sh-val", offset: 12, maxWidth: "none" });
    p.popup.setLngLat(at).setHTML(`<span class="sh-val-model">${p.label}</span> ${body}`).addTo(map);
  }
}

const fmtStamp = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const stamp = (ms: number) => `${fmtStamp.format(new Date(ms))} UTC`;

/** The model hour drawn (an instant of the output) and the run behind it with its lead, or when the file was written. */
function provenance(p: Panel): string {
  const m = modelAt(cur(), p.id);
  const j = stepOf(p);
  if (!m || j < 0) return "";
  const t = Date.parse(m.t0) + j * m.step * 1000;
  const seg = m.prov?.find((s) => Date.parse(s.from) <= t && t <= Date.parse(s.to));
  let src = "";
  if (seg?.run) {
    const lead = Math.round((t - Date.parse(seg.run)) / 3_600_000);
    src = ` &middot; run ${stamp(Date.parse(seg.run))}, ${lead >= 0 ? "+" : ""}${lead} h`;
  } else if (seg?.written) {
    src = ` &middot; file written ${esc(fmtStamp.format(new Date(`${seg.written}Z`)))} server time`;
  }
  return `<br><span class="sh-val-prov">${stamp(t)}, instant${src}</span>`;
}

/** The mooring under the point: its measured hour mean at the chosen depth, or why there is none. */
function obsLine(map: maplibregl.Map, at: maplibregl.LngLat): string {
  const hit = mooringAt(map, at);
  if (!hit) return "";
  // Once its chart is open the chart's title names the mooring: a phone's popup leaves the name out and stays short.
  const open = !!depth && hit.m.id === seriesId;
  const hint = depth && !open ? ` &middot; ${HOVER ? "click" : "tap"} for its time series` : "";
  const name = open && !HOVER ? "" : `<br><span class="sh-val-prov">${esc(hit.m.name)}${hint}</span>`;
  const head = `<br><span class="sh-val-obs">Measured</span>`;
  if (!depth) return `${head} below the surface only; choose a depth${name}`;
  if (!hit.uv) return `${head}: none at ${depth} m this hour${name}`;
  const ms = Math.hypot(hit.uv[0], hit.uv[1]);
  const d = ((Math.atan2(hit.uv[0], hit.uv[1]) * 180) / Math.PI + 360) % 360;
  return `${head} ${(ms * MS_TO_KT).toFixed(2)} kt (${ms.toFixed(2)} m/s) toward ${Math.round(d)}&deg; ${COMPASS[Math.round(d / 22.5) % 16]}, ${depth} m, hour mean${name}`;
}

const esc = (t: unknown) => String(t ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const NAME_SOURCE: Record<string, string> = { ACUF: "US BGN ACUF", CGNDB: "Canadian Geographical Names Database", GEBCO: "GEBCO Gazetteer" };

/** Readout lines for the overlays under a point: a named feature's label, and the protected areas it lies in. */
function overlayAt(map: maplibregl.Map, at: maplibregl.LngLat): string {
  let out = "";
  const pt = map.project(at);
  if (shown.has("names") && map.getLayer("names")) {
    const n = map.queryRenderedFeatures([[pt.x - 6, pt.y - 6], [pt.x + 6, pt.y + 6]], { layers: ["names"] })[0];
    if (n) out += `<br><i>${esc(n.properties.name)}</i>: ${esc(String(n.properties.kind).toLowerCase())}, name from ${esc(NAME_SOURCE[n.properties.src] ?? n.properties.src)}`;
  }
  if (shown.has("mpa") && map.getLayer("mpa-hit")) {
    const seen = new Set<string>();
    for (const a of map.queryRenderedFeatures(pt, { layers: ["mpa-hit"] })) {
      const name = String(a.properties.name);
      if (seen.has(name)) continue;
      seen.add(name);
      out += `<br>In ${esc(name)}${a.properties.agency ? ` (${esc(a.properties.agency)})` : ""}`;
    }
  }
  return out;
}

/** A cell's centroid and the model's own depth there (the bottom of its water column), for the readout. */
function cellPlace(p: Panel, b: number, i: number): string {
  const blob = drawn(p)[b];
  if (!blob || !(i < blob.c.m)) return "";
  const lat = blob.c.cy[i];
  const lon = blob.c.cx[i];
  const at = `${Math.abs(lat).toFixed(3)}&deg; ${lat >= 0 ? "N" : "S"}, ${Math.abs(lon).toFixed(3)}&deg; ${lon >= 0 ? "E" : "W"}`;
  const H = blob.v && blob.v.m === blob.c.m ? blob.v.s?.h : undefined;
  const q = H ? H.q[i] : 65535;
  if (q === 65535) return at;
  const m = H!.offset + q * H!.scale;
  const avg = p.id === "necofs" && !nativeNow(p) ? ", averaged" : "";
  return `${at} &middot; model depth ${m < 10 ? m.toFixed(1) : Math.round(m).toLocaleString("en-US")} m${avg}`;
}

function hideValues(): void {
  valuesAt = null;
  for (const p of panels) p.popup?.remove();
}

/** After a redraw: the values at the same point, once the new cells are on the map. */
function refreshValues(p: Panel): void {
  const at = valuesAt;
  if (at && p.map) p.map.once("idle", () => valuesAt === at && showValues(at));
}

function drawPanel(p: Panel): void {
  p.cap.innerHTML = caption(p);
  if (!p.map) return;
  const cells = p.map.getSource("cells") as maplibregl.GeoJSONSource | undefined;
  const arrows = p.map.getSource("arrows") as maplibregl.GeoJSONSource | undefined;
  if (!cells || !arrows) return; // style still loading: addLayers draws the current frame
  const d = features(p);
  cells.setData(d.cells);
  arrows.setData(d.arrows);
  (p.map.getSource("cloud") as maplibregl.GeoJSONSource | undefined)?.setData(d.cloud);
  drawFlow(p);
  (p.map.getSource("obs") as maplibregl.GeoJSONSource | undefined)?.setData(obsFeatures());
  refreshValues(p);
}

function remember(key: string, c: Cells): void {
  tileCache.set(key, c);
  let total = 0;
  for (const v of tileCache.values()) total += v.m;
  const src = cur();
  const keep = new Set(src ? inViewKeys.map((k) => tileKey(src, k)) : []);
  for (const [k, v] of tileCache) {
    if (total <= CACHE_CELLS) break;
    if (keep.has(k)) continue;
    tileCache.delete(k);
    total -= v.m;
  }
}

/** DOPPIO's cells whose centers are in view, for its caption. */
function countDoppio(): void {
  const p = panels.find((x) => x.id === "doppio");
  const c = cur()?.wide[wideKey("doppio")];
  if (!p?.map || !c) return;
  const b = p.map.getBounds();
  const [w, s, e, n] = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
  let k = 0;
  for (let i = 0; i < c.m; i++) if (c.cx[i] >= w && c.cx[i] <= e && c.cy[i] >= s && c.cy[i] <= n) k++;
  if (k !== doppioInView) {
    doppioInView = k;
    p.cap.innerHTML = caption(p);
  }
}

let lodRun = 0;
/** After a move or a change of source: pick NECOFS's level of detail and fetch the tiles in view it lacks. */
async function updateLod(): Promise<void> {
  const p = panels.find((x) => x.id === "necofs");
  const src = cur();
  const index = modelAt(src, "necofs")?.tiles;
  const pack = modelAt(src, "necofs")?.pack;
  if (!p?.map || !src || !index || !pack) return;
  const run = ++lodRun;
  const { keys, count } = p.map.getZoom() >= NATIVE_MIN_ZOOM ? inView(p.map, index) : { keys: [], count: 0 };
  tooMany = keys.length > 0 && count > MAX_NATIVE;
  const next = keys.length && !tooMany ? "native" : "wide";
  lod = next;
  inViewKeys = lod === "native" ? keys : [];
  drawPanel(p); // cheap next to a move, and a change of source always needs it
  if (lod !== "native") return;
  const missing = keys.filter((k) => !tileCache.has(tileKey(src, k)));
  if (!missing.length) return loadValueTiles(p, src, keys, run);
  let i = 0;
  const worker = async () => {
    while (i < missing.length && run === lodRun) {
      const key = missing[i++];
      const ck = tileKey(src, key);
      const [off, len] = index[key];
      let job = pending.get(ck);
      if (!job) {
        job = loadTile(pack, off, len).then((c) => remember(ck, c)).finally(() => pending.delete(ck));
        pending.set(ck, job);
      }
      try {
        await job;
      } catch {
        /* a tile that fails stays averaged; the next move tries again */
      }
    }
  };
  await Promise.all(Array.from({ length: FETCHES }, worker));
  if (run === lodRun && cur() === src) drawPanel(p);
  await loadValueTiles(p, src, keys, run);
}

/** The values for the NECOFS tiles in view: the field shown, or, for currents, the model's depth in the readouts. */
async function loadValueTiles(p: Panel, src: Source, keys: string[], run: number): Promise<void> {
  const ts = valsOf(modelAt(src, "necofs"));
  if (!ts?.pack || !ts.tiles) return;
  const missing = keys.filter((k) => ts.tiles![k] && !valCache.has(valTileKey(src, k)));
  let i = 0;
  const worker = async () => {
    while (i < missing.length && run === lodRun) {
      const key = missing[i++];
      const [off, len] = ts.tiles![key];
      try {
        valCache.set(valTileKey(src, key), parseValues(await loadRange(ts.pack!, off, len)));
      } catch {
        /* drawn without colors there; the next move tries again */
      }
    }
  };
  await Promise.all(Array.from({ length: FETCHES }, worker));
  if (run === lodRun && cur() === src) drawPanel(p);
}

// ---------- Frames ----------

/** One phrase per panel, the same shape for both: its cells and how many are in view, or why there are none. */
function caption(p: Panel): string {
  const src = cur();
  const m = modelAt(src, p.id);
  let sub: string;
  if (!src) sub = "no data";
  else if (!m) sub = depth ? `no data at ${depth} m for this ${period.kind === "days" ? "day" : "run"}` : "no data for this period";
  else if (field === "sst" && !valsOf(m))
    sub = depth ? "satellite comparison at the surface only" : period.kind === "days" ? "no satellite night for this day" : "satellite comparison on past days only";
  else if (field !== "currents" && field !== "sst" && !m.ts) sub = `no ${FIELD_NAME[field]} for this ${period.kind === "days" ? "day" : "run"}${depth ? ` at ${depth} m` : ""}`;
  else if (stepOf(p) < 0) {
    const end = Date.parse(m.t0) / 1000 + (m.steps - 1) * m.step;
    sub = period.kind === "forecast" && frames[frame].t > end ? `forecast ends ${eastern(new Date(end * 1000))}` : "no data for this hour";
  } else if (p.id === "doppio") sub = `${p.unit}, ${nf.format(doppioInView >= 0 ? doppioInView : m.cells)} in view`;
  else if (nativeNow(p)) {
    const n = inViewKeys.reduce((s, k) => s + (tileCache.get(tileKey(src, k))?.m ?? 0), 0);
    const loading = inViewKeys.some((k) => !tileCache.has(tileKey(src, k)));
    sub = `${p.unit}, ${nf.format(n)} in view${loading ? "; loading" : ""}`;
  } else if (lod === "native") sub = "averaged to DOPPIO cells; loading triangles";
  else sub = `averaged to DOPPIO cells${arrowsInstead(p) ? ", arrows" : ""}; zoom in${tooMany ? " further" : ""} for ${shown.has("lines") ? "streamlines" : "triangles"}`;
  return `<span class="cap-label">${p.label}</span><span class="cap-sub">${sub}</span>${scoreLine(p)}`;
}

/** The panel's model against the day's moorings at the chosen depth: its vector RMS difference over their hours. */
function scoreLine(p: Panel): string {
  if (field === "sst") {
    const s = depth ? undefined : modelAt(cur(), p.id)?.sst;
    if (!s?.pixels || s.bias === undefined || s.rms === undefined) return "";
    return `<span class="cap-sub sh-cap-score">model minus satellite ${signed(s.bias, 2)} &deg;C, RMS ${s.rms.toFixed(2)} &deg;C over ${nf.format(s.pixels)} clear pixels that night</span>`;
  }
  const o = cur()?.obs;
  if (!o || field !== "currents" || !shown.has("obs")) return "";
  if (!depth) return `<span class="cap-sub sh-cap-score">Pioneer moorings this day: choose a depth</span>`;
  const s = o.scores[String(depth)];
  const r = s?.[p.id];
  if (!s || !r) return "";
  const n = `${s.moorings} Pioneer mooring${s.moorings === 1 ? "" : "s"}`;
  return `<span class="cap-sub sh-cap-score">${r.rms.toFixed(2)} m/s RMS difference from ${n} at ${depth} m this day</span>`;
}

/** The forecast in Eastern time with the hours from now; archived days, which are UTC days, in UTC first. */
function timeLabel(): void {
  const t = new Date(frames[frame].t * 1000);
  if (period.kind === "days") {
    $("tlabel").innerHTML = `<b>${fmtUtcDay.format(t)}, ${fmtUtc(t)}</b> (${fmtEasternHour.format(t)} Eastern)`;
    return;
  }
  const ahead = Math.round((frames[frame].t - Date.now() / 1000) / 3600);
  $("tlabel").innerHTML = `<b>${eastern(t)} Eastern</b> (${fmtUtc(t)}, ${ahead === 0 ? "now" : `${ahead > 0 ? "+" : ""}${ahead} h`})`;
}

let frameRun = 0;
async function setFrame(i: number): Promise<void> {
  if (!frames.length) return;
  const before = cur();
  frame = Math.max(0, Math.min(frames.length - 1, i));
  ($("slider") as HTMLInputElement).value = String(frame);
  ($("step-back") as HTMLButtonElement).disabled = frame === 0;
  ($("step-fwd") as HTMLButtonElement).disabled = frame === frames.length - 1;
  timeLabel();
  const src = cur()!;
  const run = ++frameRun;
  await Promise.all([ensureWide(src), ensureObs(src)]);
  // Values hold the field drawn, so wait for them; for currents they hold only the readouts' depth, so not.
  if (field !== "currents") await ensureVals(src);
  else void ensureVals(src).then(() => valuesAt && showValues(valuesAt));
  if (run !== frameRun) return; // a later step won
  if (src !== before) {
    $("layer-obs").hidden = !src.obsRef;
    legend();
    countDoppio();
    void updateLod();
    // The next day's files while this one shows, so playing across midnight does not stall.
    const next = sources[sources.indexOf(src) + 1];
    if (next) void ensureWide(next).then(() => ensureVals(next));
  }
  for (const p of panels) drawPanel(p);
  satRow();
  markAsOf(frames[frame].t);
  seriesRead();
}

let timer = 0;
function setPlaying(on: boolean): void {
  window.clearInterval(timer);
  setPlayButton($("play"), on);
  if (on && frames.length) {
    userTime = true;
    timer = window.setInterval(() => void setFrame((frame + 1) % frames.length), PLAY_MS);
  } else writeUrl();
}

function step(by: number): void {
  setPlaying(false);
  userTime = true;
  void setFrame(frame + by).then(writeUrl);
}

// ---------- Periods ----------

/** The frames and sources of a period; none when nothing is available for it. */
async function loadPeriod(p: Period): Promise<{ sources: Source[]; frames: Frame[] }> {
  const out: { sources: Source[]; frames: Frame[] } = { sources: [], frames: [] };
  if (p.kind === "forecast") {
    const ms = Object.values(latest?.models ?? {}).filter((m): m is Model => !!m);
    const longest = ms.sort((a, b) => b.steps - a.steps)[0];
    if (!latest || !longest) return out;
    out.sources.push({ key: longest.run, models: latest.models, wide: {}, loading: {}, vals: {}, vloading: {} });
    const t0 = Date.parse(longest.t0) / 1000;
    for (let k = 0; k < longest.steps; k++) out.frames.push({ t: t0 + k * longest.step, s: 0 });
    return out;
  }
  const days: string[] = [];
  for (let t = dayMs(p.from); t <= dayMs(p.to) && days.length < MAX_DAYS; t += DAY_MS) if (dayOf(t) in archived) days.push(dayOf(t));
  const idx = await Promise.all(days.map((d) => getJson<DayIndex>(`days/${d}/index.json`)));
  idx.forEach((e, i) => {
    if (!e || !Object.keys(e.models).length) return;
    const s = out.sources.length;
    out.sources.push({ key: `days/${days[i]}`, models: e.models, obsRef: e.obs, sst: e.sst, wide: {}, loading: {}, vals: {}, vloading: {} });
    const t0 = dayMs(days[i]) / 1000;
    for (let h = 0; h < 24; h++) out.frames.push({ t: t0 + h * 3600, s });
  });
  return out;
}

/** Switch to a period, opening on the hour `t` if it holds it (else the hour nearest now, or its first). */
async function showPeriod(p: Period, t: number | null = null): Promise<boolean> {
  const got = await loadPeriod(p);
  if (!got.frames.length) return false;
  window.clearInterval(timer);
  setPlayButton($("play"), false);
  period = p.kind === "days" ? { kind: "days", from: dayOf(got.frames[0].t * 1000), to: dayOf(got.frames[got.frames.length - 1].t * 1000) } : p;
  sources = got.sources;
  frames = got.frames;
  frame = -1; // no current source: setFrame refreshes the level of detail and the counts
  inViewKeys = [];
  const slider = $("slider") as HTMLInputElement;
  slider.max = String(frames.length - 1);
  const target = t ?? (p.kind === "forecast" ? Date.now() / 1000 : frames[0].t);
  const k = frames.reduce((best, f, i) => (Math.abs(f.t - target) < Math.abs(frames[best].t - target) ? i : best), 0);
  periodLabel();
  await setFrame(k);
  writeUrl();
  void drawSeries();
  return true;
}

/** Archived days as runs of consecutive dates: [first, last]. */
function runs(): [string, string][] {
  const out: [string, string][] = [];
  for (const d of Object.keys(archived).sort()) {
    const last = out[out.length - 1];
    if (last && dayMs(d) - dayMs(last[1]) === DAY_MS) last[1] = d;
    else out.push([d, d]);
  }
  return out;
}

function periodLabel(): void {
  $("period-now").textContent = period.kind === "forecast" ? "Latest forecast" : dayRange(period.from, period.to);
  if (period.kind === "days") {
    ($("p-from") as HTMLInputElement).value = period.from;
    const n = Math.round((dayMs(period.to) - dayMs(period.from)) / DAY_MS) + 1;
    const len = $("p-len") as HTMLSelectElement;
    if ([...len.options].some((o) => o.value === String(n))) len.value = String(n);
  }
}

function wirePeriod(): void {
  const box = $("period") as HTMLDetailsElement;
  const from = $("p-from") as HTMLInputElement;
  const len = $("p-len") as HTMLSelectElement;
  const note = $("p-note");
  const spans = runs();
  const held = `Archived: ${spans.map(([a, b]) => dayRange(a, b)).join("; ")}.`;
  if (spans.length) {
    from.min = spans[0][0];
    from.max = spans[spans.length - 1][1];
    if (!from.value) from.value = from.max;
    note.textContent = held;
  } else {
    from.disabled = len.disabled = ($("p-show") as HTMLButtonElement).disabled = true;
    note.textContent = "No days archived yet.";
  }
  // The Pioneer Array's last summer on the New England shelf, at a depth its moorings reach.
  const pio = $("p-pioneer") as HTMLButtonElement;
  pio.hidden = !(PIONEER.from in archived);
  pio.addEventListener("click", async () => {
    box.open = false;
    userTime = false;
    depth = PIONEER.depth;
    field = "currents";
    ($("depth") as HTMLSelectElement).value = String(depth);
    ($("field") as HTMLSelectElement).value = field;
    await showPeriod({ kind: "days", from: PIONEER.from, to: PIONEER.to });
    // The moorings are what this period is for: on, even if the reader had turned them off.
    const obs = document.querySelector<HTMLInputElement>("#layers input[value=obs]");
    if (obs && !obs.checked) {
      obs.checked = true;
      obs.dispatchEvent(new Event("change"));
    }
    legend();
  });
  // The date picker sits under "Custom period", folded until asked for.
  const custom = $("p-custom") as HTMLButtonElement;
  const form = $("p-form") as HTMLFormElement;
  const fold = (open: boolean) => {
    custom.setAttribute("aria-expanded", String(open));
    form.hidden = note.hidden = !open;
  };
  custom.addEventListener("click", () => {
    fold(custom.getAttribute("aria-expanded") !== "true");
    if (!form.hidden && !from.disabled) from.focus();
  });
  $("p-latest").addEventListener("click", async () => {
    box.open = false;
    userTime = false;
    await showPeriod({ kind: "forecast" });
  });
  $("p-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!isDay(from.value)) return;
    const to = dayOf(dayMs(from.value) + (Number(len.value) - 1) * DAY_MS);
    userTime = false;
    if (await showPeriod({ kind: "days", from: from.value, to })) {
      box.open = false;
      note.textContent = held;
    } else note.textContent = `Nothing archived for ${dayRange(from.value, to)}. ${held}`;
  });
  document.addEventListener("click", (e) => {
    if (box.open && !box.contains(e.target as Node)) box.open = false;
  });
  box.addEventListener("keydown", (e) => {
    if (e.key === "Escape") box.open = false;
  });
}

// ---------- Satellite nights ----------

/** Each archived night's clear share of the shelf's water, percent; null where no night is on file. */
const nightClear = new Map<string, number | null>();
const CLOUDY = 40; // percent clear below which the note calls the night mostly cloud
const NIGHTS_SPAN = 7; // days each side of the day shown

const clearOf = (s: SstNight | undefined): number | null => (s && s.water ? Math.round((100 * s.clear) / s.water) : null);
async function nightOf(d: string): Promise<number | null> {
  if (!nightClear.has(d)) nightClear.set(d, clearOf((await getJson<DayIndex>(`days/${d}/index.json`))?.sst));
  return nightClear.get(d)!;
}

let satShown = "";
/** The strip of nights and the note, for the satellite comparison on archived days; hidden otherwise. */
function satRow(): void {
  const row = $("sh-sat");
  const src = cur();
  const day = field === "sst" && period.kind === "days" && src ? src.key.slice(5) : "";
  // The newest day's night may not be in yet (a later daily run adds it): waiting, not missing.
  const newest = Object.keys(archived).sort().pop();
  // No night: a label on each map, in the data-problem color (or neutral while the newest night is pending).
  const nosat = !!day && !src?.sst;
  for (const p of panels) {
    p.box.classList.toggle("sh-nosat", nosat);
    p.box.classList.toggle("sh-nosat-wait", nosat && day === newest);
    if (nosat) p.box.dataset.nosat = day === newest ? "Satellite night not in yet" : "No satellite night on file\nmissing data, not cloud";
    else delete p.box.dataset.nosat;
  }
  row.hidden = !day;
  if (!day || !src) {
    satShown = "";
    return;
  }
  nightClear.set(day, clearOf(src.sst));
  const near = Object.keys(archived)
    .filter((d) => Math.abs(dayMs(d) - dayMs(day)) <= NIGHTS_SPAN * DAY_MS)
    .sort();
  const key = `${day}|${near.map((d) => `${d}:${nightClear.get(d)}`).join(",")}`;
  if (key === satShown) return;
  satShown = key;
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
  $("sh-nights").innerHTML = near
    .map((d) => {
      const v = nightClear.get(d);
      const name = fmt.format(new Date(dayMs(d)));
      const what = v === undefined ? "" : v === null ? (d === newest ? "satellite night not in yet" : "no satellite night") : `${v}% clear`;
      const cls = v === undefined || (v === null && d === newest) ? " sh-night-wait" : v === null ? " sh-night-none" : "";
      return (
        `<button type="button" class="sh-night${cls}" data-d="${d}" aria-pressed="${d === day}" title="${name}: ${what}" aria-label="${name}, ${what}">` +
        `<span class="sh-night-bar"><i style="height:${v ?? 0}%"></i></span><span class="sh-night-d">${Number(d.slice(8))}</span></button>`
      );
    })
    .join("");
  // Mostly cloud: a short label beside the strip. A missing night is labeled on the maps instead.
  const note = $("sh-sat-note");
  const v = nightClear.get(day);
  note.hidden = !(typeof v === "number" && v < CLOUDY);
  note.textContent = typeof v === "number" ? `Mostly cloud: ${v}% clear` : "";
  // The neighbors' shares come from their own index files; draw again once they are in.
  const wanted = near.filter((d) => !nightClear.has(d));
  if (wanted.length) void Promise.all(wanted.map(nightOf)).then(() => satRow());
}

function wireNights(): void {
  $("sh-nights").addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>(".sh-night");
    if (!b || b.getAttribute("aria-pressed") === "true") return;
    userTime = false;
    void showPeriod({ kind: "days", from: b.dataset.d!, to: b.dataset.d! });
  });
}

// ---------- Page ----------

function legend(): void {
  $("layer-steps").hidden = field !== "sst"; // Steps belongs to the satellite comparison's colors
  const steps = [0.05, 0.1, 0.25, 0.5, 1, 1.5, 2, 3]; // kt
  if (field === "sst") {
    const label = (v: number) => (v === 0 ? "0" : `${Math.abs(v) === DIFF_MAX ? (v < 0 ? "&le;" : "&ge;") : ""}${signed(v, 0)}`);
    $("key").innerHTML =
      `<span>model minus satellite night SST, &deg;C:</span>` +
      [-3, -2, -1, 0, 1, 2, 3].map((v) => `<span><i class="sq" style="background:${diffColor(v)}"></i>${label(v)}</span>`).join("") +
      `<span><i class="sq sh-sq-none"></i>cloud</span>`;
    return;
  }
  if (field !== "currents") {
    const r = SCALAR_RAMPS[field as "temp" | "salt"];
    const steps = field === "temp" ? [0, 5, 10, 15, 20, 25, 30] : [29, 31, 33, 35, 37];
    $("key").innerHTML =
      `<span>${depth ? `${FIELD_NAME[field]} at ${depth} m` : `surface ${FIELD_NAME[field]}`}${field === "temp" ? ", &deg;C" : ""}:</span>` +
      steps.map((v) => `<span><i class="sq" style="background:${scalarColor(field as "temp" | "salt", v)}"></i>${v === r.hi ? `${v}+` : v}</span>`).join("");
    return;
  }
  const moorings = cur()?.obsRef && shown.has("obs") ? `<span><b class="sh-obs-key" aria-hidden="true"></b>Pioneer mooring, measured</span>` : "";
  $("key").innerHTML =
    `<span>${depth ? `current at ${depth} m` : "surface current"}, kt:</span>` +
    steps.map((v) => `<span><i class="sq" style="background:${speedColor(v / MS_TO_KT)}"></i>${v}</span>`).join("") +
    moorings;
}

function wireTheme(redraw: () => void): void {
  const btn = $("theme-toggle");
  const MOON = `<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path d="M13.5 10.2A6 6 0 0 1 5.8 2.5a6 6 0 1 0 7.7 7.7z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>`;
  const SUN = `<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><circle cx="8" cy="8" r="3" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M8 1.2v1.6M8 13.2v1.6M1.2 8h1.6M13.2 8h1.6M3.2 3.2l1.1 1.1M11.7 11.7l1.1 1.1M3.2 12.8l1.1-1.1M11.7 4.3l1.1-1.1" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>`;
  const light = () => document.documentElement.dataset.theme === "light";
  const label = () => {
    btn.innerHTML = light() ? MOON : SUN;
    btn.title = light() ? "Dark theme" : "Light theme";
    btn.setAttribute("aria-pressed", String(light()));
    btn.setAttribute("aria-label", light() ? "Switch to the dark theme" : "Switch to the light theme");
  };
  label();
  btn.addEventListener("click", () => {
    const next = light() ? "dark" : "light";
    if (next === "light") document.documentElement.dataset.theme = "light";
    else delete document.documentElement.dataset.theme;
    try {
      localStorage.setItem("lhzn-blue-theme", next);
    } catch {
      /* private mode */
    }
    label();
    legend();
    redraw();
  });
}

const PANELS: [Id, string, string][] = [
  ["necofs", "NECOFS", "triangles"],
  ["doppio", "DOPPIO", "7 km cells"],
];

function failed(): void {
  const e = $("load-error");
  e.hidden = false;
  e.textContent = "The models load with the next daily update.";
  $("controls").hidden = true;
}

async function main(): Promise<void> {
  wireTheme(() => {
    for (const p of panels) p.map?.setStyle(STYLES[theme()]);
    legend(); // the key's colors follow the theme too
    void drawSeries(); // the chart's colors follow the theme
  });
  wireSeries();
  const about = $("about-dialog") as HTMLDialogElement;
  $("sh-info").addEventListener("click", () => about.showModal());
  $("about-close").addEventListener("click", () => about.close());
  document.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>(".sh-sec-open");
    if (b) void openSection(sectionCtx, Number(b.dataset.lng), Number(b.dataset.lat));
  });
  about.addEventListener("click", (e) => e.target === about && about.close()); // a click on the backdrop
  legend();

  const want = readUrl();
  shownBox = want.bbox?.join(",") ?? null;
  if (want.layers) shown = want.layers;
  wireLayers();
  field = want.field;
  depth = field === "sst" ? 0 : want.depth; // the satellite comparison is at the surface only
  wireDepth();
  wireField();
  wireNights();
  legend(); // the key names the depth
  const [l, d, ...isos] = await Promise.all([
    getJson<Latest>("latest.json", { cache: "no-cache" }),
    getJson<{ days: Record<string, boolean> }>("days.json", { cache: "no-cache" }),
    ...PANELS.map(([id]) => getJson<FeatureCollection>(`isobaths-${id}.json`)), // the currents still draw without them
  ]);
  latest = l as Latest | null;
  archived = (d as { days: Record<string, boolean> } | null)?.days ?? {};

  const slider = $("slider") as HTMLInputElement;
  timeTrack(slider, (v) => frames[Math.round(v)]?.t ?? NaN);
  slider.addEventListener("input", () => {
    window.clearInterval(timer);
    setPlayButton($("play"), false);
    userTime = true;
    void setFrame(Number(slider.value));
  });
  slider.addEventListener("change", writeUrl);
  $("play").addEventListener("click", () => setPlaying($("play").getAttribute("aria-pressed") !== "true"));
  $("step-back").addEventListener("click", () => step(-1));
  $("step-fwd").addEventListener("click", () => step(1));
  setPlayButton($("play"), false);
  wirePeriod();

  const host = $("panels");
  PANELS.forEach(([id, label, unit], i) => {
    const f = document.createElement("figure");
    f.className = "mg-panel";
    const cap = document.createElement("figcaption");
    const box = document.createElement("div");
    box.className = "mg-map sh-map";
    box.dataset.model = id;
    f.append(cap, box);
    host.append(f);
    panels.push({ id, label, unit, iso: (isos[i] as FeatureCollection | null) ?? null, box, cap, map: null, popup: null, flow: null, flowOf: [], flowMesh: null });
  });

  // The period the address asks for: its days; or, for an hour alone, the forecast if it holds it, else its day.
  userTime = want.t !== null;
  let ok = false;
  if (want.period) ok = await showPeriod(want.period, want.t);
  else if (want.t !== null) {
    const held = latest && (await loadPeriod({ kind: "forecast" })).frames.some((f) => f.t === want.t);
    const day = dayOf(want.t * 1000);
    ok = held ? await showPeriod({ kind: "forecast" }, want.t) : day in archived && (await showPeriod({ kind: "days", from: day, to: day }, want.t));
  }
  if (!ok && (want.period || want.t !== null)) {
    // A link to days the archive does not hold: say so, and show the latest forecast.
    const asked = want.period?.kind === "days" ? dayRange(want.period.from, want.period.to) : dayRange(dayOf(want.t! * 1000), dayOf(want.t! * 1000));
    const e = $("load-error");
    e.hidden = false;
    e.textContent = `Nothing archived for ${asked}; showing the latest forecast.`;
  }
  // The satellite comparison with no period asked for: the latest day that has a satellite night, not the forecast.
  if (!ok && !want.period && want.t === null && field === "sst") ok = await showSatelliteNight();
  if (!ok) ok = await showPeriod({ kind: "forecast" });
  if (!ok) failed();

  const gl = webglOk();
  for (const p of panels) {
    p.cap.innerHTML = caption(p);
    if (!gl) p.box.innerHTML = `<p class="mg-fallback">This map needs WebGL, which this browser has turned off.</p>`;
    else makeMap(p, want.bbox ?? OPEN_BOUNDS);
  }

  if (import.meta.env.DEV) {
    const w = window as unknown as Record<string, unknown>;
    w.__shMaps = panels.map((p) => p.map).filter((m): m is maplibregl.Map => !!m);
    w.__shFrame = () => frame;
    w.__shCaptions = () => panels.map((p) => p.cap.textContent ?? "");
    w.__shCounts = () => panels.map((p) => features(p).cells.features.length);
    w.__shLod = () => ({ lod, tooMany, inView: inViewKeys.length, cached: tileCache.size });
    w.__shFlow = () => panels.map((p) => ({ id: p.id, on: !!p.flow, triangles: p.flowMesh?.blob.length ?? 0 }));
    w.__shPeriod = () => ({ period, frames: frames.length, sources: sources.map((s) => s.key) });
  }
}

void main();
