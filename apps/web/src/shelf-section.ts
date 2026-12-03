/**
 * A seabed section for the ocean-models page: a line through a point on the map, across the depth contours, with the
 * measured seabed and each model's own seabed along it, in a dialog. After a figure drawn for the lab's model work
 * (one section across the shelf break, a high-resolution survey against NECOFS's bed), here for any point on the shelf.
 *
 * - Line: LINE_KM long, centered on the point, along the survey's downslope direction (the 1 km grid's gradient over
 *   about 6 km), shallow water on the left; north to south where the bottom is flat. Sampled every STEP_M.
 * - Survey: NOAA NCEI's Coastal Relief Model on a 90 m grid inside a 3D box, else the DEM Global Mosaic (ETOPO 2022
 *   offshore) on a 1 km grid (scripts/build-shelf-relief.py).
 * - NECOFS: the model's depth at its nodes, interpolated linearly inside the triangle holding each sample (the jobs'
 *   shelf_pane.geometry_blob, the mesh the maps draw). Its sigma levels on request, from the depth (GOM7's depend on the
 *   node's depth alone; the file's table holds them within about 0.2 m).
 * - DOPPIO: its bed as the model sees it, continuous: each 7 km cell's depth at its center, the mean of the
 *   surrounding cells' depths at its corners (ROMS's psi points), linear in the four triangles between them
 *   (quadWeights). Its s-levels on request, from that depth (ROMS's depend on the depth alone; the jobs'
 *   shelf_pane.levels_file, geom/doppio-levels.json).
 * - The fill between a model's bed and the survey: blue where the model's bed is shallower, orange where deeper.
 * - Under the plot, per model: the median and 5 to 95% of model depth minus survey depth over the samples in water.
 *
 * Everything loads the first time a section opens and is kept for the next one. The 3D page draws its own section
 * from its box's files with sectionSvg and summary.
 */
import "./shelf-section.css";

export interface SecCells {
  m: number;
  verts: number;
  nodes: Float32Array;
  elems: Uint16Array | Uint32Array;
}
export interface SecVals {
  m: number;
  s: Record<string, { q: Uint16Array; offset: number; scale: number }>;
}
export interface SectionContext {
  tiles: string; // the tile store's shelf/v1/ base
  depth: number; // the maps' depth (m), drawn as a dashed line; 0 for the surface
  doppio: () => Promise<{ c: SecCells; v: SecVals | null } | null>; // DOPPIO's surface cells and their static depth
}

const LINE_KM = 60;
const STEP_M = 100;
const GRAD_CELLS = 3; // the 1 km grid's gradient over +-3 cells
const EARTH_M = 6371000;
const BOXES = [
  { key: "veatch", bbox: [-69.89, 39.66, -69.26, 40.14] },
  { key: "pioneer", bbox: [-71.4, 39.7, -70.2, 40.6] },
]; // as jobs shelf_pane.BOXES
const NODATA = -32768;
const D_EVERY = 4; // DOPPIO's levels drawn: every fourth
const W0 = 640; // the dialog's plot, px
const H0 = 300;
const PAD = { l: 50, r: 12, t: 22, b: 34 };

interface Grid {
  bounds: [number, number, number, number];
  nx: number;
  ny: number;
  scale: number;
  z: Int16Array;
  sources: string[];
}
interface Geometry {
  lonlat: Float32Array;
  h: Uint16Array;
  tri: Uint32Array;
  depths: number[];
  levels: number[][]; // per depth: the sigma levels, surface first
  bins: Bins;
}
interface Bins {
  x0: number;
  y0: number;
  cell: number;
  nx: number;
  ny: number;
  start: Int32Array;
  list: Int32Array;
}

const cache: Record<string, Promise<unknown> | undefined> = {};
const once = <T>(key: string, make: () => Promise<T>): Promise<T> => (cache[key] ??= make().catch((e) => {
  delete cache[key];
  throw e;
})) as Promise<T>;

async function gunzip(buf: ArrayBuffer): Promise<ArrayBuffer> {
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}
async function fetchBuf(url: string): Promise<ArrayBuffer> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.arrayBuffer();
}

