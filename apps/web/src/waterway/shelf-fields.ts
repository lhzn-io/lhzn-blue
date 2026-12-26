/** The Northeast Shelf's map layers from the shelf tile store (the jobs' shelf.py, shelf_wind.py and shelf_waves.py), on each model's
 * own cells, as the engine's fields draw them (fields.ts):
 *
 * - Currents: DOPPIO's surface currents on its 7 km cells, the whole shelf in one blob. Each quadrilateral is drawn as
 *   two triangles carrying the cell's one value (the engine fills and traces triangles), with one arrow per cell.
 * - Wind: GFS's 10 m wind on its 0.25 degree cells near DOPPIO's water, the whole shelf in one blob. Each cell is drawn
 *   as its own quadrilateral; the streamlines run through triangles between the cell centers.
 * - SST: NASA JPL's MUR analysis on its 0.01 degree pixels over the shelf's box, the newest day, water only (the jobs'
 *   shelf_mur.py), as the engine's SST raster.
 * - Waves: GFS-Wave's significant height on its 0.16 degree cells near DOPPIO's water, drawn as the wind's cells, with
 *   the primary waves' direction of travel and mean period.
 *
 * Nothing is regridded: a value belongs to the model cell that holds it. NECOFS's currents (265,000 elements) and HRRR's
 * wind (92,000 cells) stay on the ocean-models and wind-models pages, which load them by tile. */
import type { CurrentsField, CurrentsMesh, RasterField, RasterHistory, WindField } from "../fields";
import { pointLevels } from "../dual-cells";
import { loadCells, loadShelfJson, loadValues, type ShelfCells } from "../shelf-blobs";

interface Latest {
  generated_at: string;
  models: { doppio?: { source: string; run: string; t0: string; step: number; steps: number; wide: string } };
}
/** A model on a regular lon-lat grid (wind-latest.json's GFS, waves-latest.json's GFS-Wave). */
interface GridModel { source: string; run: string; wide: string; ts?: string; times: string[]; cycles: [string, number][] }
interface WindLatest {
  generated_at: string;
  models: { gfs?: GridModel };
}
interface WavesLatest {
  generated_at: string;
  models: { gfswave?: GridModel };
}
type GridFrame = { valid_time: string; cycle: string; lead: number; u: Float32Array; v: Float32Array; tp?: Float32Array };
type GridField = { mesh: WindField["mesh"]; frames: GridFrame[]; meta: { generated_at: string; source: string; attribution: string } };

const NO_ARROW = 255; // an element that draws no arrow (the second triangle of a cell)

/** Each element's distinct nodes, in order (a triangle stored as four nodes repeats its last). */
function nodesOf(c: ShelfCells, i: number): number[] {
  const out: number[] = [];
  for (let t = 0; t < c.verts; t++) {
    const nd = c.elems[i * c.verts + t];
    if (!out.length || (nd !== out[out.length - 1] && nd !== out[0])) out.push(nd);
  }
  return out;
}

function centerOf(c: ShelfCells, ids: number[]): [number, number] {
  let x = 0;
  let y = 0;
  for (const nd of ids) {
    x += c.nodes[2 * nd];
    y += c.nodes[2 * nd + 1];
  }
  return [x / ids.length, y / ids.length];
}

/** DOPPIO's surface currents from the newest run in latest.json. */
export async function shelfCurrents(): Promise<{ mesh: CurrentsMesh; currents: CurrentsField }> {
  const latest = await loadShelfJson<Latest>("latest.json");
  const d = latest.models.doppio;
  if (!d) throw new Error("shelf latest.json: no DOPPIO entry");
  const c = await loadCells(d.wide);
  const nodes: [number, number][] = Array.from({ length: c.nodes.length / 2 }, (_, i) => [c.nodes[2 * i], c.nodes[2 * i + 1]]);
  const triangles: [number, number, number][] = [];
  const centres: [number, number][] = [];
  const level: number[] = [];
  const cellOf: number[] = [];
  let levels = 0;
  for (let i = 0; i < c.m; i++) {
    const ids = nodesOf(c, i);
    if (ids.length < 3) continue;
    const ctr = centerOf(c, ids);
    for (let t = 1; t + 1 < ids.length; t++) {
      triangles.push([ids[0], ids[t], ids[t + 1]]);
      centres.push(ctr);
      level.push(t === 1 ? c.levels[i] : NO_ARROW);
      cellOf.push(i);
    }
    if (c.levels[i] !== NO_ARROW) levels = Math.max(levels, c.levels[i] + 1);
  }
  const n = triangles.length;
  const steps = Math.min(c.steps, d.steps);
  const comp = (s: number, part: 0 | 1) => {
    const out = new Float32Array(n);
    const base = (2 * s + part) * c.m;
    for (let j = 0; j < n; j++) out[j] = c.q[base + cellOf[j]] * c.k;
    return out;
  };
  const idx = Array.from({ length: steps }, (_, s) => s);
  return {
    mesh: { nodes, triangles, centres, arrow_level: level, arrow_levels: levels, source: d.source, cell_km: 7 },
    currents: {
      t0: d.t0,
      step: d.step,
      steps,
      step_cms: c.k,
      u: idx.map((s) => comp(s, 0)),
      v: idx.map((s) => comp(s, 1)),
      label: "DOPPIO",
      source: d.source,
      layer: "surface",
      generated_at: latest.generated_at,
    },
  };
}

