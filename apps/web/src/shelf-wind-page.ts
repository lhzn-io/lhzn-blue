/**
 * "Wind models compared" (/northeast-shelf/wind-models/): 10 m wind over the Northeast U.S. Shelf from two models, each
 * on its own cells: HRRR (NOAA, a 3 km Lambert grid) and GFS (NOAA, a 0.25 degree grid). Nothing is regridded or
 * blended. Each panel is a small MapLibre map, as on the ocean models page: the cells as a translucent fill colored by
 * wind speed (or gust), thin cell outlines, and the direction as streamlines traced through each model's own cells
 * (streamlets.ts, as on the Sound's wind models page), or, if chosen, an arrow per cell. One slider steps both through
 * the same hourly frames; pan or zoom one map and the other follows.
 *
 * Period: the latest run (24 hours back to 72 ahead; HRRR to its 48-hour cycle's reach), or one archived UTC day,
 * hourly. The address bar holds the day and the hour (?day=&t=), so a link reopens the same view.
 *
 * Level of detail: GFS's cells (about 1,900) are one file, drawn at every zoom. HRRR's 92,000 cells are cut into
 * tiles. At a wide view, where they are a pixel or two across, the page draws HRRR's wide file: one cell every 0.16
 * degree, each its own 3 km cell with an arrow, and no streamlines (they would need the cells between). From zoom 7
 * it fetches only the tiles in view, by HTTP range from one pack, and draws every cell.
 *
 * Data: the tile store (jobs: shelf_wind.py, tiles.py), served from its own host. wind-latest.json names the current
 * files and indexes HRRR's tiles; wind/days.json lists the archived days, each with its own index.json. Blobs: see
 * shelf-tiles.ts. Gust rides in value blobs with the same element order; GFS's also holds the static in_hrrr flag.
 */
import "./site.css";
import "./away-links";
import "./models-page.css";
import "./shelf-page.css";
import "./shelf-wind-page.css";
import { setPlayButton, timeTrack } from "@lhzn-io/timecharts/time-axis";
import "maplibre-gl/dist/maplibre-gl.css";
import maplibregl from "maplibre-gl";
import type { Feature, FeatureCollection } from "geojson";
import { BASEMAP_STYLES } from "./basemap";
import { smoothLink, Streamlets, type FlowMesh } from "./streamlets";
import { gunzip, parse, parseValues, tileBounds, type Cells, type Vals } from "./shelf-tiles";

const TILES = import.meta.env.DEV ? "/tiles/shelf/v1/" : "https://tiles.lhzn.blue/shelf/v1/";
const $ = (id: string) => document.getElementById(id)!;
const MS_TO_KT = 1.943844;
const TZ = "America/New_York";
const STYLES = BASEMAP_STYLES;
type Theme = keyof typeof STYLES;
const ARROW = { light: "#1c2a48", dark: "#f4f1e8" };
const PLAY_MS = 700;
const OPEN_BOUNDS: [number, number, number, number] = [-71.654, 39.257, -68.864, 42.275]; // as the ocean models page: Cape Cod and Nantucket Shoals to the shelf break
const NATIVE_MIN_ZOOM = 7; // below this, HRRR's cells are a pixel or two: its wide file
const MAX_NATIVE = window.matchMedia("(pointer: coarse)").matches ? 25_000 : 50_000; // HRRR cells drawn at once
const CACHE_CELLS = 250_000; // HRRR tile cells kept in memory, oldest dropped first
const FETCHES = 6;
const DAYS_LISTED = 30; // archived days in the period menu, newest first
const theme = (): Theme => (document.documentElement.dataset.theme === "light" ? "light" : "dark");
const EMPTY: FeatureCollection = { type: "FeatureCollection", features: [] };
const NONE = 255;

// ---------- Data ----------

type Id = "hrrr" | "gfs";
/** One model's files and hours (jobs: shelf_wind.py). Paths are relative to the store's shelf/v1/. */
interface Model {
  source: string;
  run: string;
  times: string[]; // valid hours held, ISO UTC
  cycles?: [string, number][]; // per hour: the cycle ("2026-12-08T06Z") and lead it came from
  cells: number;
  wide: string; // HRRR: the wide view's cells; GFS: all its cells
  wide_gust?: string; // HRRR
  pack?: string; // HRRR: the tiles, one after another
  gust?: string; // HRRR: the gust tiles, same keys
  index?: Record<string, [number, number, number, number, number]>; // HRRR: tile -> offset, length, cells, gust offset, gust length
  wide_cells?: number;
  ts?: string; // GFS: gust per hour and the static in_hrrr flag
  in_hrrr?: number;
}
interface Index {
  generated_at?: string;
  day?: string;
  complete?: boolean;
  models: Partial<Record<Id, Model>>;
}
/** The files behind the frames: the latest run, or one archived day. */
interface Source {
  key: string;
  day: string | null;
  models: Partial<Record<Id, Model>>;
  step: Record<Id, Map<number, number>>; // epoch s -> the model's step
  wide: Partial<Record<Id, { c: Cells; v: Vals | null } | null>>;
  loading: Promise<void> | null;
}