function loadGrid(tiles: string, rel: string): Promise<Grid> {
  return once(rel, async () => {
    const [meta, buf] = await Promise.all([fetch(`${tiles}${rel}.json`).then((r) => r.json()), fetchBuf(`${tiles}${rel}.bin`).then(gunzip)]);
    return { bounds: meta.bounds, nx: meta.nx, ny: meta.ny, scale: meta.scale, z: new Int16Array(buf), sources: meta.sources ?? [] };
  });
}

/** A grid's elevation (m, positive up) at a point, bilinear; NaN outside it or at no data. */
function gridAt(g: Grid, lon: number, lat: number): number {
  const [w, s, e, n] = g.bounds;
  const x = ((lon - w) / (e - w)) * (g.nx - 1);
  const y = ((lat - s) / (n - s)) * (g.ny - 1);
  if (!(x >= 0 && y >= 0 && x <= g.nx - 1 && y <= g.ny - 1)) return NaN;
  const i = Math.min(g.nx - 2, Math.floor(x)), j = Math.min(g.ny - 2, Math.floor(y)), tx = x - i, ty = y - j;
  const at = (a: number, b: number) => {
    const v = g.z[b * g.nx + a];
    return v === NODATA ? NaN : v * g.scale;
  };
  return (1 - ty) * ((1 - tx) * at(i, j) + tx * at(i + 1, j)) + ty * ((1 - tx) * at(i, j + 1) + tx * at(i + 1, j + 1));
}

/** Point location: triangles (three node indices each) binned by their bounding boxes on a lon, lat grid. */
function binTriangles(lonlat: Float32Array, tri: ArrayLike<number>, n: number, cell: number): Bins {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < lonlat.length; i += 2) {
    x0 = Math.min(x0, lonlat[i]);
    x1 = Math.max(x1, lonlat[i]);
    y0 = Math.min(y0, lonlat[i + 1]);
    y1 = Math.max(y1, lonlat[i + 1]);
  }
  const nx = Math.max(1, Math.ceil((x1 - x0) / cell)), ny = Math.max(1, Math.ceil((y1 - y0) / cell));
  const span = (k: number) => {
    let a = Infinity, b = -Infinity, c = Infinity, d = -Infinity;
    for (let j = 0; j < 3; j++) {
      const p = tri[3 * k + j];
      a = Math.min(a, lonlat[2 * p]);
      b = Math.max(b, lonlat[2 * p]);
      c = Math.min(c, lonlat[2 * p + 1]);
      d = Math.max(d, lonlat[2 * p + 1]);
    }
    return [Math.floor((a - x0) / cell), Math.min(nx - 1, Math.floor((b - x0) / cell)), Math.floor((c - y0) / cell), Math.min(ny - 1, Math.floor((d - y0) / cell))];
  };
  const count = new Int32Array(nx * ny + 1);
  for (let k = 0; k < n; k++) {
    const [a, b, c, d] = span(k);
    for (let j = c; j <= d; j++) for (let i = a; i <= b; i++) count[j * nx + i + 1]++;
  }
  for (let q = 0; q < nx * ny; q++) count[q + 1] += count[q];
  const start = count.slice();
  const fill = count.slice();
  const list = new Int32Array(count[nx * ny]);
  for (let k = 0; k < n; k++) {
    const [a, b, c, d] = span(k);
    for (let j = c; j <= d; j++) for (let i = a; i <= b; i++) list[fill[j * nx + i]++] = k;
  }
  return { x0, y0, cell, nx, ny, start, list };
}

/** The triangle holding a point and its barycentric weights (in `w`), or -1. */
function locate(b: Bins, lonlat: Float32Array, tri: ArrayLike<number>, lon: number, lat: number, w: number[]): number {
  const i = Math.floor((lon - b.x0) / b.cell), j = Math.floor((lat - b.y0) / b.cell);
  if (i < 0 || j < 0 || i >= b.nx || j >= b.ny) return -1;
  const q0 = b.start[j * b.nx + i], q1 = b.start[j * b.nx + i + 1];
  for (let q = q0; q < q1; q++) {
    const k = b.list[q];
    const a = tri[3 * k], c = tri[3 * k + 1], d = tri[3 * k + 2];
    const ax = lonlat[2 * a], ay = lonlat[2 * a + 1];
    const bx = lonlat[2 * c] - ax, by = lonlat[2 * c + 1] - ay, cx = lonlat[2 * d] - ax, cy = lonlat[2 * d + 1] - ay;
    const det = bx * cy - cx * by;
    if (!det) continue;
    const px = lon - ax, py = lat - ay;
    const w1 = (px * cy - cx * py) / det, w2 = (bx * py - px * by) / det, w0 = 1 - w1 - w2;
    if (w0 >= -1e-9 && w1 >= -1e-9 && w2 >= -1e-9) {
      w[0] = w0;
      w[1] = w1;
      w[2] = w2;
      return k;
    }
  }
  return -1;
}