/** Triangles between the centers of cells on a regular lon-lat grid: two per square of four neighbors, one where a
 * square lacks a cell, for the streamlines (the cells themselves are drawn as they are). */
function gridTriangles(lon: number[], lat: number[]): number[] {
  const step = (xs: number[]) => {
    const u = [...new Set(xs.map((x) => Math.round(x * 1000)))].sort((a, b) => a - b);
    let best = Infinity;
    for (let i = 1; i < u.length; i++) best = Math.min(best, u[i] - u[i - 1]);
    return Number.isFinite(best) ? best / 1000 : 1;
  };
  const dx = step(lon);
  const dy = step(lat);
  const x0 = Math.min(...lon);
  const y0 = Math.min(...lat);
  const at = new Map<string, number>();
  const ij = lon.map((x, k) => [Math.round((x - x0) / dx), Math.round((lat[k] - y0) / dy)]);
  ij.forEach(([i, j], k) => at.set(`${i},${j}`, k));
  const tri: number[] = [];
  for (const [i, j] of ij) {
    const a = at.get(`${i},${j}`)!;
    const b = at.get(`${i + 1},${j}`);
    const c = at.get(`${i},${j + 1}`);
    const d = at.get(`${i + 1},${j + 1}`);
    if (b != null && d != null) tri.push(a, b, d);
    if (c != null && d != null) tri.push(a, d, c);
    else if (b != null && c != null && d == null) tri.push(a, b, c);
  }
  return tri;
}

/** A grid model's cells and hours: east and north per cell (cm units in the blob, m/s or m here), and the period
 * where the model has one (waves). */
async function gridField(g: GridModel, generatedAt: string, attribution: string, cellKm: number): Promise<GridField> {
  const [c, vals] = await Promise.all([loadCells(g.wide), g.ts ? loadValues(g.ts) : Promise.resolve(null)]);
  const rings: [number, number][][] = [];
  const lon: number[] = [];
  const lat: number[] = [];
  for (let i = 0; i < c.m; i++) {
    const ids = nodesOf(c, i);
    const ring = ids.map((nd) => [c.nodes[2 * nd], c.nodes[2 * nd + 1]] as [number, number]);
    ring.push(ring[0]);
    rings.push(ring);
    const [x, y] = centerOf(c, ids);
    lon.push(x);
    lat.push(y);
  }
  const tp = vals?.m === c.m ? vals.f.tp : undefined;
  const steps = Math.min(c.steps, g.times.length);
  const frames = Array.from({ length: steps }, (_, s) => {
    const u = new Float32Array(c.m);
    const v = new Float32Array(c.m);
    for (let i = 0; i < c.m; i++) {
      u[i] = (c.q[2 * s * c.m + i] * c.k) / 100;
      v[i] = (c.q[(2 * s + 1) * c.m + i] * c.k) / 100;
    }
    const [cycle, lead] = g.cycles[s] ?? ["", NaN];
    // "2026-12-08T06Z" as the engine's frames name a cycle ("...T06:00Z"): the hour sits at characters 11 and 12.
    const f: GridFrame = { valid_time: g.times[s], cycle, lead, u, v };
    if (tp && s < vals!.steps) {
      const p = new Float32Array(c.m);
      for (let i = 0; i < c.m; i++) {
        const q = tp.q[s * c.m + i];
        p[i] = q === 255 ? NaN : tp.offset + q * tp.scale;
      }
      f.tp = p;
    }
    return f;
  });
  return {
    mesh: {
      nx: c.m, ny: 1, corner_lon: [], corner_lat: [], centre_lon: lon, centre_lat: lat, land: new Array<number>(c.m).fill(0),
      // One arrow per 0.5 degree at the widest zoom, every cell from the next level (the blob's levels are all 0 at these spacings).
      arrow_level: pointLevels(lon, lat, 0.5, 2), version: c.m, tri: gridTriangles(lon, lat), rings, cell_km: cellKm,
    },
    frames,
    meta: { generated_at: generatedAt, source: g.source, attribution },
  };
}

/** GFS's 10 m wind from the newest run in wind-latest.json: the cells, and each hour's east and north in m/s. */
export async function shelfWind(): Promise<GridField> {
  const wl = await loadShelfJson<WindLatest>("wind-latest.json");
  const g = wl.models.gfs;
  if (!g) throw new Error("shelf wind-latest.json: no GFS entry");
  return gridField(g, wl.generated_at, "NOAA GFS", 20);
}