async function loadRange(path: string, off: number, len: number): Promise<Uint8Array> {
  const r = await fetch(TILES + path, { headers: { Range: `bytes=${off}-${off + len - 1}` } });
  if (!r.ok) throw new Error(`tile: HTTP ${r.status}`);
  let buf = await r.arrayBuffer();
  if (r.status === 200) buf = buf.slice(off, off + len); // a server that ignored the range sent the whole pack
  return gunzip(buf);
}

async function loadWhole(path: string): Promise<Uint8Array> {
  const r = await fetch(TILES + path);
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return gunzip(await r.arrayBuffer());
}

async function getJson<T>(path: string): Promise<T | null> {
  try {
    const r = await fetch(TILES + path, { cache: "no-cache" });
    return r.ok ? ((await r.json()) as T) : null;
  } catch {
    return null;
  }
}

function makeSource(key: string, day: string | null, idx: Index): Source {
  const step = { hrrr: new Map<number, number>(), gfs: new Map<number, number>() };
  for (const id of ["hrrr", "gfs"] as Id[]) idx.models[id]?.times.forEach((t, j) => step[id].set(Date.parse(t) / 1000, j));
  return { key, day, models: idx.models, step, wide: {}, loading: null };
}

/** The source's whole files: HRRR's wide view with its gust, GFS's cells with gust and in_hrrr. Fetched once. */
function ensureWide(src: Source): Promise<void> {
  src.loading ??= Promise.all(
    (["hrrr", "gfs"] as Id[]).map(async (id) => {
      const m = src.models[id];
      if (!m) return void (src.wide[id] = null);
      const vpath = id === "hrrr" ? m.wide_gust : m.ts;
      try {
        const [c, v] = await Promise.all([loadWhole(m.wide).then(parse), vpath ? loadWhole(vpath).then(parseValues).catch(() => null) : null]);
        src.wide[id] = { c, v: v && v.m === c.m ? v : null };
      } catch {
        src.wide[id] = null;
      }
    }),
  ).then(() => undefined);
  return src.loading;
}

// ---------- Color ----------

/** Wind in kt on the Sound's wind scale (models-page.ts): pale lavender to deep violet on the light basemap, the
 * reverse on the dark one, so the strongest wind is always the most visible. The shelf's scale runs on to 50 kt (storm
 * force), with the same stops below 35 kt. */
const LAVENDER: Record<Theme, [number, string][]> = {
  light: [[0, "#f1edf8"], [6, "#d9cdee"], [12, "#b7a2dd"], [18, "#9070c6"], [25, "#6a47a8"], [35, "#3f2477"], [50, "#1f0f42"]],
  dark: [[0, "#2b2440"], [6, "#3f3366"], [12, "#5d4a92"], [18, "#8167bd"], [25, "#a990dd"], [35, "#d6c7f5"], [50, "#f6f1ff"]],
};
const TOP = 50;
function hexRgb(h: string): number[] {
  const s = h.replace("#", "");
  return [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16));
}
function mix(a: string, b: string, t: number): string {
  const [x, y] = [hexRgb(a), hexRgb(b)];
  const k = Math.max(0, Math.min(1, t));
  return "#" + x.map((v, i) => Math.round(v + (y[i] - v) * k).toString(16).padStart(2, "0")).join("");
}
function windColor(kt: number): string {
  const stops = LAVENDER[theme()];
  const k = Math.max(0, Math.min(TOP, kt));
  for (let i = 1; i < stops.length; i++) {
    const [a, ca] = stops[i - 1];
    const [b, cb] = stops[i];
    if (k <= b) return mix(ca, cb, (k - a) / (b - a));
  }
  return stops[stops.length - 1][1];
}

// ---------- Formatting ----------

const fmtEastern = new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric" });
const fmtEasternHour = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric" });
const fmtUtcDay = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", year: "numeric" });
const fmtCycle = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });
const fmtDayItem = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", year: "numeric" });
const fmtUtc = (d: Date) => `${String(d.getUTCHours()).padStart(2, "0")} UTC`;
const nf = new Intl.NumberFormat("en-US");
const cycleMs = (c: string) => Date.parse(c.replace(/^(\d{4}-\d\d-\d\d)T(\d\d)Z$/, "$1T$2:00:00Z"));
const COMPASS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
const compass = (deg: number) => COMPASS[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];

// ---------- State ----------

interface FlowGrid {
  mesh: FlowMesh;
  blob: Int32Array;
  elem: Int32Array;
}
interface Panel {
  id: Id;
  label: string;
  unit: string; // what its cells are called in the caption
  box: HTMLElement;
  cap: HTMLElement;
  map: maplibregl.Map | null;
  flow: Streamlets | null;
  flowOf: Cells[];
  flowMesh: FlowGrid | null;
  inView: number; // GFS: cells whose centers are in view
}
type Field = "speed" | "gust";
type Layer = "color" | "lines" | "arrows" | "grid" | "edge";
const LAYERS: Layer[] = ["color", "lines", "arrows", "grid", "edge"];
const DEFAULT_LAYERS: Layer[] = ["color", "lines", "grid", "edge"];
const LAYER_IDS: Record<Layer, string[]> = { color: [], lines: [], arrows: [], grid: ["cell-lines"], edge: ["edge"] }; // color: applyLayers

