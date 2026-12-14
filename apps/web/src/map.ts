/** Locator map: coast basemaps (OpenStreetMap data via OpenFreeMap, no API key) with a bright pin per buoy (round) and
 * per shore station (square), dark or light to match the page theme. In the Rivers view it shows each river's
 * watershed down to its mouth on the Sound (faint, dashed) and, within it, the basin above the gauge (what the
 * gauge's flow measures), with a triangle at the gauge; pointing at a river highlights both and fits the map to
 * the watershed. Basins from USGS NLDI, simplified. Loaded on demand so the rest of the page does not wait for
 * MapLibre. */
import "maplibre-gl/dist/maplibre-gl.css";
import maplibregl from "maplibre-gl";
import { BASEMAP_STYLES } from "./basemap";
import { clampToBox, type MapView } from "./map-view";

// partial: weather live, water sensors offline; asof: observed at the timeline cursor's time
type PinState = "live" | "delayed" | "offline" | "partial" | "asof" | "virtual"; // virtual: a point read from the models, with no readings of its own

export interface Pin {
  id: string;
  name: string;
  lat: number;
  lon: number;
  state: PinState;
  kind?: "buoy" | "shore" | "gauge";
  label: string; // short reading for the popup, e.g. "Surface 66.3 F, 1h ago"
  code?: string; // the word beside the pin, where not its id (a virtual buoy's "HERE")
  bar?: number | null; // Tides view: the departure from the prediction, ft, drawn as a line up or down from the pin
}

/** A pin's departure line: up for water above the prediction, down for below, 26 px a foot (4 to 44 px). */
function setBar(el: HTMLElement, v: number | null | undefined): void {
  const bar = el.querySelector<HTMLElement>(".pin-bar");
  if (!bar) return;
  if (v == null || !Number.isFinite(v)) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  bar.style.height = `${Math.min(44, Math.max(4, Math.abs(v) * 26)).toFixed(1)}px`;
  bar.classList.toggle("down", v < 0);
}

const STYLES = BASEMAP_STYLES;
type Theme = keyof typeof STYLES;

/** The Sound, the map's home view: the NWS marine zones' extent (ANZ335, ANZ331, ANZ332), to the shore. */
let HOME: maplibregl.LngLatBoundsLike = [
  [-73.83, 40.77],
  [-71.85, 41.40],
];
/** Around the Sound: a location outside this is not used to centre the map. */
let NEAR: [[number, number], [number, number]] = [[-74.4, 40.4], [-71.3, 41.8]];
let ZONES_URL = "/nws-zones-lis.json";
let BASINS_URL = "/basins.geojson";

/** Another waterway's map: its home view, the area a reader's location must fall in to centre the map, and its own
 * NWS zones and river basins files. Call before drawMap; anything left out keeps the Sound's value. */
export function configureMap(o: { home?: [[number, number], [number, number]]; near?: [[number, number], [number, number]]; zonesUrl?: string; basinsUrl?: string }): void {
  if (o.home) HOME = o.home;
  if (o.near) NEAR = o.near;
  if (o.zonesUrl) ZONES_URL = o.zonesUrl;
  if (o.basinsUrl) BASINS_URL = o.basinsUrl;
}
const BASIN_COLOR: Record<Theme, string> = { dark: "#7fb8d8", light: "#133c8b" };

let current: maplibregl.Map | null = null;
let theme: Theme = "dark";

// Other modules (the surface fields) add layers too: they register here to be called whenever a style is loaded,
// since a theme switch replaces the style and drops every custom layer, source and image.
const styleHooks: ((map: maplibregl.Map, theme: Theme) => void)[] = [];
let resolveReady: (map: maplibregl.Map) => void = () => {};
const ready = new Promise<maplibregl.Map>((r) => (resolveReady = r));

/** The map, once its first style has loaded. */
export const mapReady = (): Promise<maplibregl.Map> => ready;

/** Depth contours from a bathymetry file (scripts/build-isobaths.py): thin lines just under the basemap's labels, so
 * they sit above any surface field and below every data mark; 50 m only once the coast is resolved; depths along the
 * lines from zoom 7. In the light theme the water deeper than 50 and 200 m is lightened over the basemap's water, as a
 * paper chart tints its shallows and leaves deep water white. Fetched once, drawn again after a theme change replaces
 * the style. */