/** GFS-Wave's waves from the newest run in waves-latest.json: the cells, and each hour's height along the direction of
 * travel (east and north, m) and the primary waves' mean period (s). */
export async function shelfWaves(): Promise<GridField> {
  const wl = await loadShelfJson<WavesLatest>("waves-latest.json");
  const g = wl.models.gfswave;
  if (!g) throw new Error("shelf waves-latest.json: no GFS-Wave entry");
  return gridField(g, wl.generated_at, "NOAA GFS-Wave", 12);
}

interface SstLatest {
  generated_at: string;
  day: string;
  file: string;
  grid: RasterField["grid"];
  window_days: number;
  units: string;
  products: string[];
  attribution: string;
  /** The days held, oldest first (YYYY-MM-DD). */
  days: string[];
  /** Each held day's lowest and highest temperature, deg C (absent before 2026-12-10). */
  extents?: Record<string, [number, number] | null>;
  /** Each revised day's file, named by MUR's revision in NASA's CMR; a day not listed is at sst/days/<day>/mur.bin
   * (absent before 2026-12-15). */
  files?: Record<string, string>;
}

let sstIndex: Promise<SstLatest> | null = null;
const sstLatest = () => (sstIndex ??= loadShelfJson<SstLatest>("sst-latest.json").catch((err) => ((sstIndex = null), Promise.reject(err))));

/** MUR's sea surface temperature from sst-latest.json: the newest day on MUR's own pixels, in the Sound's raster form
 * (values in steps of 0.01 deg C, each pixel's age in days at the run that wrote the day, as fields.raster gives it). */
export async function shelfSst(): Promise<RasterField> {
  const l = await sstLatest();
  return sstDay(l, l.file, l.generated_at);
}

/** A day's file as a raster; ``time`` the run that wrote it (the newest day, ages as that run measured them), or for a
 * past day its analysis time, 09:00 UTC, with each pixel's age measured from the day's newest pixel (the run that
 * wrote a past day may have run a day or more later, or for a backfill at the analysis itself). */
async function sstDay(l: SstLatest, file: string, time: string, fromDay = false): Promise<RasterField> {
  const v = await loadValues(file);
  const n = l.grid.nx * l.grid.ny;
  const sst = v.s.sst;
  const age = v.f.age;
  if (!sst || v.m !== n) throw new Error("shelf sst: the day's file does not match its grid");
  const values = new Array<number | null>(n);
  const ages = new Array<number | null>(n);
  for (let i = 0; i < n; i++) {
    const q = sst.q[i];
    values[i] = q === 65535 ? null : Math.round((sst.offset + q * sst.scale) / 0.01);
    const a = age ? age.q[i] : 255;
    ages[i] = a === 255 || !age ? null : Math.round((age.offset + a * age.scale) * 10) / 10;
  }
  if (fromDay) {
    let min = Infinity;
    for (const a of ages) if (a != null && a < min) min = a;
    if (Number.isFinite(min)) for (let i = 0; i < n; i++) if (ages[i] != null) ages[i] = Math.round((ages[i]! - min) * 10) / 10;
  }
  return { kind: "sst", units: l.units, scale: 0.01, time, window_days: l.window_days, grid: l.grid, values, age_days: ages, attribution: l.attribution, products: l.products };
}

/** The days kept, as a history the map reads a day at a time: the time bar's past days each load their own file
 * (0.4 MB) when shown, and the three last shown stay in memory. Null with only one day held. */
export async function shelfSstHistory(): Promise<RasterHistory | null> {
  const l = await sstLatest();
  const days = l.days ?? [];
  if (days.length < 2) return null;
  let lo = Infinity;
  let hi = -Infinity;
  for (const d of days) {
    const e = l.extents?.[d];
    if (!e) continue;
    lo = Math.min(lo, e[0]);
    hi = Math.max(hi, e[1]);
  }
  const kept = new Map<string, Promise<RasterField>>();
  const frame = (k: number): Promise<RasterField> => {
    const d = days[k];
    let p = kept.get(d);
    if (p) kept.delete(d);
    else
      p = d === l.day ? sstDay(l, l.file, l.generated_at) : sstDay(l, l.files?.[d] ?? `sst/days/${d.replaceAll("-", "")}/mur.bin`, `${d}T09:00:00Z`, true);
    kept.set(d, p);
    p.catch(() => kept.delete(d));
    while (kept.size > 3) kept.delete(kept.keys().next().value!);
    return p;
  };
  return {
    header: { kind: "sst", units: l.units, grid: l.grid, days, window_days: l.window_days, encoding: { low: 0, high: 0, log10: false, levels: 0 }, age: null, generated_at: l.generated_at, products: l.products, attribution: l.attribution },
    body: new Uint8Array(0),
    lazy: { frame, extent: lo <= hi ? [lo, hi] : null },
  };
}