const panels: Panel[] = [];
let src: Source | null = null;
let latest: Index | null = null;
let days: Record<string, boolean> = {};
let frames: number[] = []; // epoch s, hourly
let frame = 0;
let field: Field = new URLSearchParams(location.search).get("field") === "gust" ? "gust" : "speed";
let shown = new Set<Layer>(DEFAULT_LAYERS);
let syncing = false;
let lod: "wide" | "native" = "wide";
let tooMany = false;
let inViewKeys: string[] = [];
const tileCache = new Map<string, { c: Cells; v: Vals | null }>(); // "<source>|<tile>"
const pending = new Map<string, Promise<void>>();
let userTime = false;
let track: { redraw: () => void } | null = null;
const tileKey = (s: Source, key: string) => `${s.key}|${key}`;

// ---------- Cells ----------

/** The blobs a panel draws: GFS's file; HRRR's tiles in view once loaded, else its wide file. */
function drawn(p: Panel): { c: Cells; v: Vals | null }[] {
  if (!src) return [];
  const whole = src.wide[p.id] ? [src.wide[p.id]!] : [];
  if (p.id === "gfs" || lod === "wide") return whole;
  const s = src;
  const loaded = inViewKeys.map((k) => tileCache.get(tileKey(s, k))).filter((x): x is { c: Cells; v: Vals | null } => !!x);
  return loaded.length ? loaded : whole;
}
const nativeNow = (p: Panel) => {
  const s = src;
  return !!s && p.id === "hrrr" && lod === "native" && inViewKeys.some((k) => tileCache.has(tileKey(s, k)));
};

/** The panel's step at the current frame, or -1 where its model has no hour. */
function stepOf(p: Panel): number {
  if (!src || !frames.length) return -1;
  return src.step[p.id].get(frames[frame]) ?? -1;
}

function ringOf(c: Cells, i: number): [number, number][] {
  const ring: [number, number][] = [];
  for (let t = 0; t < c.verts; t++) {
    const nd = c.elems[i * c.verts + t];
    ring.push([c.nodes[2 * nd], c.nodes[2 * nd + 1]]);
  }
  ring.push(ring[0]);
  return ring;
}

/** One value from a value blob's field at step j (NaN where there is none). */
function valueAt(v: Vals | null, name: string, j: number, i: number): number {
  const f = v?.f[name];
  if (!f || j >= v!.steps) return NaN;
  const q = f.q[j * v!.m + i];
  return q === NONE ? NaN : f.offset + q * f.scale;
}

/** The panel's cells and arrows at the current frame: color by speed or gust, kt; empty where its model has no hour. */
function features(p: Panel): { cells: FeatureCollection; arrows: FeatureCollection } {
  const j = stepOf(p);
  if (j < 0) return { cells: EMPTY, arrows: EMPTY };
  const cells: Feature[] = [];
  const arrows: Feature[] = [];
  for (const { c, v } of drawn(p)) {
    if (j >= c.steps) continue;
    const inside = v?.s.in_hrrr;
    const base = j * 2 * c.m;
    for (let i = 0; i < c.m; i++) {
      const u = (c.q[base + i] * c.k) / 100;
      const w = (c.q[base + c.m + i] * c.k) / 100;
      const kt = Math.hypot(u, w) * MS_TO_KT;
      const g = valueAt(v, "gust", j, i) * MS_TO_KT;
      if (field === "gust" && !Number.isFinite(g)) continue; // no gust for this cell: nothing drawn rather than the wind
      const dir = ((Math.atan2(u, w) * 180) / Math.PI + 360) % 360;
      const out = inside ? (inside.q[i] !== 65535 && inside.offset + inside.q[i] * inside.scale < 0.5 ? 1 : 0) : 0;
      cells.push({
        type: "Feature",
        properties: { c: windColor(field === "gust" ? g : kt), kt, g: Number.isFinite(g) ? g : null, d: dir, o: out },
        geometry: { type: "Polygon", coordinates: [ringOf(c, i)] },
      });
      if (kt >= 0.5) arrows.push({ type: "Feature", properties: { dir, kt, lvl: c.levels[i] }, geometry: { type: "Point", coordinates: [c.cx[i], c.cy[i]] } });
    }
  }
  return { cells: { type: "FeatureCollection", features: cells }, arrows: { type: "FeatureCollection", features: arrows } };
}

// ---------- Streamlines ----------

/** The blobs a panel's streamlines are traced through: its model's own contiguous cells. HRRR's wide file holds one
 * cell in about 25, with gaps between, so it gets none (arrows stand in, see arrowsInstead). */
function flowBlobs(p: Panel): Cells[] {
  if (!shown.has("lines") || (p.id === "hrrr" && !nativeNow(p))) return [];
  return drawn(p).map((x) => x.c);
}
const arrowsInstead = (p: Panel) => p.id === "hrrr" && shown.has("lines") && !nativeNow(p);

