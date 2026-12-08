/** The shelf tile store's binary blobs (the jobs' tiles.py), decoded: "LHZT" cells with their currents or wind, and
 * "LHZS" values for the same cells. Each blob is one gzip member: the magic, a little-endian uint32 header length, a
 * JSON header, then the arrays. The ocean-models page holds its own copy of these parsers (shelf-page.ts); the
 * observations page's map layers (waterway/shelf-fields.ts) read them from here. */

/** The tile store's shelf files: the local copy in development (vite.config.ts), else the bucket's host. */
export const SHELF_TILES = import.meta.env.DEV ? "/tiles/shelf/v1/" : "https://tiles.lhzn.blue/shelf/v1/";

/** One blob's cells and their vectors. */
export interface ShelfCells {
  m: number; // elements
  verts: number; // nodes per element (4: quadrilaterals; a triangle repeats its last node)
  nodes: Float32Array; // lon, lat pairs
  elems: Uint16Array | Uint32Array;
  levels: Uint8Array; // arrow level per element (255: no arrow)
  steps: number;
  k: number; // cm/s per unit of q
  q: Int8Array; // per step: m east, then m north
}

/** A values blob: per-step fields (uint8, 255 none) and static fields (uint16, 65535 none) for a cells blob's elements. */
export interface ShelfValues {
  m: number;
  steps: number;
  f: Record<string, { q: Uint8Array; offset: number; scale: number }>;
  s: Record<string, { q: Uint16Array; offset: number; scale: number }>;
}

export async function gunzip(buf: ArrayBuffer): Promise<Uint8Array> {
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function header<H>(raw: Uint8Array, magic: string): { h: H; off: number } {
  if (String.fromCharCode(...raw.subarray(0, 4)) !== magic) throw new Error(`not a ${magic} blob`);
  const n = new DataView(raw.buffer, raw.byteOffset).getUint32(4, true);
  return { h: JSON.parse(new TextDecoder().decode(raw.subarray(8, 8 + n))) as H, off: raw.byteOffset + 8 + n };
}

export function parseCells(raw: Uint8Array): ShelfCells {
  const { h, off: start } = header<{ nodes: number; elements: number; verts: number; steps: number; step_cms: number; index: string }>(raw, "LHZT");
  let off = start;
  const take = (bytes: number) => {
    const b = raw.buffer.slice(off, off + bytes); // a copy, aligned for the typed arrays
    off += bytes;
    return b;
  };
  const nodes = new Float32Array(take(h.nodes * 8));
  const elems = h.index === "u32" ? new Uint32Array(take(h.elements * h.verts * 4)) : new Uint16Array(take(h.elements * h.verts * 2));
  const levels = new Uint8Array(take(h.elements));
  const q = new Int8Array(take(h.steps * 2 * h.elements));
  return { m: h.elements, verts: h.verts, nodes, elems, levels, steps: h.steps, k: h.step_cms, q };
}

export function parseValues(raw: Uint8Array): ShelfValues {
  type Meta = { name: string; offset: number; scale: number };
  const { h, off: start } = header<{ elements: number; steps: number; fields: Meta[]; static?: Meta[] }>(raw, "LHZS");
  let off = start;
  const size = h.elements * h.steps;
  const f: ShelfValues["f"] = {};
  for (const x of h.fields) {
    f[x.name] = { q: new Uint8Array(raw.buffer.slice(off, off + size)), offset: x.offset, scale: x.scale };
    off += size;
  }
  const s: ShelfValues["s"] = {};
  for (const x of h.static ?? []) {
    s[x.name] = { q: new Uint16Array(raw.buffer.slice(off, off + 2 * h.elements)), offset: x.offset, scale: x.scale };
    off += 2 * h.elements;
  }
  return { m: h.elements, steps: h.steps, f, s };
}

async function fetchRaw(path: string): Promise<Uint8Array> {
  const r = await fetch(SHELF_TILES + path);
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return gunzip(await r.arrayBuffer());
}

/** A whole-domain cells blob, by its path under shelf/v1/. */
export const loadCells = async (path: string): Promise<ShelfCells> => parseCells(await fetchRaw(path));
/** A whole-domain values blob, by its path under shelf/v1/. */
export const loadValues = async (path: string): Promise<ShelfValues> => parseValues(await fetchRaw(path));

/** A JSON file under shelf/v1/ (latest.json, wind-latest.json). */
export async function loadShelfJson<T>(path: string): Promise<T> {
  const r = await fetch(SHELF_TILES + path);
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return (await r.json()) as T;
}