function loadGeometry(tiles: string): Promise<Geometry> {
  return once("geom", async () => {
    const raw = new Uint8Array(await gunzip(await fetchBuf(`${tiles}geom/necofs-h.bin`)));
    if (String.fromCharCode(...raw.subarray(0, 4)) !== "LHZG") throw new Error("not a geometry file");
    const n = new DataView(raw.buffer).getUint32(4, true);
    const head = JSON.parse(new TextDecoder().decode(raw.subarray(8, 8 + n)));
    let off = 8 + n;
    const take = (bytes: number) => raw.buffer.slice(off, (off += bytes));
    const lonlat = new Float32Array(take(head.nodes * 8));
    const h = new Uint16Array(take(head.nodes * 2));
    const tri = new Uint32Array(take(head.elements * 12));
    const sig = head.sigma_by_depth ?? { depths_m: [], levels: [] };
    return { lonlat, h, tri, depths: sig.depths_m, levels: sig.levels, bins: binTriangles(lonlat, tri, head.elements, 0.02) };
  });
}

interface Doppio {
  lonlat: Float32Array;
  tri: Uint32Array; // two per cell, cell c's are 2c and 2c + 1
  elems: ArrayLike<number>; // four corners per cell, in ring order
  cellH: Float32Array; // per cell, at its center
  cornerH: Float32Array; // per corner node: the mean of its water cells' depths
  bins: Bins;
}

/**
 * A point's weights in a cell drawn as four triangles about its center: its corners (ring order), then the center.
 * Null outside the cell. Works in any planar coordinates (east and north, or lon and lat over a 7 km cell).
 */
export function quadWeights(px: number, py: number, xs: ArrayLike<number>, ys: ArrayLike<number>): number[] | null {
  const cx = (xs[0] + xs[1] + xs[2] + xs[3]) / 4, cy = (ys[0] + ys[1] + ys[2] + ys[3]) / 4;
  for (let j = 0; j < 4; j++) {
    const a = j, b = (j + 1) & 3;
    const d = (ys[a] - ys[b]) * (cx - xs[b]) + (xs[b] - xs[a]) * (cy - ys[b]);
    if (!d) continue;
    const wC = ((ys[a] - ys[b]) * (px - xs[b]) + (xs[b] - xs[a]) * (py - ys[b])) / d;
    const wA = ((ys[b] - cy) * (px - xs[b]) + (cx - xs[b]) * (py - ys[b])) / d;
    const wB = 1 - wC - wA;
    if (wC >= -1e-6 && wA >= -1e-6 && wB >= -1e-6) {
      const w = [0, 0, 0, 0, wC];
      w[a] = wA;
      w[b] = wB;
      return w;
    }
  }
  return null;
}
/** Per corner node, the mean of a per-cell value over the cells that use it (ROMS's psi points from its rho points). */
export function cornerMeans(nNodes: number, cells: number, corner: (c: number, j: number) => number, val: (c: number) => number): Float32Array {
  const sum = new Float64Array(nNodes), cnt = new Float64Array(nNodes);
  for (let c = 0; c < cells; c++) {
    const v = val(c);
    if (!Number.isFinite(v)) continue;
    for (let j = 0; j < 4; j++) {
      const i = corner(c, j);
      sum[i] += v;
      cnt[i]++;
    }
  }
  return Float32Array.from(sum, (s, i) => (cnt[i] ? s / cnt[i] : NaN));
}
function loadDoppio(ctx: SectionContext): Promise<Doppio | null> {
  return once("doppio", async () => {
    const got = await ctx.doppio();
    const hq = got?.v?.s.h;
    if (!got || !hq || got.c.verts !== 4) return null;
    const { c } = got;
    const tri = new Uint32Array(c.m * 6);
    const cellH = new Float32Array(c.m);
    for (let i = 0; i < c.m; i++) {
      const e = (t: number) => c.elems[4 * i + t];
      tri.set([e(0), e(1), e(2), e(0), e(2), e(3)], 6 * i);
      const q = hq.q[i];
      cellH[i] = q === 65535 ? NaN : hq.offset + q * hq.scale;
    }
    const cornerH = cornerMeans(c.nodes.length / 2, c.m, (k, j) => c.elems[4 * k + j], (k) => cellH[k]);
    return { lonlat: c.nodes, tri, elems: c.elems, cellH, cornerH, bins: binTriangles(c.nodes, tri, c.m * 2, 0.1) };
  });
}