/** The blobs' cells as triangles (a quad as two), nodes shared across tile seams, and each triangle's blob and cell. */
function flowGrid(blobs: Cells[]): FlowGrid {
  const nodes: [number, number][] = [];
  const at = new Map<string, number>();
  const triangles: [number, number, number][] = [];
  const blob: number[] = [];
  const elem: number[] = [];
  blobs.forEach((c, b) => {
    const id = new Int32Array(c.nodes.length / 2);
    for (let n = 0; n < id.length; n++) {
      // Tiles cut from one grid repeat their seam nodes with the same float32 values: one node, so lines run on.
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
      if (a === b2 || b2 === d || a === d) return;
      triangles.push([a, b2, d]);
      blob.push(b);
      elem.push(i);
    };
    for (let i = 0; i < c.m; i++) {
      const v = (t: number) => id[c.elems[i * c.verts + t]];
      tri(v(0), v(1), v(2), i);
      if (c.verts === 4) tri(v(0), v(2), v(3), i);
    }
  });
  return { mesh: { nodes, triangles }, blob: Int32Array.from(blob), elem: Int32Array.from(elem) };
}

/** The streamlines' marks move by default ("anim=0" in the link stops them), unless the reader asks for reduced motion. */
let animate = ((): boolean => {
  const a = new URLSearchParams(location.search).get("anim");
  if (a === "0" || a === "1") return a === "1";
  try {
    return !matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return true;
  }
})();

/** Lines smoothed between cells ("lines=smooth"); by default each follows its own cell's value. */
let smooth = smoothLink();

/** Wind lines as on the Sound's wind models page: light with a dark rim (dark on the dark theme), so wind never reads
 * as the currents' ink. */
function styleFlow(p: Panel): void {
  const light = theme() === "light";
  p.flow?.setStyle(light ? "#ffffff" : "#0b1424", light ? "#1c2a48" : "#f4f1e8", 0.55);
}

function drawFlow(p: Panel): void {
  if (p.map?.getLayer("arrows")) p.map.setLayoutProperty("arrows", "visibility", shown.has("arrows") || arrowsInstead(p) ? "visible" : "none");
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
    p.flow = new Streamlets(p.map!, p.flowMesh.mesh, { floor: 0.5, crossS: 2 }); // m/s, the Sound's wind settings
    styleFlow(p);
    p.flow.setRaw(!smooth);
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
      u[t] = v[t] = NaN;
      continue;
    }
    u[t] = (c.q[j * 2 * c.m + i] * c.k) / 100;
    v[t] = (c.q[j * 2 * c.m + c.m + i] * c.k) / 100;
  }
  p.flow.setField(u, v);
}

// ---------- Maps ----------

/** An arrow pointing north, an SDF icon so its color follows the theme (as on the ocean models page). */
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
  if (!map.hasImage("wm-arrow")) map.addImage("wm-arrow", arrowImage(), { sdf: true });
  map.addSource("cells", { type: "geojson", data: data.cells, tolerance: 0 });
  map.addSource("arrows", { type: "geojson", data: data.arrows });
  // Over the basemap's land, water and roads but under its labels.
  const layers = map.getStyle().layers;
  let last = -1;
  layers.forEach((l, i) => {
    if (l.type !== "symbol") last = i;
  });
  const before = layers.slice(last + 1).find((l) => l.type === "symbol")?.id;
  const light = theme() === "light";
  const ink = light ? "#1c2a48" : "#ffffff";
  map.addLayer({ id: "cells", type: "fill", source: "cells", paint: { "fill-color": ["get", "c"], "fill-opacity": light ? 0.7 : 0.6, "fill-antialias": false } }, before);
  map.addLayer(
    {
      id: "cell-lines",
      type: "line",
      source: "cells",
      // Outlines come in as the map zooms: HRRR's cells are a few pixels wide at the opening view.
      paint: { "line-color": ink, "line-opacity": ["interpolate", ["linear"], ["zoom"], 6, p.id === "gfs" ? 0.12 : 0, 8, p.id === "gfs" ? 0.25 : 0.1, 10, 0.22], "line-width": 0.5 },
    },
    before,
  );
  // GFS: the cells whose centers HRRR's grid does not cover (the Scotian Shelf and the farthest offshore water).
  map.addLayer(
    { id: "edge", type: "line", source: "cells", filter: ["==", ["get", "o"], 1], paint: { "line-color": ink, "line-opacity": 0.6, "line-width": 0.8, "line-dasharray": [2, 2] } },
    before,
  );
  map.addLayer(
    {
      id: "arrows",
      type: "symbol",
      source: "arrows",
      layout: {
        "icon-image": "wm-arrow",
        "icon-rotate": ["get", "dir"],
        "icon-rotation-alignment": "map",
        "icon-size": ["interpolate", ["linear"], ["get", "kt"], 0, 0.4, 35, 0.7],
        "icon-allow-overlap": false,
        "icon-padding": 1,
        "symbol-sort-key": ["get", "lvl"],
      },
      paint: { "icon-color": ARROW[theme()], "icon-opacity": 0.7 },
    },
    before,
  );
  applyLayers(map);
  styleFlow(p);
  drawFlow(p);
}