let isoFc: unknown = null;
const isoWatched = new WeakSet<maplibregl.Map>();
export function isobaths(url: string): void {
  const firstLabel = (m: maplibregl.Map) => m.getStyle().layers?.find((l) => l.type === "symbol" && l.id !== "isobath-depths")?.id;
  // A surface field added later goes beneath the labels too, so above the lines: move them back up, once per change.
  const keepUp = (m: maplibregl.Map) => {
    const ids = m.getStyle().layers?.map((l) => l.id) ?? [];
    const lab = firstLabel(m);
    const i = ids.indexOf("isobaths");
    if (i < 0 || !lab || (ids[i + 1] === "isobath-depths" && ids[i + 2] === lab)) return;
    m.moveLayer("isobaths", lab);
    m.moveLayer("isobath-depths", lab);
  };
  const add = (m: maplibregl.Map, t: Theme) => {
    if (!isoFc) return;
    if (!m.getSource("isobaths")) m.addSource("isobaths", { type: "geojson", data: isoFc as never });
    if (m.getLayer("isobaths")) return;
    const ink = t === "light" ? "#1c2a48" : "#ffffff";
    if (t === "light")
      m.addLayer(
        {
          id: "depth-bands",
          type: "fill",
          source: "isobaths",
          filter: ["has", "deeper"],
          paint: { "fill-color": ["match", ["get", "deeper"], 50, "rgb(228,238,246)", "rgb(246,249,252)"], "fill-antialias": false },
        },
        m.getLayer("waterway") ? "waterway" : firstLabel(m), // just over the basemap's water, under its rivers and shore
      );
    m.addLayer(
      {
        id: "isobaths",
        type: "line",
        source: "isobaths",
        filter: ["any", [">=", ["get", "d"], 100], [">=", ["zoom"], 7]],
        paint: {
          "line-color": ink,
          "line-opacity": ["match", ["get", "d"], 200, 0.32, 0.2],
          "line-width": ["match", ["get", "d"], 200, 0.8, 0.6],
        },
      },
      firstLabel(m),
    );
    m.addLayer(
      {
      id: "isobath-depths",
      type: "symbol",
      source: "isobaths",
      minzoom: 7,
      filter: ["any", [">=", ["get", "d"], 100], [">=", ["zoom"], 8]],
      layout: {
        "symbol-placement": "line",
        "symbol-spacing": 500,
        "text-field": ["concat", ["to-string", ["get", "d"]], " m"],
        "text-font": ["Noto Sans Regular"],
        "text-size": 9.5,
        "text-max-angle": 30,
      },
      paint: { "text-color": ink, "text-opacity": 0.4 },
      },
      firstLabel(m),
    );
    if (!isoWatched.has(m)) {
      isoWatched.add(m);
      m.on("styledata", () => keepUp(m));
    }
  };
  onStyle(add);
  void fetch(url)
    .then((r) => (r.ok ? r.json() : null))
    .then((fc) => {
      if (!fc) return;
      isoFc = fc;
      if (current?.isStyleLoaded()) add(current, theme);
    })
    .catch((e) => console.warn("isobaths:", e));
}

/** Marine feature names from a gazetteer file (banks, canyons, basins), in italic as charts set them, ranked as the
 * file ranks them: the largest from the opening view, the rest as the map closes in. Fetched once, drawn again after a
 * theme change replaces the style; the pins stay above them. */
let marineFc: unknown = null;
export function marineNames(url: string): void {
  const add = (m: maplibregl.Map, t: Theme) => {
    if (!marineFc) return;
    if (!m.getSource("marine-names")) m.addSource("marine-names", { type: "geojson", data: marineFc as never });
    if (m.getLayer("marine-names")) return;
    m.addLayer({
      id: "marine-names",
      type: "symbol",
      source: "marine-names",
      filter: ["any", ["==", ["get", "rank"], 1], ["all", ["==", ["get", "rank"], 2], [">=", ["zoom"], 6.5]], [">=", ["zoom"], 8.5]],
      layout: {
        "text-field": ["get", "name"],
        "text-font": ["Noto Sans Italic"],
        "text-size": ["match", ["get", "rank"], 1, 13, 2, 11.5, 10.5],
        "text-max-width": 8,
        "text-padding": 3,
        "symbol-sort-key": ["get", "rank"],
      },
      paint: {
        // No halo and a muted ink: the names place the reader, the data stays the subject.
        "text-color": t === "light" ? "#1c2a48" : "#ffffff",
        "text-opacity": 0.42,
      },
    });
  };
  onStyle(add);
  void fetch(url)
    .then((r) => (r.ok ? r.json() : null))
    .then((fc) => {
      if (!fc) return;
      marineFc = fc;
      if (current?.isStyleLoaded()) add(current, theme);
    })
    .catch((e) => console.warn("marine names:", e));
}

