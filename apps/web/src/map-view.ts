/** A map view in a link: "map=<lat>,<lon>,<zoom>" (41.0512,-72.8034,9.60). Kept apart from map.ts so the page can read
 * and write it without loading MapLibre. The map does not rotate or tilt, so a view is its center and zoom. */

export interface MapView {
  lat: number;
  lon: number;
  zoom: number;
}

/** The zooms a link may ask for: from a whole region down to a harbor's piers. */
export const LINK_ZOOM: [number, number] = [3, 18];

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** A link's map view, clamped to the zooms above and to the globe; null for a missing or unreadable value. */
export function parseMapView(v: string | null | undefined): MapView | null {
  const parts = (v ?? "").split(",").map((p) => p.trim());
  if (parts.length !== 3 || parts.some((p) => !/^[+-]?\d+(\.\d+)?$/.test(p))) return null;
  const [lat, lon, zoom] = parts.map(Number);
  return { lat: clamp(lat, -85, 85), lon: clamp(lon, -180, 180), zoom: clamp(zoom, ...LINK_ZOOM) };
}

/** A view as a link writes it: 4 decimals of a degree (about 10 m) and 2 of a zoom level. */
export const formatMapView = (v: MapView): string => `${v.lat.toFixed(4)},${v.lon.toFixed(4)},${v.zoom.toFixed(2)}`;

/** A view with its center moved inside a box ([[west, south], [east, north]]), so a link cannot open the map far from
 * the waterway. */
export function clampToBox(v: MapView, box: [[number, number], [number, number]]): MapView {
  const [[x0, y0], [x1, y1]] = box;
  return { lat: clamp(v.lat, y0, y1), lon: clamp(v.lon, x0, x1), zoom: v.zoom };
}