interface Levels {
  depths: number[];
  levels: number[][]; // per depth: the levels, surface first
}
function loadDoppioLevels(tiles: string): Promise<Levels | null> {
  return once("dlev", async () => {
    const r = await fetch(`${tiles}geom/doppio-levels.json`);
    if (!r.ok) return null;
    const j = await r.json();
    const sb = j.sigma_by_depth;
    return sb ? { depths: sb.depths_m, levels: sb.levels } : null;
  });
}

/** Levels (surface first) at a depth, interpolated in a file's table. */
function sigmaAt(g: Levels, h: number): number[] | null {
  const d = g.depths;
  if (!d.length || !Number.isFinite(h)) return null;
  if (h <= d[0]) return g.levels[0];
  if (h >= d[d.length - 1]) return g.levels[d.length - 1];
  let k = 1;
  while (d[k] < h) k++;
  const t = (h - d[k - 1]) / (d[k] - d[k - 1]);
  return g.levels[k].map((x, i) => g.levels[k - 1][i] + (x - g.levels[k - 1][i]) * t);
}

export interface Section {
  km: number[];
  survey: number[]; // elevation, m, positive up
  necofs: number[]; // model bed elevation (-h)
  doppio: number[];
  sigma: (number[] | null)[];
  sigmaD?: (number[] | null)[]; // DOPPIO's levels where the caller has them: every fourth of its 40 and the bed
  bearing: number;
  sources: string[];
  at: [number, number];
}