/** Each layer on or off. The color goes transparent rather than hidden, so the readout still finds the cells. */
function applyLayers(map: maplibregl.Map): void {
  for (const l of LAYERS) for (const id of LAYER_IDS[l]) if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", shown.has(l) ? "visible" : "none");
  if (map.getLayer("cells")) map.setPaintProperty("cells", "fill-opacity", shown.has("color") ? (theme() === "light" ? 0.7 : 0.6) : 0);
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

function makeMap(p: Panel): void {
  const box = p.box;
  const map = new maplibregl.Map({
    container: box,
    style: STYLES[theme()],
    bounds: OPEN_BOUNDS,
    fitBoundsOptions: { padding: 4 },
    attributionControl: { compact: true },
    cooperativeGestures: !window.matchMedia("(pointer: fine)").matches,
    dragRotate: false,
    pitchWithRotate: false,
  });
  p.map = map;
  // The opening view keeps HRRR's own cells in a narrow panel too: no farther out than they are drawn.
  if (map.getZoom() < NATIVE_MIN_ZOOM) map.setZoom(NATIVE_MIN_ZOOM);
  map.touchZoomRotate.disableRotation();
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
  const collapse = () => box.querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show");
  map.once("load", collapse);
  map.once("idle", collapse);
  map.on("style.load", () => addLayers(p)); // a theme switch drops custom layers: add them back at the current frame
  map.on("move", () => sync(map));
  map.on("mousemove", (e) => readout(e.lngLat));
  map.on("click", (e) => readout(e.lngLat));
  map.getCanvasContainer().addEventListener("mouseleave", () => readout(null));
  map.on("moveend", () => {
    if (p.id === "hrrr") void updateLod();
    else countGfs();
  });
  if (p.id === "hrrr") map.once("idle", () => void updateLod());
  else map.once("idle", countGfs);
  new ResizeObserver(() => map.resize()).observe(box);
}

// ---------- Level of detail ----------

const tileBox = new Map<string, [number, number, number, number]>();
/** The tiles touching the view, and about how many of their cells are in it. */
function inView(map: maplibregl.Map, index: Record<string, [number, number, number, number, number]>): { keys: string[]; count: number } {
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

function remember(key: string, x: { c: Cells; v: Vals | null }): void {
  tileCache.set(key, x);
  let total = 0;
  for (const v of tileCache.values()) total += v.c.m;
  const s = src;
  const keep = new Set(s ? inViewKeys.map((k) => tileKey(s, k)) : []);
  for (const [k, v] of tileCache) {
    if (total <= CACHE_CELLS) break;
    if (keep.has(k)) continue;
    tileCache.delete(k);
    total -= v.c.m;
  }
}

let lodRun = 0;
/** After a move or a change of source: pick HRRR's level of detail and fetch the tiles in view it lacks. */
async function updateLod(): Promise<void> {
  const p = panels.find((x) => x.id === "hrrr");
  const s = src;
  const m = s?.models.hrrr;
  if (!p?.map || !s || !m?.index || !m.pack) return;
  const run = ++lodRun;
  const { keys, count } = p.map.getZoom() >= NATIVE_MIN_ZOOM ? inView(p.map, m.index) : { keys: [], count: 0 };
  tooMany = keys.length > 0 && count > MAX_NATIVE;
  lod = keys.length && !tooMany ? "native" : "wide";
  inViewKeys = lod === "native" ? keys : [];
  drawPanel(p);
  if (lod !== "native") return;
  const missing = keys.filter((k) => !tileCache.has(tileKey(s, k)));
  let i = 0;
  const worker = async () => {
    while (i < missing.length && run === lodRun) {
      const key = missing[i++];
      const ck = tileKey(s, key);
      const [off, len, , goff, glen] = m.index![key];
      let job = pending.get(ck);
      if (!job) {
        job = Promise.all([loadRange(m.pack!, off, len).then(parse), m.gust ? loadRange(m.gust, goff, glen).then(parseValues).catch(() => null) : null])
          .then(([c, v]) => remember(ck, { c, v: v && v.m === c.m ? v : null }))
          .finally(() => pending.delete(ck));
        pending.set(ck, job);
      }
      try {
        await job;
      } catch {
        /* a tile that fails stays in the wide view; the next move tries again */
      }
    }
  };
  await Promise.all(Array.from({ length: FETCHES }, worker));
  if (run === lodRun && src === s) drawPanel(p);
}

/** GFS's cells whose centers are in view, for its caption. */
function countGfs(): void {
  const p = panels.find((x) => x.id === "gfs");
  const c = src?.wide.gfs?.c;
  if (!p?.map || !c) return;
  const b = p.map.getBounds();
  const [w, s, e, n] = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
  let k = 0;
  for (let i = 0; i < c.m; i++) if (c.cx[i] >= w && c.cx[i] <= e && c.cy[i] >= s && c.cy[i] <= n) k++;
  if (k !== p.inView) {
    p.inView = k;
    p.cap.innerHTML = caption(p);
  }
}

// ---------- Frames ----------

/** The cycle and lead of the panel's hour, as "cycle Mon Dec 8 06 UTC, +5 h". */
function cycleText(p: Panel, j: number): string {
  const cl = src?.models[p.id]?.cycles?.[j];
  if (!cl) return "";
  const t = new Date(cycleMs(cl[0]));
  return `cycle ${fmtCycle.format(t)} ${fmtUtc(t)}, +${cl[1]} h`;
}

/** One phrase per panel: its cells and how many are in view, and the cycle the hour came from; or why there are none. */
function caption(p: Panel): string {
  const m = src?.models[p.id];
  let sub: string;
  const j = stepOf(p);
  if (!src) sub = "no data";
  else if (!m) sub = `no data for this ${src.day ? "day" : "run"}`;
  else if (j < 0) {
    const end = Date.parse(m.times.at(-1) ?? "") / 1000;
    sub = !src.day && frames[frame] > end ? `forecast ends ${fmtEastern.format(new Date(end * 1000))} Eastern` : "no data for this hour";
  } else if (field === "gust" && !(src.wide[p.id]?.v?.f.gust)) sub = "no gust for this hour";
  else {
    let cells: string;
    if (p.id === "gfs") cells = `${p.unit}, ${nf.format(p.inView >= 0 ? p.inView : m.cells)} in view`;
    else if (nativeNow(p)) {
      const s = src;
      const n = inViewKeys.reduce((t, k) => t + (tileCache.get(tileKey(s, k))?.c.m ?? 0), 0);
      cells = `${p.unit}, ${nf.format(n)} in view${inViewKeys.some((k) => !tileCache.has(tileKey(s, k))) ? "; loading" : ""}`;
    } else if (lod === "native") cells = "one cell in 25; loading every cell";
    else cells = `one cell in 25${arrowsInstead(p) ? ", arrows" : ""}; zoom in${tooMany ? " further" : ""} for every cell`;
    sub = `${cells}; ${cycleText(p, j)}`;
  }
  return `<span class="cap-label">${p.label}</span><span class="cap-sub">${sub}</span>`;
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
  drawFlow(p);
}

/** The forecast in Eastern time with the hours from now; an archived day, a UTC day, in UTC first. */
function timeLabel(): void {
  const t = new Date(frames[frame] * 1000);
  if (src?.day) {
    $("tlabel").innerHTML = `<b>${fmtUtcDay.format(t)}, ${fmtUtc(t)}</b> (${fmtEasternHour.format(t)} Eastern)`;
    return;
  }
  const ahead = Math.round(frames[frame] / 3600 - Math.floor(Date.now() / 3_600_000)); // hours from the current hour
  $("tlabel").innerHTML = `<b>${fmtEastern.format(t)} Eastern</b> (${fmtUtc(t)}, ${ahead === 0 ? "now" : `${ahead > 0 ? "+" : ""}${ahead} h`})`;
}

function setFrame(i: number): void {
  if (!frames.length) return;
  frame = Math.max(0, Math.min(frames.length - 1, i));
  ($("slider") as HTMLInputElement).value = String(frame);
  ($("step-back") as HTMLButtonElement).disabled = frame === 0;
  ($("step-fwd") as HTMLButtonElement).disabled = frame === frames.length - 1;
  timeLabel();
  for (const p of panels) drawPanel(p);
  if (lastAt) readout(lastAt);
}

let timer = 0;
function setPlaying(on: boolean): void {
  window.clearInterval(timer);
  setPlayButton($("play"), on);
  if (on && frames.length) {
    userTime = true;
    timer = window.setInterval(() => setFrame((frame + 1) % frames.length), PLAY_MS);
  } else writeUrl();
}

function step(by: number): void {
  setPlaying(false);
  userTime = true;
  setFrame(frame + by);
  writeUrl();
}

// ---------- Address ----------

const pad2 = (n: number) => String(n).padStart(2, "0");
const hourParam = (t: number) => {
  const d = new Date(t * 1000);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}`;
};
function readHour(s: string | null): number | null {
  const m = s && /^(\d{4}-\d\d-\d\d)T(\d\d)$/.exec(s);
  if (!m) return null;
  const t = Date.parse(`${m[1]}T${m[2]}:00:00Z`);
  return Number.isFinite(t) ? t / 1000 : null;
}
const isDay = (s: string | null): s is string => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(`${s}T00:00:00Z`));

function writeUrl(): void {
  const u = new URL(location.href);
  if (src?.day) u.searchParams.set("day", src.day);
  else u.searchParams.delete("day");
  if (userTime && frames.length) u.searchParams.set("t", hourParam(frames[frame]));
  else u.searchParams.delete("t");
  if (field === "gust") u.searchParams.set("field", "gust");
  else u.searchParams.delete("field");
  history.replaceState(null, "", u);
}

// ---------- Periods ----------

/** Show a source: its frames (both models' hours, hourly), its files, then the hour asked for or the one nearest now. */
async function show(s: Source, t: number | null): Promise<void> {
  setPlaying(false);
  const all = new Set<number>();
  for (const id of ["hrrr", "gfs"] as Id[]) for (const x of s.step[id].keys()) all.add(x);
  frames = [...all].sort((a, b) => a - b);
  src = s;
  lod = "wide";
  inViewKeys = [];
  for (const p of panels) p.inView = -1;
  ($("slider") as HTMLInputElement).max = String(Math.max(0, frames.length - 1));
  track?.redraw();
  ($("period") as HTMLSelectElement).value = s.day ?? "latest";
  await ensureWide(s);
  if (src !== s) return;
  const want = t ?? (s.day ? frames[0] : Math.floor(Date.now() / 3_600_000) * 3600);
  let best = 0;
  frames.forEach((x, k) => {
    if (Math.abs(x - want) < Math.abs(frames[best] - want)) best = k;
  });
  setFrame(best);
  countGfs();
  void updateLod();
  writeUrl();
}

async function showDay(day: string, t: number | null = null): Promise<boolean> {
  const idx = await getJson<Index>(`wind/days/${day}/index.json`);
  if (!idx?.models || !Object.keys(idx.models).length) return false;
  await show(makeSource(day, day, idx), t);
  return true;
}

function wirePeriod(): void {
  const sel = $("period") as HTMLSelectElement;
  const list = Object.keys(days).sort().reverse().slice(0, DAYS_LISTED);
  sel.innerHTML =
    `<option value="latest">Latest forecast</option>` +
    list.map((d) => `<option value="${d}">${fmtDayItem.format(new Date(`${d}T12:00:00Z`))}${days[d] ? "" : " (partial)"}</option>`).join("");
  sel.addEventListener("change", async () => {
    userTime = false;
    if (sel.value === "latest") {
      if (latest) await show(makeSource("latest", null, latest), null);
    } else if (!(await showDay(sel.value))) {
      sel.value = src?.day ?? "latest";
    }
  });
}

// ---------- Readout ----------

let lastAt: maplibregl.LngLat | null = null;
/** Each panel's value at one place (the maps follow each other, so a point projects into each). */
function readout(at: maplibregl.LngLat | null): void {
  lastAt = at;
  const el = $("readout");
  if (!at) {
    el.textContent = "Point at the map for each model's wind there.";
    return;
  }
  const parts: string[] = [];
  for (const p of panels) {
    if (!p.map || !p.map.getLayer("cells")) continue;
    const hit = p.map.queryRenderedFeatures(p.map.project(at), { layers: ["cells"] })[0];
    const q = hit?.properties as { kt?: number; g?: number | null; d?: number } | undefined;
    if (!q || q.kt == null) {
      parts.push(`<b>${p.label}</b> none`);
      continue;
    }
    const gust = q.g != null && Number.isFinite(Number(q.g)) ? `, gust ${Number(q.g).toFixed(0)} kt` : "";
    parts.push(`<b>${p.label}</b> ${Number(q.kt).toFixed(0)} kt toward ${compass(Number(q.d))}${gust}`);
  }
  const lat = `${Math.abs(at.lat).toFixed(3)}° ${at.lat >= 0 ? "N" : "S"}`;
  const lon = `${Math.abs(at.lng).toFixed(3)}° ${at.lng >= 0 ? "E" : "W"}`;
  el.innerHTML = `${lat} ${lon}: ${parts.join(" · ")}`;
}

// ---------- Controls ----------

function legend(): void {
  const steps = [0, 5, 10, 15, 20, 25, 35, 50];
  $("key").innerHTML =
    `<span>${field === "gust" ? "surface gust" : "wind at 10 m"}, kt:</span>` +
    steps.map((v) => `<span><i class="sq" style="background:${windColor(v)}"></i>${v === TOP ? `${v}+` : v}</span>`).join("") +
    `<span class="wm-edge-key" title="GFS cells whose centers HRRR's grid does not cover"><i class="wm-dash"></i>outside HRRR</span>`;
  $("key").classList.toggle("sh-off", !shown.has("color"));
}

function wireField(): void {
  const sel = $("field") as HTMLSelectElement;
  sel.value = field;
  sel.addEventListener("change", () => {
    field = sel.value === "gust" ? "gust" : "speed";
    legend();
    writeUrl();
    for (const p of panels) drawPanel(p);
  });
}

function wireLayers(): void {
  const q = new URLSearchParams(location.search).get("show");
  if (q !== null) shown = new Set(q.split(",").filter((x): x is Layer => (LAYERS as string[]).includes(x)));
  const anim = $("anim") as HTMLInputElement;
  const animLabel = anim.closest("label")!;
  anim.checked = animate;
  const soft = $("smooth") as HTMLInputElement;
  soft.checked = smooth;
  const sync = () => {
    for (const l of [animLabel, soft.closest("label")!]) l.classList.toggle("sh-off", !shown.has("lines"));
  };
  for (const box of $("layers").querySelectorAll<HTMLInputElement>("input[value]")) {
    const l = box.value as Layer;
    box.checked = shown.has(l);
    box.addEventListener("change", () => {
      if (box.checked) shown.add(l);
      else shown.delete(l);
      sync();
      legend();
      const u = new URL(location.href);
      const same = shown.size === DEFAULT_LAYERS.length && DEFAULT_LAYERS.every((x) => shown.has(x));
      if (same) u.searchParams.delete("show");
      else u.searchParams.set("show", LAYERS.filter((x) => shown.has(x)).join(","));
      history.replaceState(null, "", u);
      for (const p of panels) {
        if (p.map) applyLayers(p.map);
        drawFlow(p);
        p.cap.innerHTML = caption(p);
      }
    });
  }
  anim.addEventListener("change", () => {
    animate = anim.checked;
    for (const p of panels) p.flow?.setAnimate(animate);
    const u = new URL(location.href);
    if (animate) u.searchParams.delete("anim");
    else u.searchParams.set("anim", "0");
    history.replaceState(null, "", u);
  });
  soft.addEventListener("change", () => {
    smooth = soft.checked;
    for (const p of panels) p.flow?.setRaw(!smooth);
    const u = new URL(location.href);
    if (smooth) u.searchParams.set("lines", "smooth");
    else u.searchParams.delete("lines");
    history.replaceState(null, "", u);
  });
  sync();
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
      /* private mode: the choice lasts for this page only */
    }
    label();
    redraw();
  });
}

// ---------- Page ----------

const PANELS: [Id, string, string][] = [
  ["hrrr", "HRRR", "3 km cells"],
  ["gfs", "GFS", "0.25° cells"],
];

function failed(text: string): void {
  const e = $("load-error");
  e.hidden = false;
  e.textContent = text;
  $("controls").hidden = true;
}

async function main(): Promise<void> {
  wireTheme(() => {
    for (const p of panels) {
      p.flow?.destroy();
      p.flow = null;
      p.flowOf = [];
      p.map?.setStyle(STYLES[theme()]);
    }
    legend();
  });
  const about = $("about-dialog") as HTMLDialogElement;
  $("wm-info").addEventListener("click", () => about.showModal());
  $("about-close").addEventListener("click", () => about.close());
  wireField();
  wireLayers();
  legend();
  readout(null);

  const gl = webglOk();
  const host = $("panels");
  for (const [id, label, unit] of PANELS) {
    const f = document.createElement("figure");
    f.className = "mg-panel";
    const cap = document.createElement("figcaption");
    const box = document.createElement("div");
    box.className = "mg-map sh-map";
    box.dataset.model = id;
    f.append(cap, box);
    host.append(f);
    const p: Panel = { id, label, unit, box, cap, map: null, flow: null, flowOf: [], flowMesh: null, inView: -1 };
    panels.push(p);
    cap.innerHTML = `<span class="cap-label">${label}</span><span class="cap-sub">${unit}</span>`;
    if (!gl) box.innerHTML = `<p class="mg-fallback">This map needs WebGL, which this browser has turned off.</p>`;
  }

  const [lat, dj] = await Promise.all([getJson<Index>("wind-latest.json"), getJson<{ days: Record<string, boolean> }>("wind/days.json")]);
  latest = lat?.models && Object.keys(lat.models).length ? lat : null;
  days = dj?.days ?? {};
  wirePeriod();
  const slider = $("slider") as HTMLInputElement;
  track = timeTrack(slider, (v) => frames[Math.round(v)] ?? NaN); // once: it wraps the slider; redrawn per period
  slider.addEventListener("input", () => {
    setPlaying(false);
    userTime = true;
    setFrame(Number(slider.value));
    writeUrl();
  });
  $("play").addEventListener("click", () => setPlaying($("play").getAttribute("aria-pressed") !== "true"));
  $("step-back").addEventListener("click", () => step(-1));
  $("step-fwd").addEventListener("click", () => step(1));
  setPlayButton($("play"), false);

  const q = new URLSearchParams(location.search);
  const t = readHour(q.get("t"));
  if (t !== null) userTime = true;
  const day = q.get("day");
  const opened = isDay(day) ? await showDay(day, t) : false;
  if (!opened) {
    if (!latest) return failed("The wind models load with the next update, every 6 hours.");
    await show(makeSource("latest", null, latest), t);
  }
  if (gl) for (const p of panels) makeMap(p);

  // Test hooks for the page's own browser checks, in development only.
  if (import.meta.env.DEV) {
    const w = window as unknown as Record<string, unknown>;
    w.__wmMaps = panels.map((p) => p.map);
    w.__wmState = () => ({ frame, frames: frames.length, lod, keys: inViewKeys.length, day: src?.day ?? null, captions: panels.map((p) => p.cap.textContent ?? "") });
    w.__wmCells = () => panels.map((p) => (p.map?.getSource("cells") as maplibregl.GeoJSONSource | undefined) ? features(p).cells.features.length : -1);
    w.__wmLines = () => panels.map((p) => !!p.flow);
    w.__wmReadout = (lng: number, lat: number) => {
      readout(new maplibregl.LngLat(lng, lat));
      return $("readout").textContent ?? "";
    };
  }
}

void main();
