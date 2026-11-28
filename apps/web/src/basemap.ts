/** The site's basemap styles (public/basemap/coast-*.json): water, shoreline, rivers, water names, islands and place
 * names over OpenFreeMap's hosted OpenMapTiles vector tiles, with no roads, rail, buildings, landuse or points of
 * interest. Land and water keep the colors of OpenFreeMap's Positron (light) and Dark styles. Every label is a symbol
 * layer at the top of the style, so overlays inserted beneath the first symbol layer stay under the labels. Built by
 * scripts/build-basemap.py: edit that and rerun it, not the JSON. */
export const BASEMAP_STYLES = {
  dark: `${location.origin}/basemap/coast-dark.json`,
  light: `${location.origin}/basemap/coast-light.json`,
} as const;