/** The line through a point, across the depth contours, and the three beds along it. */
async function build(ctx: SectionContext, lon: number, lat: number): Promise<Section> {
  const box = BOXES.find((b) => lon >= b.bbox[0] && lon <= b.bbox[2] && lat >= b.bbox[1] && lat <= b.bbox[3]);
  const [coarse, fine, geo, dop, dlev] = await Promise.all([
    loadGrid(ctx.tiles, "relief/shelf-1km"),
    box ? loadGrid(ctx.tiles, `relief/${box.key}-90m`).catch(() => null) : Promise.resolve(null),
    loadGeometry(ctx.tiles),
    loadDoppio(ctx).catch(() => null),
    loadDoppioLevels(ctx.tiles).catch(() => null),
  ]);
  const mx = EARTH_M * Math.cos((lat * Math.PI) / 180) * (Math.PI / 180); // m per degree east
  const my = EARTH_M * (Math.PI / 180);
  // Downslope: minus the survey's gradient on the 1 km grid.
  const dLon = ((coarse.bounds[2] - coarse.bounds[0]) / (coarse.nx - 1)) * GRAD_CELLS;
  const dLat = ((coarse.bounds[3] - coarse.bounds[1]) / (coarse.ny - 1)) * GRAD_CELLS;
  const gx = (gridAt(coarse, lon + dLon, lat) - gridAt(coarse, lon - dLon, lat)) / (2 * dLon * mx);
  const gy = (gridAt(coarse, lon, lat + dLat) - gridAt(coarse, lon, lat - dLat)) / (2 * dLat * my);
  let ux = -gx, uy = -gy;
  const len = Math.hypot(ux, uy);
  if (!Number.isFinite(len) || len < 1e-4) [ux, uy] = [0, -1];
  else [ux, uy] = [ux / len, uy / len];
  const bearing = (((Math.atan2(ux, uy) * 180) / Math.PI) + 360) % 360;
  const n = Math.round((LINE_KM * 1000) / STEP_M) + 1;
  const out: Section = { km: [], survey: [], necofs: [], doppio: [], sigma: [], sigmaD: dlev ? [] : undefined, bearing, sources: [], at: [lon, lat] };
  const w = [0, 0, 0];
  let usedFine = false;
  for (let i = 0; i < n; i++) {
    const s = -LINE_KM * 500 + i * STEP_M;
    const plon = lon + (ux * s) / mx, plat = lat + (uy * s) / my;
    out.km.push(i * (STEP_M / 1000));
    let z = fine ? gridAt(fine, plon, plat) : NaN;
    if (Number.isFinite(z)) usedFine = true;
    else z = gridAt(coarse, plon, plat);
    out.survey.push(z);
    const k = locate(geo.bins, geo.lonlat, geo.tri, plon, plat, w);
    let hN = NaN;
    if (k >= 0) {
      const hv = [0, 1, 2].map((j) => geo.h[geo.tri[3 * k + j]]);
      if (hv.every((x) => x !== 65535)) hN = (w[0] * hv[0] + w[1] * hv[1] + w[2] * hv[2]) / 10;
    }
    out.necofs.push(-hN);
    out.sigma.push(sigmaAt(geo, hN));
    let hD = NaN;
    if (dop) {
      const kd = locate(dop.bins, dop.lonlat, dop.tri, plon, plat, w);
      if (kd >= 0) {
        const c = kd >> 1, nd = [0, 1, 2, 3].map((j) => dop.elems[4 * c + j]);
        const q = quadWeights(plon, plat, nd.map((i) => dop.lonlat[2 * i]), nd.map((i) => dop.lonlat[2 * i + 1]));
        if (q) hD = q[0] * dop.cornerH[nd[0]] + q[1] * dop.cornerH[nd[1]] + q[2] * dop.cornerH[nd[2]] + q[3] * dop.cornerH[nd[3]] + q[4] * dop.cellH[c];
      }
    }
    out.doppio.push(-hD);
    // Every fourth level and the bed, as the 3D views draw them: all 40 crowd the top 100 m over the slope.
    if (dlev) out.sigmaD!.push(sigmaAt(dlev, hD)?.filter((_, k, a) => k % D_EVERY === 0 || k === a.length - 1) ?? null);
  }
  out.sources = usedFine && fine ? [...new Set([...fine.sources, ...coarse.sources])] : coarse.sources;
  return out;
}

function quantile(a: number[], q: number): number {
  const s = [...a].sort((x, y) => x - y);
  const p = (s.length - 1) * q, i = Math.floor(p);
  return i + 1 < s.length ? s[i] + (s[i + 1] - s[i]) * (p - i) : s[i];
}
const signed = (v: number) => `${v > 0 ? "+" : v < 0 ? "-" : ""}${Math.abs(Math.round(v)).toLocaleString("en-US")}`;

/** How depths are shown: meters by default; the 3D page offers feet with knots or mph, as waves go. */
export interface DepthUnit {
  label: string;
  factor: number; // per meter
}
export const METERS: DepthUnit = { label: "m", factor: 1 };

/** Model depth minus survey depth over the samples where both are in water. */
export function summary(model: number[], survey: number[], stepKm = STEP_M / 1000, u: DepthUnit = METERS): string {
  const d: number[] = [];
  for (let i = 0; i < model.length; i++) if (Number.isFinite(model[i]) && Number.isFinite(survey[i]) && survey[i] < 0) d.push((survey[i] - model[i]) * u.factor);
  if (d.length < 5) return "no overlap with the survey along this line";
  return `median ${signed(quantile(d, 0.5))} ${u.label}, 5 to 95%: ${signed(quantile(d, 0.05))} to ${signed(quantile(d, 0.95))} ${u.label} (${Math.round(d.length * stepKm)} km)`;
}

function niceStep(span: number, target: number): number {
  const raw = span / target;
  const p = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? 10 * p;
}

export interface PlotOpts {
  compare: "necofs" | "doppio";
  layers: boolean;
  dlayers?: boolean; // DOPPIO's levels, where sec.sigmaD has them
  depth: number; // the dashed line's depth (m); 0 for none
  width?: number; // the viewBox, px; the dialog's 640 by 300 by default
  height?: number;
  unit?: DepthUnit; // the depth axis's; meters by default
}