/** Run `hook` on every style load (and now, if a style is already loaded). */
export function onStyle(hook: (map: maplibregl.Map, theme: Theme) => void): void {
  styleHooks.push(hook);
  if (current?.isStyleLoaded()) hook(current, theme);
}

/** The zoom the map comes in to for one place (a station, the reader's location). */
export const PLACE_ZOOM = 9.6;

/** Centre the map on a place near the Sound (the reader's own location, when they turn that on; a station's page), or
 * return to the whole Sound (null); with `jump`, at once rather than in flight. Returns false when the place is not
 * near the Sound. */
export async function focusOn(at: { lon: number; lat: number; zoom?: number } | null, jump = false): Promise<boolean> {
  // The map as soon as it exists (moving it needs no tiles); before it is drawn, wait for it.
  const map = current ?? (await mapReady());
  if (!at) {
    map.fitBounds(HOME, { padding: map.getContainer().clientWidth < 560 ? 6 : 24, duration: jump ? 0 : 600 });
    return true;
  }
  const [[x0, y0], [x1, y1]] = NEAR;
  if (at.lon < x0 || at.lon > x1 || at.lat < y0 || at.lat > y1) return false;
  const view = { center: [at.lon, at.lat] as [number, number], zoom: at.zoom ?? Math.max(map.getZoom(), PLACE_ZOOM) };
  if (jump) map.jumpTo(view);
  else map.flyTo({ ...view, duration: 900 });
  return true;
}

/** Fit the map to its box again after the page changes the box's size (a current meter's page makes it an inset):
 * the map's own watch on its size misses a change made while the page is in the background. */
export function refitMap(): void {
  current?.resize();
}

/** The page theme the map is drawn in. */
export const mapTheme = (): Theme => theme;

/* NWS marine zones: a zone's outline in brick red while a wind advisory is in force at the page's time (dashed for a
 * small craft advisory, solid and heavier for a gale or stronger warning). Outlines from NWS (scripts/fetch-zones.py),
 * loaded on the first call. */
export interface ZoneAdvisory { id: string; strong: boolean; title: string }
const ADV_RED: Record<Theme, string> = { dark: "#d24a37", light: "#9e2418" };
let zoneShapes: { type: "FeatureCollection"; features: { type: "Feature"; properties: { id: string; name: string }; geometry: unknown }[] } | null = null;
let zoneLoading: Promise<void> | null = null;
let zoneActive: ZoneAdvisory[] = [];
let zoneKey: string | null = null; // the zones last drawn, so an unchanged set is not redrawn

function applyZones(map: maplibregl.Map, th: Theme): void {
  if (!zoneShapes || !map.isStyleLoaded()) return;
  const data = {
    type: "FeatureCollection" as const,
    features: zoneShapes.features.flatMap((f) => {
      const a = zoneActive.find((z) => z.id === f.properties.id);
      return a ? [{ ...f, properties: { ...f.properties, strong: a.strong, title: a.title } }] : [];
    }),
  };
  const src = map.getSource("adv-zones") as maplibregl.GeoJSONSource | undefined;
  if (src) src.setData(data as GeoJSON.FeatureCollection);
  else {
    map.addSource("adv-zones", { type: "geojson", data: data as GeoJSON.FeatureCollection });
    // A faint tint inside, so the zone reads as an area; the outline carries the kind.
    map.addLayer({ id: "adv-zones-fill", type: "fill", source: "adv-zones",
      paint: { "fill-color": ADV_RED[th], "fill-opacity": ["case", ["get", "strong"], 0.09, 0.05] } });
    map.addLayer({ id: "adv-zones-sc", type: "line", source: "adv-zones", filter: ["!", ["get", "strong"]],
      paint: { "line-color": ADV_RED[th], "line-width": 1.6, "line-dasharray": [3, 2], "line-opacity": 0.9 } });
    map.addLayer({ id: "adv-zones-gl", type: "line", source: "adv-zones", filter: ["get", "strong"],
      paint: { "line-color": ADV_RED[th], "line-width": 2.6, "line-opacity": 0.95 } });
  }
  for (const id of ["adv-zones-sc", "adv-zones-gl"]) if (map.getLayer(id)) map.setPaintProperty(id, "line-color", ADV_RED[th]);
  if (map.getLayer("adv-zones-fill")) map.setPaintProperty("adv-zones-fill", "fill-color", ADV_RED[th]);
}
onStyle((map, th) => applyZones(map, th));

