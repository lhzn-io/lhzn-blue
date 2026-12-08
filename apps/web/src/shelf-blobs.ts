/** The shelf tile store's files, fetched: whole-domain "LHZT" cells and "LHZS" values blobs (decoded by shelf-tiles.ts,
 * which the ocean and wind models pages share) and its JSON indexes. The observations page's map layers
 * (waterway/shelf-fields.ts) read them from here. */
import { gunzip, parse, parseValues, type Cells, type Vals } from "./shelf-tiles";

/** The tile store's shelf files: the local copy in development (vite.config.ts), else the bucket's host. */
export const SHELF_TILES = import.meta.env.DEV ? "/tiles/shelf/v1/" : "https://tiles.lhzn.blue/shelf/v1/";

/** One blob's cells and their vectors (shelf-tiles.ts). */
export type ShelfCells = Cells;
/** A values blob for a cells blob's elements (shelf-tiles.ts). */
export type ShelfValues = Vals;

async function fetchRaw(path: string): Promise<Uint8Array> {
  const r = await fetch(SHELF_TILES + path);
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return gunzip(await r.arrayBuffer());
}

/** A whole-domain cells blob, by its path under shelf/v1/. */
export const loadCells = async (path: string): Promise<ShelfCells> => parse(await fetchRaw(path));
/** A whole-domain values blob, by its path under shelf/v1/. */
export const loadValues = async (path: string): Promise<ShelfValues> => parseValues(await fetchRaw(path));

/** A JSON file under shelf/v1/ (latest.json, wind-latest.json). */
export async function loadShelfJson<T>(path: string): Promise<T> {
  const r = await fetch(SHELF_TILES + path);
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return (await r.json()) as T;
}