/** The sample nearest x (in the plot's viewBox units, on a plot of that width) and its x, or null off the plot; with
 * the plot's top and bottom, for a cursor line. */
export function sampleAt(sec: Section, x: number, width = W0, height = H0): { i: number; x: number; top: number; bottom: number } | null {
  const len = sec.km[sec.km.length - 1], pw = width - PAD.l - PAD.r;
  const km = ((x - PAD.l) / pw) * len;
  if (!len || km < 0 || km > len) return null;
  let i = 0;
  for (let k = 1; k < sec.km.length; k++) if (Math.abs(sec.km[k] - km) < Math.abs(sec.km[i] - km)) i = k;
  return { i, x: PAD.l + (sec.km[i] / len) * pw, top: PAD.t, bottom: height - PAD.b };
}

/** The vertical exaggeration of a plot of the section at a size (1 when it cannot tell). */
export function plotExag(sec: Section, depth: number, width = W0, height = H0): number {
  const zr = sec.survey.filter(Number.isFinite);
  const len = sec.km[sec.km.length - 1] * 1000;
  if (!zr.length || !len) return 1;
  return Math.round((len / ((Math.max(10, ...zr) - Math.min(...zr, -depth)) * 1.1)) * ((height - PAD.t - PAD.b) / (width - PAD.l - PAD.r)));
}