/** Outline these zones (an empty list clears the map). */
export async function setAdvisoryZones(active: ZoneAdvisory[]): Promise<void> {
  // The time bar calls this on every step; replacing the source each time makes the tint and outline blink while the
  // map re-tiles it, so it is replaced only when the zones in force change.
  const key = active.map((z) => `${z.id}${z.strong ? "!" : ""}${z.title}`).sort().join("|");
  if (key === zoneKey) return;
  zoneActive = active;
  zoneLoading ??= fetch(ZONES_URL)
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => void (zoneShapes = j))
    .catch(() => undefined);
  await zoneLoading;
  const map = await mapReady();
  applyZones(map, theme);
  if (map.getSource("adv-zones") && zoneActive === active) zoneKey = key; // a later call may have overtaken this one
}

let select: (id: string) => void = () => {};

// Rivers: the basins (loaded once), the gauge markers while the view is on, and the highlighted basin.
interface Basins {
  type: "FeatureCollection";
  features: {
    type: "Feature";
    id: string;
    // kind: "gauged" (above a gauge; id is the gauge's) or "watershed" (a river system to its mouth; id "WS-<system>")
    properties: { id: string; kind: "gauged" | "watershed"; watershed?: string };
    geometry: { type: "MultiPolygon"; coordinates: number[][][][] };
  }[];
}
let basins: Basins | null = null;
let riverMode = false;
let gaugePins: Pin[] = [];
let gaugeMarkers: maplibregl.Marker[] = [];
let focused: string | null = null;

/** Switch the basemap to match the page theme (pins are HTML markers and survive; the basin layers are re-added). */
export function setMapTheme(next: Theme): void {
  theme = next;
  current?.setStyle(STYLES[next]);
}

/** Each pin's button and popup, by id, so pins can be updated in place (the timeline cursor moves often). */
const pinIndex = new Map<string, { el: HTMLElement; popup: maplibregl.Popup; pin: Pin; go: string }>();
/** A pin's label as plain text for its accessible name (the label is HTML: line breaks and entities). */
function labelText(p: Pin): string {
  const box = document.createElement("div");
  box.innerHTML = `${p.name}: ${p.label.replace(/<br>/g, "; ")}`;
  return box.textContent ?? "";
}
/** The word beside a pin: its code, else its id, an NDBC buoy's without the prefix (NDBC-44008 is 44008, as NDBC
 * and the status table name it). */
export const pinCode = (p: { id: string; code?: string }): string => p.code ?? p.id.replace(/^NDBC-/, "");
const pinClass = (p: Pin) => `pin pin-${p.state}${p.kind === "shore" ? " pin-shore" : p.kind === "gauge" ? " pin-gauge" : ""}`;

/** New labels and states for pins already on the map (unknown ids are ignored). */
export function updatePins(pins: Pin[]): void {
  for (const p of pins) {
    const entry = pinIndex.get(p.id);
    if (!entry) continue;
    // Swap the state class only: MapLibre's own marker classes on the same element place it.
    entry.el.classList.replace(`pin-${entry.pin.state}`, `pin-${p.state}`);
    entry.pin = { ...entry.pin, state: p.state, label: p.label, bar: p.bar };
    setBar(entry.el, p.bar);
    entry.el.setAttribute("aria-label", labelText(entry.pin));
    entry.popup.setHTML(`<b>${p.name}</b><br>${p.label}<br><span class="pin-go">${entry.go}</span>`);
  }
}

