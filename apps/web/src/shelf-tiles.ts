/**
 * The shelf tile store's blobs, as the jobs' tiles.py writes them, for the shelf's map pages (ocean and wind models).
 *
 * - A cells blob: gzip of "LHZT", a uint32 header length, a JSON header, float32 node lon, lat pairs, the element node
 *   indices (uint16 or uint32), a uint8 arrow level per element, then per step one int8 per element east and one north,
 *   in step_cms cm/s; then, where the header has "fine", the same again in step_cms / fine cm/s, to add to it.
 * - A value blob: gzip of "LHZS", a uint32 header length, a JSON header, then per field one uint8 per step and element
 *   (255: none), then per static field one little-endian uint16 per element (65535: none).
 * - Tiles: Web Mercator z/x/y keys; a pack holds them one after another, read by HTTP range.
 */

/** One blob's cells and its vectors. */
export interface Cells {
  m: number;
  verts: number;
  nodes: Float32Array; // lon, lat pairs
  elems: Uint16Array | Uint32Array;
  levels: Uint8Array;
  cx: Float32Array; // element centers
  cy: Float32Array;
  steps: number;
  k: number; // cm/s per unit
  q: Int8Array | Int16Array; // per step: m east, then m north
}

/** A value blob: scalar fields for the elements of the cells blob with the same key, in its order. */
export interface Vals {
  m: number;
  steps: number;
  f: Record<string, { q: Uint8Array; offset: number; scale: number }>; // q: per step, m values; 255 is none
  s: Record<string, { q: Uint16Array; offset: number; scale: number }>; // static: one per element; 65535 is none
}

export async function gunzip(buf: ArrayBuffer): Promise<Uint8Array> {
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export function parse(raw: Uint8Array): Cells {
  if (String.fromCharCode(...raw.subarray(0, 4)) !== "LHZT") throw new Error("not a tile");
  const n = new DataView(raw.buffer, raw.byteOffset).getUint32(4, true);
  const h = JSON.parse(new TextDecoder().decode(raw.subarray(8, 8 + n))) as { nodes: number; elements: number; verts: number; steps: number; step_cms: number; fine?: number; index: string };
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
  const whole = new Int8Array(take(h.steps * 2 * h.elements));
  const fine = h.fine ?? 1;
  let q: Int8Array | Int16Array = whole;
  if (fine > 1) {
    const rest = new Int8Array(take(whole.length));
    q = Int16Array.from(whole, (x, i) => x * fine + rest[i]);
  }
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
  return { m: h.elements, verts: h.verts, nodes, elems, levels, cx, cy, steps: h.steps, k: h.step_cms / fine, q };
}

export function parseValues(raw: Uint8Array): Vals {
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

/** A tile's box, [west, south, east, north] in degrees. */
export function tileBounds(key: string): [number, number, number, number] {
  const [z, x, y] = key.split("/").map(Number);
  const n = 2 ** z;
  const lat = (t: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * t) / n))) * 180) / Math.PI;
  return [(x / n) * 360 - 180, lat(y + 1), ((x + 1) / n) * 360 - 180, lat(y)];
}