/** The plot: depth against km, the survey's ground, a model's difference fill, both models' beds, NECOFS's levels. */
export function sectionSvg(sec: Section, o: PlotOpts): string {
  const { compare, layers, depth } = o;
  const W = o.width ?? W0, H = o.height ?? H0;
  const u = o.unit ?? METERS;
  const len = sec.km[sec.km.length - 1];
  const all = [...sec.survey, ...sec.necofs, ...sec.doppio].filter(Number.isFinite);
  if (!all.length) return `<p class="sh-sec-none">No seabed data along this line.</p>`;
  const zTop = Math.min(Math.max(10, ...all.map((z) => Math.min(z, 60))) + 10, 80);
  const zBot = Math.min(...all, -depth) * 1.06 - 5;
  const pw = W - PAD.l - PAD.r, ph = H - PAD.t - PAD.b;
  const X = (km: number) => PAD.l + (km / len) * pw;
  const Y = (z: number) => PAD.t + ((zTop - z) / (zTop - zBot)) * ph;
  const f = (v: number) => v.toFixed(1);
  const path = (zs: number[]) => {
    let d = "", pen = false;
    zs.forEach((z, i) => {
      if (!Number.isFinite(z)) return void (pen = false);
      d += `${pen ? "L" : "M"}${f(X(sec.km[i]))} ${f(Y(z))}`;
      pen = true;
    });
    return d;
  };
  // Ground: under the survey line to the plot's bottom.
  let ground = "";
  let run: number[] = [];
  const flush = () => {
    if (run.length > 1) ground += `M${f(X(sec.km[run[0]]))} ${f(Y(zBot))}` + run.map((i) => `L${f(X(sec.km[i]))} ${f(Y(sec.survey[i]))}`).join("") + `L${f(X(sec.km[run[run.length - 1]]))} ${f(Y(zBot))}Z`;
    run = [];
  };
  sec.survey.forEach((z, i) => (Number.isFinite(z) ? run.push(i) : flush()));
  flush();
  // The compared model's difference from the survey, one quad per step, by sign.
  const m = compare === "necofs" ? sec.necofs : sec.doppio;
  let shallow = "", deep = "";
  for (let i = 0; i + 1 < m.length; i++) {
    const a = m[i], b = m[i + 1], sa = sec.survey[i], sb = sec.survey[i + 1];
    if (![a, b, sa, sb].every(Number.isFinite) || sa >= 0 || sb >= 0) continue; // water only, as the summary
    const q = `M${f(X(sec.km[i]))} ${f(Y(a))}L${f(X(sec.km[i + 1]))} ${f(Y(b))}L${f(X(sec.km[i + 1]))} ${f(Y(sb))}L${f(X(sec.km[i]))} ${f(Y(sa))}Z`;
    if ((a + b) / 2 > (sa + sb) / 2) shallow += q;
    else deep += q;
  }
  // NECOFS's sigma levels where it has a bed.
  let levels = "";
  if (layers) {
    const nLev = sec.sigma.find((s) => s)?.length ?? 0;
    for (let k = 1; k < nLev - 1; k++) levels += path(sec.necofs.map((z, i) => (sec.sigma[i] ? (sec.sigma[i]![k] * -z) : NaN)));
  }
  // DOPPIO's, one set per 7 km cell, so they step with its bed.
  let dlevels = "";
  const sd = sec.sigmaD;
  if (o.dlayers && sd) {
    const nLev = sd.find((s) => s)?.length ?? 0;
    for (let k = 1; k < nLev - 1; k++) dlevels += path(sec.doppio.map((z, i) => (sd[i] ? sd[i]![k] * -z : NaN)));
  }
  // Axes: depth ticks at round values in the unit shown.
  const zs = niceStep((zTop - zBot) * u.factor, 5);
  let ticks = "";
  for (let zu = Math.ceil((zBot * u.factor) / zs) * zs; zu <= zTop * u.factor; zu += zs) {
    const y = f(Y(zu / u.factor));
    ticks += `<line class="sec-grid" x1="${PAD.l}" x2="${W - PAD.r}" y1="${y}" y2="${y}"/><text class="sec-tick" x="${PAD.l - 5}" y="${f(Number(y) + 3.5)}" text-anchor="end">${zu === 0 ? 0 : -zu}</text>`;
  }
  const ks = niceStep(len, Math.max(3, Math.min(12, pw / 70)));
  for (let km = 0; km <= len + 1e-9; km += ks) ticks += `<text class="sec-tick" x="${f(X(km))}" y="${H - PAD.b + 14}" text-anchor="middle">${+km.toFixed(1)}</text>`;
  const sea = `<line class="sec-sea" x1="${PAD.l}" x2="${W - PAD.r}" y1="${f(Y(0))}" y2="${f(Y(0))}"/>`;
  const chosen = depth > 0 && -depth > zBot ? `<line class="sec-depth" x1="${PAD.l}" x2="${W - PAD.r}" y1="${f(Y(-depth))}" y2="${f(Y(-depth))}"/><text class="sec-tick" x="${W - PAD.r - 2}" y="${f(Y(-depth) - 4)}" text-anchor="end">${Math.round(depth * u.factor)} ${u.label}, the maps' depth</text>` : "";
  return `<svg class="sh-sec-plot" viewBox="0 0 ${W} ${H}"${o.width ? ` width="${W}" height="${H}"` : ""} role="img" aria-label="Seabed along the line: the survey and both models' beds">
    ${ticks}${sea}
    <path class="sec-ground" d="${ground}"/>
    <path class="sec-shallow" d="${shallow}"/><path class="sec-deep" d="${deep}"/>
    <path class="sec-levels" d="${levels}"/><path class="sec-dlevels" d="${dlevels}"/>
    <path class="sec-survey" d="${path(sec.survey)}"/>
    <path class="sec-necofs" d="${path(sec.necofs)}"/>
    <path class="sec-doppio" d="${path(sec.doppio)}"/>
    ${chosen}
    <text class="sec-tick" x="${PAD.l}" y="${H - 4}">km along the line, shallow side first</text>
    <text class="sec-tick" x="${PAD.l}" y="12">depth, ${u.label} (positive down)</text>
  </svg>`;
}

const fmtLat = (v: number) => `${Math.abs(v).toFixed(2)}&deg; ${v >= 0 ? "N" : "S"}`;
const fmtLon = (v: number) => `${Math.abs(v).toFixed(2)}&deg; ${v >= 0 ? "E" : "W"}`;

let shown: { sec: Section; ctx: SectionContext } | null = null;
let compare: "necofs" | "doppio" = "necofs";
let layers = true;
let dlayers = false;