function marker(map: maplibregl.Map, p: Pin, go: string): maplibregl.Marker {
  const el = document.createElement("button");
  el.type = "button";
  el.className = pinClass(p);
  el.setAttribute("aria-label", labelText(p));
  el.innerHTML = `<span class="pin-bar" hidden></span><span class="pin-dot"></span><span class="pin-id">${pinCode(p)}</span>`;
  setBar(el, p.bar);
  const popup = new maplibregl.Popup({ offset: 14, closeButton: false, className: "pin-pop" }).setHTML(
    `<b>${p.name}</b><br>${p.label}<br><span class="pin-go">${go}</span>`,
  );
  el.addEventListener("mouseenter", () => {
    popup.setLngLat([p.lon, p.lat]).addTo(map);
    if (p.kind === "gauge") focusBasin(p.id);
  });
  el.addEventListener("mouseleave", () => popup.remove());
  // A pin's click is the pin's alone: the map under it would read it as a click on the water and open that spot's
  // readout. Its own label closes too (the map may move the pin from under the pointer).
  el.addEventListener("click", (e) => {
    e.stopPropagation();
    popup.remove();
    select(p.id);
  });
  pinIndex.set(p.id, { el, popup, pin: p, go });
  return new maplibregl.Marker({ element: el, anchor: "center" }).setLngLat([p.lon, p.lat]).addTo(map);
}

/** Moves the reader made, for the page's address. */
const readerMoves: ((v: MapView) => void)[] = [];

/** Call fn with the map's view after each move the reader makes (drag, wheel, pinch, the zoom buttons, the keys); not
 * after the page's own moves (a station's page centering on its station). */
export function onReaderMove(fn: (v: MapView) => void): void {
  readerMoves.push(fn);
}

/** Draw the map: on `linked` (a link's view, its center kept near the waterway), else on the home view or on `start`
 * (a station's page opens on its station, without a flight), at its own zoom where it gives one (a current meter's
 * page opens close in, on its harbor). */
export function drawMap(container: HTMLElement, pins: Pin[], onSelect: (id: string) => void, initial: Theme, start?: { lon: number; lat: number; zoom?: number }, linked?: MapView | null): void {
  theme = initial;
  select = onSelect;
  const view = linked ? clampToBox(linked, NEAR) : null;
  const map = new maplibregl.Map({
    container,
    style: STYLES[initial],
    ...(view ? { center: [view.lon, view.lat] as [number, number], zoom: view.zoom } : start ? { center: [start.lon, start.lat] as [number, number], zoom: start.zoom ?? PLACE_ZOOM } : { bounds: HOME, fitBoundsOptions: { padding: container.clientWidth < 560 ? 6 : 24 } }),
    canvasContextAttributes: { preserveDrawingBuffer: true }, // Collect paints the map into its image
    // Credits behind the (i) button; set explicitly so they never depend on the style loading.
    attributionControl: {
      compact: true,
      // The basemap style carries its own credit (OpenFreeMap, OpenMapTiles, OpenStreetMap); add only the basins.
      customAttribution: 'Basins from <a href="https://waterdata.usgs.gov/blog/nldi-intro/">USGS NLDI</a>',
    },
    // With a mouse or trackpad the wheel zooms the map under the cursor (move off the map to scroll the page).
    // On a touch screen a one-finger drag scrolls the page and two fingers move the map, so a page scroll is
    // never trapped by a map that fills the width.
    cooperativeGestures: !window.matchMedia("(pointer: fine)").matches,
    dragRotate: false,
    pitchWithRotate: false,
  });
  current = map;
  map.touchZoomRotate.disableRotation();
  // A move with an input event behind it is the reader's; the page's own moves (jumpTo, flyTo, fitBounds) have none. A
  // wheel zoom's end comes from a timer, without the event, so the move is marked at its start.
  let byReader = false;
  map.on("movestart", (e) => (byReader = !!e.originalEvent));
  map.on("moveend", (e) => {
    const reader = byReader || !!e.originalEvent;
    byReader = false;
    if (!reader) return;
    const c = map.getCenter();
    for (const fn of readerMoves) fn({ lat: c.lat, lon: c.lng, zoom: map.getZoom() });
  });
  // Map credits stay behind the (i) button until asked for (MapLibre opens them on load by default).
  const collapse = () => container.querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show");
  map.once("load", collapse);
  map.once("idle", collapse); // after the style's own credits arrive, which can re-open them
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
  // The box takes the table's height, which changes with the view: redraw at the new size.
  new ResizeObserver(() => map.resize()).observe(container);
  // A new style (theme switch) drops custom layers: add the basins and the registered layers back.
  map.on("style.load", () => {
    addBasinLayers(map);
    for (const hook of styleHooks) hook(map, theme);
  });
  map.once("load", () => resolveReady(map));
  for (const p of pins) marker(map, p, "Go to station");
  if (riverMode) applyRiverMode(map);
}