function render(): void {
  if (!shown) return;
  const { sec, ctx } = shown;
  const body = document.getElementById("sh-sec-body")!;
  const exag = plotExag(sec, ctx.depth);
  const hasD = !!sec.sigmaD?.some((x) => x);
  const pick = (k: "necofs" | "doppio", label: string) => `<button type="button" class="tab" data-sec-compare="${k}" aria-pressed="${compare === k}">${label}</button>`;
  body.innerHTML = `
    <p class="sh-sec-where">${LINE_KM} km across the depth contours through ${fmtLat(sec.at[1])}, ${fmtLon(sec.at[0])}, toward ${Math.round(sec.bearing)}&deg; (deeper water on the right)${exag > 1 ? `; depth stretched about ${exag}x` : ""}.</p>
    <div class="sh-sec-tools"><span class="sh-sec-tg" role="group" aria-label="Fill">Fill: ${pick("necofs", "NECOFS")}${pick("doppio", "DOPPIO")}</span>
      <label><input type="checkbox" data-sec-layers${layers ? " checked" : ""}/> NECOFS layers</label>
      ${hasD ? `<label><input type="checkbox" data-sec-dlayers${dlayers ? " checked" : ""}/> DOPPIO layers</label>` : ""}</div>
    ${sectionSvg(sec, { compare, layers, dlayers: hasD && dlayers, depth: ctx.depth })}
    <div class="sh-sec-key">
      <span><i class="sec-sw sec-sw-survey"></i>Survey seabed</span>
      <span><i class="sec-sw sec-sw-necofs"></i>NECOFS bed</span>
      <span><i class="sec-sw sec-sw-doppio"></i>DOPPIO bed</span>${hasD && dlayers ? `<span><i class="sec-sw sec-sw-dlevels"></i>DOPPIO layers</span>` : ""}
      <span><i class="sec-sw sec-sw-shallow"></i>${compare === "necofs" ? "NECOFS" : "DOPPIO"} shallower</span>
      <span><i class="sec-sw sec-sw-deep"></i>${compare === "necofs" ? "NECOFS" : "DOPPIO"} deeper</span>
    </div>
    <dl class="sh-sec-stats">
      <dt>NECOFS minus survey</dt><dd>${summary(sec.necofs, sec.survey)}</dd>
      <dt>DOPPIO minus survey</dt><dd>${summary(sec.doppio, sec.survey)}</dd>
    </dl>
    <p class="sh-sec-note">Depths positive down. NECOFS (UMass Dartmouth; NECOFS/UMASSD): its depth at the mesh's nodes, interpolated in each
      triangle${layers ? "; gray lines, its 45 sigma layers at rest" : ""}. DOPPIO (Rutgers): its depth at each 7 km cell's center, with the means of the neighbors' at the corners between (as ROMS's grid interpolates)${hasD && dlayers ? "; dashed lines, every fourth of its 40 s-levels at rest" : ""}. Survey: ${sec.sources.join("; ")}.
      Model depths are relative to each model's mean sea level, the survey's to its own datum. Not for navigation.</p>`;
}

/** Open the dialog for a point; the data load on first use. */
export async function openSection(ctx: SectionContext, lon: number, lat: number): Promise<void> {
  const dlg = document.getElementById("section-dialog") as HTMLDialogElement;
  const body = document.getElementById("sh-sec-body")!;
  if (!dlg.dataset.wired) {
    dlg.dataset.wired = "1";
    document.getElementById("section-close")!.addEventListener("click", () => dlg.close());
    dlg.addEventListener("click", (e) => {
      const t = e.target as HTMLElement;
      if (t === dlg) return dlg.close(); // the backdrop
      const c = t.closest<HTMLElement>("[data-sec-compare]");
      if (c) {
        compare = c.dataset.secCompare as "necofs" | "doppio";
        render();
      }
    });
    dlg.addEventListener("change", (e) => {
      const t = e.target as HTMLInputElement;
      if (t.matches("[data-sec-layers]")) layers = t.checked;
      else if (t.matches("[data-sec-dlayers]")) dlayers = t.checked;
      else return;
      render();
    });
  }
  shown = null;
  body.innerHTML = `<p class="sh-sec-where">Loading the seabed along the line.</p>`;
  if (!dlg.open) dlg.showModal();
  try {
    shown = { sec: await build(ctx, lon, lat), ctx };
    render();
  } catch (e) {
    console.warn("section:", e);
    body.innerHTML = `<p class="sh-sec-where">The section could not load.</p>`;
  }
}