function addBasinLayers(map: maplibregl.Map): void {
  if (!basins || map.getSource("basins")) return;
  map.addSource("basins", { type: "geojson", data: basins, promoteId: "id" });
  const hover = ["boolean", ["feature-state", "hover"], false] as maplibregl.ExpressionSpecification;
  const kind = (k: string) => ["==", ["get", "kind"], k] as maplibregl.FilterSpecification;
  const color = BASIN_COLOR[theme];
  // The watershed to the mouth: faint, with a dashed edge.
  map.addLayer({ id: "ws-fill", type: "fill", source: "basins", filter: kind("watershed"), paint: { "fill-color": color, "fill-opacity": ["case", hover, 0.12, 0.03] } });
  map.addLayer({
    id: "ws-line", type: "line", source: "basins", filter: kind("watershed"),
    paint: { "line-color": color, "line-width": ["case", hover, 1.4, 0.7], "line-opacity": ["case", hover, 0.9, 0.45], "line-dasharray": [3, 2] },
  });
  // The basin above the gauge (what its flow measures): an outline only. It lies inside the watershed, so a fill
  // of its own would stack into a darker shade; the solid edge and the gauge's triangle mark it instead.
  map.addLayer({
    id: "basin-line", type: "line", source: "basins", filter: kind("gauged"),
    paint: { "line-color": color, "line-width": ["case", hover, 2.2, 0.8], "line-opacity": ["case", hover, 1, 0.55] },
  });
  showBasins(map, riverMode);
  if (focused) highlight(map, focused, true);
}

const LAYERS = ["ws-fill", "ws-line", "basin-line"];
function showBasins(map: maplibregl.Map, on: boolean): void {
  for (const id of LAYERS) if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", on ? "visible" : "none");
}

/** The watershed a gauge's basin belongs to. */
const watershedOf = (id: string) => basins?.features.find((f) => f.properties.id === id)?.properties.watershed ?? null;

/** Mark (or unmark) a gauge's basin and its watershed. */
function highlight(map: maplibregl.Map, id: string, on: boolean): void {
  if (!map.getSource("basins")) return;
  for (const fid of [id, watershedOf(id)]) if (fid) map.setFeatureState({ source: "basins", id: fid }, { hover: on });
}

function applyRiverMode(map: maplibregl.Map): void {
  gaugeMarkers.forEach((m) => m.remove());
  gaugeMarkers = riverMode ? gaugePins.map((p) => marker(map, p, "Go to river")) : [];
  // The view stays where the reader left it: switching views never pans or zooms the map.
  const ready = () => {
    addBasinLayers(map);
    showBasins(map, riverMode);
  };
  if (map.isStyleLoaded()) ready();
  else map.once("load", ready);
}

/** Turn the Rivers view's map on or off: basins and gauge pins, over the map as the reader left it. */
export async function setRiverMode(on: boolean, gauges: Pin[]): Promise<void> {
  riverMode = on;
  gaugePins = gauges.map((g) => ({ ...g, kind: "gauge" }));
  if (on && !basins) {
    try {
      basins = (await (await fetch(BASINS_URL)).json()) as Basins;
    } catch {
      basins = null; // the gauges still show; the basins are a nicety
    }
  }
  if (!on) focusBasin(null);
  if (current) applyRiverMode(current);
}

/** Highlight one basin (or none). The map does not move: the reader pans and zooms it (drag, wheel or pinch). */
export function focusBasin(id: string | null): void {
  const map = current;
  if (!map) return;
  if (focused) highlight(map, focused, false);
  if (id) highlight(map, id, true);
  focused = id;
}
