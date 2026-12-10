/** The Bottom view: bottom temperatures from fishing gear and gliders (fleet.json, jobs: region_fleet.py), shown as
 * coverage and timeliness before any model comparison. Three parts:
 * - the map: one dot per source and site, sized by the days observed in the window; below the file's exact_zoom the
 *   sites are gathered into grid cells (grid_deg) per source, so the wide view reads as coverage, not as gear sites;
 * - a time strip: rows are sources (and their providers), columns days, the shade the number of site-days; per row
 *   the newest reading's age and the median delay before a record reached this page;
 * - a depth strip: each record's depth per source, with what "bottom" means for that source.
 * The window is the last 30 days, or the last 7 (the link's span=7). Sources are never pooled: FIShBOT already
 * includes some of the others. Loaded on demand by the pages that offer the view (PageParts.fleet).
 *
 * Temperature mode (the link's show=temp; 7 days unless span=30) shows the values instead of the coverage:
 * - the map: each source and site's newest record in the window, colored by temperature on one fixed scale (cmocean
 *   thermal, 4 to 24 deg C, never rescaled), fainter with age, the marker's shape for the source, a gray ring deeper
 *   than 200 m; exact positions at every zoom (FIShBOT's positions are its own grid cells);
 * - temperature against depth in place of the depth strip: the window's records strong, the rest of the 30 days faint.
 * No averages across sites or sources: the sites that report change from day to day.
 *
 * The surface beside the bottom (Temperature mode): the satellite's night SST on the record's UTC day (ACSPO
 * L3S-LEO, jobs: shelf_sst.py), as the tile store keeps it for the ocean-models page: the mean of the night's clear
 * pixels in each of DOPPIO's 7 km water cells. A record takes the cell whose center is nearest (within 0.05 degrees,
 * longitude scaled by cos 40 deg, as the job assigns pixels); a cloudy cell or a day without a night file leaves no
 * surface value, never a borrowed one. Shown as the surface marker above each record in the temperature-depth figure,
 * in the popup, and as the map's "Surface minus bottom" color. */
import { getJson } from "@lhzn-io/timecharts/series";
import { loadCells, loadShelfJson, loadValues } from "../shelf-blobs";
import { DATA } from "./data";
import { escHtml } from "./format";

interface FleetSource { id: string; name: string; kind: string; operator: string; depth_meaning: string; cadence: string; note: string; overlaps: string[]; info_url: string }
interface FleetDoc {
  generated_at: string;
  window_start: string;
  started: string;
  exact_zoom: number;
  grid_deg: number;
  sources: FleetSource[];
  source_ids: string[];
  providers: string[];
  provider_names: Record<string, string>;
  records: { s: number[]; p: number[]; day: string[]; lat: number[]; lon: number[]; t: (number | null)[]; z: (number | null)[]; h: (number | null)[]; n: number[]; obs: number[]; seen: (number | null)[] };
  runs: { at: string; newest: Record<string, string | null>; records: Record<string, number> }[];
}
interface Rec { s: number; p: string; day: string; lat: number; lon: number; t: number | null; z: number | null; h: number | null; n: number; obs: number; seen: number | null }

/** One color per source, in the registry's order (no red, no green, no gold: those are the site's advisory, map and
 * measurement roles), light and dark. */
const COLORS = {
  light: ["#2f6db5", "#7b4f9e", "#1b8580", "#8a6a3a", "#a8497e"],
  dark: ["#7fb0ee", "#c3a1e6", "#5fcfc8", "#d0b07e", "#e79cc4"],
};
const color = (i: number) => (document.documentElement.dataset.theme === "light" ? COLORS.light : COLORS.dark)[i % 5];

/** The marker per source in Temperature mode, so color is free for temperature. */
type Shape = "square" | "diamond" | "circle" | "triangle" | "down";
const SHAPES: Record<string, Shape> = { fishbot: "square", fixed_gear: "diamond", gliders: "circle", mobile_gear: "triangle", shelf_fleet: "down" };
const shapeOf = (s: number): Shape => SHAPES[DOC?.source_ids[s] ?? ""] ?? "circle";
/** Outlines on a unit square (y down); the circle is drawn as a circle. */
const OUTLINES: Record<Exclude<Shape, "circle">, [number, number][]> = {
  square: [[-0.82, -0.82], [0.82, -0.82], [0.82, 0.82], [-0.82, 0.82]],
  diamond: [[0, -1.15], [1.15, 0], [0, 1.15], [-1.15, 0]],
  triangle: [[0, -1.15], [1.1, 0.8], [-1.1, 0.8]],
  down: [[0, 1.15], [1.1, -0.8], [-1.1, -0.8]],
};

/** Bottom temperature on one fixed scale, colors after cmocean's thermal (Thyng et al. 2016), as on the 3D page. */
const T_LO = 4;
const T_HI = 24;
const THERMAL = ["#042333", "#2c3395", "#744992", "#b15f82", "#eb7655", "#fbb43d", "#e8fa5b"];
const DEEP_M = 200;

/** Surface minus bottom on the lab's difference ramp (teal, butter zero, plum; as the ocean-models page), -6 to +6
 * deg C, one stop per 2 deg C. Fixed: never rescaled. */
const SB_MAX = 6;
const DIFF_RAMPS = {
  light: ["#2a8582", "#67b3ae", "#aedfda", "#fbf4c5", "#c9b6e0", "#9a83b8", "#644d82"],
  dark: ["#6bd6cd", "#1d968e", "#144945", "#1f2433", "#352947", "#7d63a2", "#ba9fe3"],
};
const diffStops = () => (document.documentElement.dataset.theme === "light" ? DIFF_RAMPS.light : DIFF_RAMPS.dark);
const NO_SURFACE = "#a3a3a3";

const params = new URLSearchParams(location.search);
type Mode = "cover" | "temp";
let MODE: Mode = params.get("show") === "temp" ? "temp" : "cover";
/** What colors the map in Temperature mode: the bottom temperature, or surface minus bottom (the link's color=sb). */
let COLOR: "bottom" | "sb" = params.get("color") === "sb" ? "sb" : "bottom";
const defaultSpan = (m: Mode) => (m === "temp" ? 7 : 30);
let SPAN = params.get("span") === "7" ? 7 : params.get("span") === "30" ? 30 : defaultSpan(MODE);

let DOC: FleetDoc | null = null;
let RECS: Rec[] = [];
let LOADING: Promise<void> | null = null;
let ON = false;
let HOST: { syncUrl(): void; redrawStatus(): void } | null = null;
let EL: HTMLElement | null = null;

/** The window in days (30, or 7 zoomed in). */
export const span = (): number => SPAN;
/** The view's part of the page's link: show=temp in Temperature mode, span where it differs from the mode's own. */
export function linkParams(): [string, string][] {
  const out: [string, string][] = [];
  if (MODE === "temp") out.push(["show", "temp"]);
  if (MODE === "temp" && COLOR === "sb") out.push(["color", "sb"]);
  if (SPAN !== defaultSpan(MODE)) out.push(["span", String(SPAN)]);
  return out;
}

/* ---------- Satellite surface temperature ---------- */

type DayModel = { wide?: string; sst?: { wide: string; cells?: number } };
type DayIndex = { day: string; models: { doppio?: DayModel }; sst?: { night: [string, string] | null } };
/** Per UTC day: the satellite value of each DOPPIO water cell (NaN: cloud), and the night's span; null: no night file. */
const NIGHTS = new Map<string, { sat: Float32Array; night: [string, string] | null } | null>();
let CENTERS: { lon: Float32Array; lat: Float32Array; bins: Map<string, number[]> } | null = null;
let SST_LOADING: Promise<void> | null = null;
let SST_FAILED = false;
const NEAR_DEG = 0.05;
const COS40 = Math.cos((40 * Math.PI) / 180);
const binKey = (x: number, y: number) => `${Math.floor(x / NEAR_DEG)}|${Math.floor(y / NEAR_DEG)}`;

/** DOPPIO's cell centers (the decoder's: the mean of each cell's nodes), binned for the nearest-center search. */
async function loadCenters(path: string): Promise<void> {
  const c = await loadCells(path);
  const [lon, lat] = [c.cx, c.cy];
  const bins = new Map<string, number[]>();
  for (let e = 0; e < c.m; e++) {
    const k = binKey(lon[e] * COS40, lat[e]);
    const b = bins.get(k);
    if (b) b.push(e);
    else bins.set(k, [e]);
  }
  CENTERS = { lon, lat, bins };
}

/** The satellite nights of the file's days (the tile store's day indexes and DOPPIO's sst files), once. */
function loadSst(): Promise<void> {
  SST_LOADING ??= (async () => {
    const end = Date.parse(DOC!.generated_at.slice(0, 10));
    const ds = Array.from({ length: 31 }, (_, i) => isoDay(end - i * dayMs));
    const archived = (await loadShelfJson<{ days: Record<string, boolean> }>("days.json")).days; // only these have an index
    const idx = await Promise.all(ds.filter((d) => archived[d]).map((d) => loadShelfJson<DayIndex>(`days/${d}/index.json`).catch(() => null)));
    const withSst = idx.filter((x): x is DayIndex => !!x?.models.doppio?.sst?.wide);
    const got = new Map<string, { sat: Float32Array; night: [string, string] | null }>();
    if (withSst.length) {
      await loadCenters(withSst[0].models.doppio!.wide!);
      await Promise.all(withSst.map(async (x) => {
        const v = await loadValues(x.models.doppio!.sst!.wide).catch(() => null);
        const f = v?.f.sat;
        if (!v || !f || v.m !== CENTERS!.lon.length) return; // not on the same cells: no value rather than a wrong one
        const sat = new Float32Array(v.m);
        for (let e = 0; e < v.m; e++) sat[e] = f.q[e] === 255 ? NaN : f.offset + f.q[e] * f.scale;
        got.set(x.day, { sat, night: x.sst?.night ?? null });
      }));
    }
    for (const d of ds) NIGHTS.set(d, got.get(d) ?? null); // all at once, so no record caches a night still loading
  })().catch((err) => {
    SST_FAILED = true;
    console.error("bottom view: satellite SST", err);
  });
  return SST_LOADING;
}

/** The DOPPIO cell nearest a position (within NEAR_DEG, scaled), or -1. */
function cellAt(lon: number, lat: number): number {
  if (!CENTERS) return -1;
  const [x, y] = [lon * COS40, lat];
  const [bx, by] = [Math.floor(x / NEAR_DEG), Math.floor(y / NEAR_DEG)];
  let [best, bd] = [-1, NEAR_DEG * NEAR_DEG];
  for (let i = -1; i <= 1; i++)
    for (let j = -1; j <= 1; j++)
      for (const e of CENTERS.bins.get(`${bx + i}|${by + j}`) ?? []) {
        const d = (CENTERS.lon[e] * COS40 - x) ** 2 + (CENTERS.lat[e] - y) ** 2;
        if (d <= bd) [best, bd] = [e, d];
      }
  return best;
}

/** A record's surface value: the satellite's night on its UTC day in its DOPPIO cell; null where there is none. */
const SURF = new WeakMap<Rec, number | null>();
function surfaceOf(r: Rec): number | null {
  if (SURF.has(r)) return SURF.get(r)!;
  const night = NIGHTS.get(r.day);
  if (night === undefined) return null; // not loaded yet: not cached
  const e = night ? cellAt(r.lon, r.lat) : -1;
  const v = e >= 0 && night && Number.isFinite(night.sat[e]) ? night.sat[e] : null;
  SURF.set(r, v);
  return v;
}
/** Why a record has no surface value, for the popup. */
function noSurfaceWhy(r: Rec): string {
  const night = NIGHTS.get(r.day);
  if (night === undefined) return SST_FAILED ? "the satellite nights did not load" : "loading the satellite nights";
  if (night === null) return "no satellite night file for this day";
  return cellAt(r.lon, r.lat) < 0 ? "outside DOPPIO's water cells" : "cloud over this cell that night";
}

async function load(): Promise<void> {
  LOADING ??= getJson<FleetDoc>(`${DATA}/fleet.json`).then((doc) => {
    DOC = doc;
    const r = doc.records;
    RECS = r.s.map((s, i) => ({ s, p: doc.providers[r.p[i]] ?? "", day: r.day[i], lat: r.lat[i], lon: r.lon[i], t: r.t[i], z: r.z[i], h: r.h[i], n: r.n[i], obs: r.obs[i], seen: r.seen[i] }));
  });
  return LOADING;
}

const dayMs = 86400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** The days in the window, oldest first, ending on the file's day. */
function days(): string[] {
  const end = Date.parse(DOC!.generated_at.slice(0, 10));
  return Array.from({ length: SPAN }, (_, i) => isoDay(end - (SPAN - 1 - i) * dayMs));
}
const inWindow = (): Rec[] => {
  const first = days()[0];
  return RECS.filter((r) => r.day >= first);
};
const providerName = (p: string) => DOC?.provider_names[p] ?? p;

/* ---------- Map ---------- */

type Feature = { type: "Feature"; geometry: { type: "Point"; coordinates: [number, number] }; properties: Record<string, string | number | null> };
const fc = (features: Feature[]) => ({ type: "FeatureCollection" as const, features });

/** Sites (exact) and grid cells (wide): one feature per source and place, with the days observed. */
function features(): { exact: Feature[]; grid: Feature[] } {
  const g = DOC!.grid_deg;
  const sites = new Map<string, { s: number; lat: number; lon: number; days: Set<string>; n: number; last: Rec; providers: Set<string> }>();
  const cells = new Map<string, { s: number; lat: number; lon: number; days: Set<string>; sites: Set<string>; n: number }>();
  for (const r of inWindow()) {
    const sk = `${r.s}|${r.lat.toFixed(3)}|${r.lon.toFixed(3)}`;
    const site = sites.get(sk) ?? { s: r.s, lat: r.lat, lon: r.lon, days: new Set(), n: 0, last: r, providers: new Set() };
    site.days.add(r.day);
    site.n += r.n;
    site.providers.add(providerName(r.p));
    if (r.day >= site.last.day) site.last = r;
    sites.set(sk, site);
    const [cy, cx] = [Math.floor(r.lat / g), Math.floor(r.lon / g)];
    const ck = `${r.s}|${cy}|${cx}`;
    const cell = cells.get(ck) ?? { s: r.s, lat: (cy + 0.5) * g, lon: (cx + 0.5) * g, days: new Set(), sites: new Set(), n: 0 };
    cell.days.add(r.day);
    cell.sites.add(sk);
    cell.n += r.n;
    cells.set(ck, cell);
  }
  const src = (s: number) => DOC!.sources[s]?.name ?? "";
  return {
    exact: [...sites.values()].map((v) => ({
      type: "Feature", geometry: { type: "Point", coordinates: [v.lon, v.lat] },
      properties: { s: v.s, source: src(v.s), days: v.days.size, n: v.n, providers: [...v.providers].join(", "), lastDay: v.last.day, t: v.last.t, z: v.last.z },
    })),
    grid: [...cells.values()].map((v) => ({
      type: "Feature", geometry: { type: "Point", coordinates: [v.lon, v.lat] },
      properties: { s: v.s, source: src(v.s), days: v.days.size, sites: v.sites.size, n: v.n },
    })),
  };
}

/** Temperature mode: each source and site's newest record in the window that has a temperature, with its age as a
 * fraction of the window (0 on the file's day). */
function tempFeatures(): Feature[] {
  const end = Date.parse(DOC!.generated_at.slice(0, 10));
  const sites = new Map<string, { last: Rec; days: Set<string> }>();
  for (const r of inWindow()) {
    if (r.t == null) continue;
    const sk = `${r.s}|${r.lat.toFixed(3)}|${r.lon.toFixed(3)}`;
    const site = sites.get(sk);
    if (!site) sites.set(sk, { last: r, days: new Set([r.day]) });
    else {
      site.days.add(r.day);
      if (r.obs > site.last.obs) site.last = r;
    }
  }
  return [...sites.values()].map(({ last: r, days: d }) => {
    const ageDays = Math.max(0, Math.round((end - Date.parse(r.day)) / dayMs));
    const surf = surfaceOf(r);
    return {
      type: "Feature", geometry: { type: "Point", coordinates: [r.lon, r.lat] },
      properties: {
        s: r.s, source: DOC!.sources[r.s]?.name ?? "", provider: providerName(r.p), shape: `fleet-${shapeOf(r.s)}`,
        t: r.t, z: r.z, deep: r.z != null && r.z > DEEP_M ? 1 : 0, day: r.day, ageDays,
        age: SPAN > 1 ? Math.min(1, ageDays / (SPAN - 1)) : 0, days: d.size,
        surf, sb: surf != null && r.t != null ? surf - r.t : null, why: surf == null ? noSurfaceWhy(r) : "",
      },
    };
  });
}

/** A marker as a signed-distance image (MapLibre's sdf icons: edge at 0.75, 8 px of distance per unit), so one image
 * per shape takes any color and a halo. */
function sdfImage(shape: Shape): { width: number; height: number; data: Uint8Array } {
  const [size, radius] = [48, 13];
  const data = new Uint8Array(size * size * 4);
  const poly = shape === "circle" ? null : OUTLINES[shape].map(([x, y]) => [size / 2 + x * radius, size / 2 + y * radius]);
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const [px, py] = [i + 0.5, j + 0.5];
      let d: number; // positive outside
      if (!poly) d = Math.hypot(px - size / 2, py - size / 2) - radius;
      else {
        let inside = false;
        let dmin = Infinity;
        for (let k = 0, l = poly.length - 1; k < poly.length; l = k++) {
          const [ax, ay] = poly[l];
          const [bx, by] = poly[k];
          if ((by > py) !== (ay > py) && px < ((ax - bx) * (py - by)) / (ay - by) + bx) inside = !inside;
          const [ex, ey] = [bx - ax, by - ay];
          const u = Math.max(0, Math.min(1, ((px - ax) * ex + (py - ay) * ey) / (ex * ex + ey * ey)));
          dmin = Math.min(dmin, Math.hypot(px - ax - u * ex, py - ay - u * ey));
        }
        d = inside ? -dmin : dmin;
      }
      const o = (j * size + i) * 4;
      data[o] = data[o + 1] = data[o + 2] = 255;
      data[o + 3] = Math.round(255 * Math.max(0, Math.min(1, 0.75 - d / 8)));
    }
  }
  return { width: size, height: size, data };
}

const LAYERS = ["fleet-grid", "fleet-exact"] as const;
const TEMP_LAYER = "fleet-temp";
const colorExpr = () => ["match", ["get", "s"], ...[0, 1, 2, 3, 4].flatMap((i) => [i, color(i)]), color(0)];
const tempExpr = () => COLOR === "sb"
  ? ["case", ["==", ["get", "sb"], null], NO_SURFACE,
    ["interpolate", ["linear"], ["get", "sb"], ...diffStops().flatMap((c, k) => [-SB_MAX + (k * 2 * SB_MAX) / (diffStops().length - 1), c])]]
  : ["interpolate", ["linear"], ["get", "t"], ...THERMAL.flatMap((c, k) => [T_LO + (k * (T_HI - T_LO)) / (THERMAL.length - 1), c])];
const outline = () => (document.documentElement.dataset.theme === "light" ? "#faf7f0" : "#111111");

function addTempLayer(m: import("maplibre-gl").Map): void {
  for (const shape of ["square", "diamond", "circle", "triangle", "down"] as Shape[])
    if (!m.hasImage(`fleet-${shape}`)) m.addImage(`fleet-${shape}`, sdfImage(shape), { sdf: true, pixelRatio: 2 });
  const data = fc(tempFeatures());
  const source = m.getSource(TEMP_LAYER) as { setData(d: unknown): void } | undefined;
  if (source) source.setData(data);
  else m.addSource(TEMP_LAYER, { type: "geojson", data });
  if (!m.getLayer(TEMP_LAYER))
    m.addLayer({
      id: TEMP_LAYER, type: "symbol", source: TEMP_LAYER,
      layout: {
        "icon-image": ["get", "shape"] as never,
        "icon-size": ["interpolate", ["linear"], ["zoom"], 4, 0.62, 8, 0.85, 11, 1.05] as never,
        "icon-allow-overlap": true,
        "icon-ignore-placement": true,
        "symbol-sort-key": ["-", 0, ["get", "age"]] as never, // the newest on top
      },
      paint: {
        "icon-color": tempExpr() as never,
        "icon-opacity": ["interpolate", ["linear"], ["get", "age"], 0, 1, 1, 0.35] as never,
        "icon-halo-color": ["case", ["==", ["get", "deep"], 1], "#8c8c8c", outline()] as never,
        "icon-halo-width": ["case", ["==", ["get", "deep"], 1], 2.2, 0.8] as never,
      },
    });
  else {
    m.setPaintProperty(TEMP_LAYER, "icon-halo-color", ["case", ["==", ["get", "deep"], 1], "#8c8c8c", outline()] as never);
    m.setPaintProperty(TEMP_LAYER, "icon-color", tempExpr() as never);
  }
  m.setLayoutProperty(TEMP_LAYER, "visibility", ON && MODE === "temp" ? "visible" : "none");
}

async function syncMap(): Promise<void> {
  const mapMod = await import("../map");
  const map = await mapMod.mapReady();
  const add = (m: typeof map) => {
    if (!DOC) return;
    addTempLayer(m);
    const f = features();
    const z = DOC.exact_zoom;
    for (const [id, data, min, max] of [["fleet-grid", f.grid, 0, z], ["fleet-exact", f.exact, z, 24]] as const) {
      const source = m.getSource(id) as { setData(d: unknown): void } | undefined;
      if (source) source.setData(fc(data as Feature[]));
      else m.addSource(id, { type: "geojson", data: fc(data as Feature[]) });
      if (!m.getLayer(id))
        m.addLayer({
          id, type: "circle", source: id, minzoom: min, maxzoom: max,
          paint: {
            "circle-color": colorExpr() as never,
            "circle-opacity": 0.75,
            "circle-radius": ["interpolate", ["linear"], ["get", "days"], 1, id === "fleet-grid" ? 3 : 2.5, 30, id === "fleet-grid" ? 9 : 7] as never,
            "circle-stroke-width": 0.6,
            "circle-stroke-color": outline(),
          },
        });
      else m.setPaintProperty(id, "circle-color", colorExpr() as never);
      m.setLayoutProperty(id, "visibility", ON && MODE === "cover" ? "visible" : "none");
    }
  };
  if (!HOOKED) {
    HOOKED = true;
    mapMod.onStyle((m) => add(m)); // again after a theme change replaces the style
    map.on("click", TEMP_LAYER, (e) => {
      const p = e.features?.[0]?.properties as Record<string, string | number | null> | undefined;
      if (!p) return;
      const age = Number(p.ageDays);
      const when = `${new Date(`${p.day}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })} (${age === 0 ? "the file's day" : `${age} day${age === 1 ? "" : "s"} before the file`})`;
      void popup(map, e.lngLat,
        `<b>${escHtml(String(p.source))}</b>: ${escHtml(String(p.provider))}<br>` +
        `${Number(p.t).toFixed(1)} &deg;C${p.z != null ? ` at ${Math.round(Number(p.z))} m` : ""}, ${when}.<br>` +
        (p.surf != null
          ? `Surface (satellite, that night): ${Number(p.surf).toFixed(1)} &deg;C; surface minus bottom ${signed(round1(p.surf) - round1(p.t))} &deg;C.<br>`
          : `Surface: none (${escHtml(String(p.why))}).<br>`) +
        `<small>${Number(p.days) === 1 ? "The only day" : `The newest of ${p.days} days`} at this site in the last ${SPAN}.</small>`);
    });
    map.on("mouseenter", TEMP_LAYER, () => (map.getCanvas().style.cursor = "pointer"));
    map.on("mouseleave", TEMP_LAYER, () => (map.getCanvas().style.cursor = ""));
    for (const id of LAYERS) {
      map.on("click", id, (e) => {
        const p = e.features?.[0]?.properties as Record<string, string | number | null> | undefined;
        if (!p) return;
        void popup(map, e.lngLat, id === "fleet-grid"
          ? `<b>${escHtml(String(p.source))}</b><br>${p.sites} site${p.sites === 1 ? "" : "s"} in this ${DOC!.grid_deg}&deg; cell; ${p.days} of the last ${SPAN} days observed. Zoom in for the sites.`
          : `<b>${escHtml(String(p.source))}</b>: ${escHtml(String(p.providers))}<br>${p.days} of the last ${SPAN} days observed; last ${p.lastDay}${p.t != null ? `, ${Number(p.t).toFixed(1)} &deg;C` : ""}${p.z != null ? ` at ${Math.round(Number(p.z))} m` : ""}.`);
      });
      map.on("mouseenter", id, () => (map.getCanvas().style.cursor = "pointer"));
      map.on("mouseleave", id, () => (map.getCanvas().style.cursor = ""));
    }
  }
  // isStyleLoaded is false while tiles load, and onStyle runs only on a later style load: draw when the map is idle.
  if (map.isStyleLoaded()) add(map);
  else map.once("idle", () => add(map));
}
let HOOKED = false;

async function popup(map: import("maplibre-gl").Map, at: import("maplibre-gl").LngLat, html: string): Promise<void> {
  const { default: maplibregl } = await import("maplibre-gl");
  new maplibregl.Popup({ closeButton: true, maxWidth: "260px", className: "fleet-pop" }).setLngLat(at).setHTML(html).addTo(map);
}

/* ---------- Panel ---------- */

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
/** A value to the one decimal the popup shows, so a difference of two shown values matches them. */
const round1 = (x: unknown) => Number(Number(x).toFixed(1));
/** "+0.4", "−1.2" (a true minus sign), "0.0" (no sign on what rounds to zero). */
function signed(x: number, digits = 1): string {
  const r = Math.abs(x).toFixed(digits);
  return `${Number(r) === 0 ? "" : x > 0 ? "+" : "&minus;"}${r}`;
}
const hoursText = (h: number) => (h < 48 ? `${Math.round(h)} h` : `${(h / 24).toFixed(h < 240 ? 1 : 0)} days`);

/** Per source: the newest reading's age (the latest run's), and the median delay of the records first held after
 * the file began (a backlog held by the first run has no arrival time). */
function timeliness(i: number): { newest: string; delay: string } {
  const id = DOC!.source_ids[i];
  const run = DOC!.runs[DOC!.runs.length - 1];
  const t = run?.newest[id];
  const newest = t ? `newest ${hoursText((Date.parse(DOC!.generated_at) - Date.parse(t)) / 3.6e6)} old` : "no records";
  const lags = RECS.filter((r) => r.s === i && r.seen != null).map((r) => (r.seen as number) - r.obs);
  const m = median(lags);
  const delay = m != null && lags.length >= 5
    ? `median delay ${hoursText(m)} (${lags.length} records)`
    : `delay measured from ${new Date(DOC!.started).toLocaleDateString("en-US", { month: "short", day: "numeric" })}`;
  return { newest, delay };
}

/** Rows: each source, then its providers where it has more than one. */
function rows(recs: Rec[]): { s: number; p: string | null; label: string }[] {
  const out: { s: number; p: string | null; label: string }[] = [];
  DOC!.sources.forEach((src, s) => {
    out.push({ s, p: null, label: src.name });
    const provs = [...new Set(recs.filter((r) => r.s === s).map((r) => r.p))].sort();
    if (provs.length > 1) for (const p of provs) out.push({ s, p, label: providerName(p) });
  });
  return out;
}

function stripSvg(recs: Rec[]): string {
  const ds = days();
  const rs = rows(recs);
  const [labelW, cell, rowH, top] = [190, Math.max(6, Math.min(64, 560 / ds.length)), 15, 16];
  const w = labelW + ds.length * cell + 4;
  const h = top + rs.length * rowH + 4;
  const count = new Map<string, number>();
  for (const r of recs) {
    for (const k of [`${r.s}||${r.day}`, `${r.s}|${r.p}|${r.day}`]) count.set(k, (count.get(k) ?? 0) + 1);
  }
  const max = Math.max(1, ...count.values());
  const shade = (n: number) => 0.18 + (0.82 * Math.log1p(n)) / Math.log1p(max);
  let svg = "";
  ds.forEach((d, j) => {
    const x = labelW + j * cell;
    const dt = new Date(`${d}T12:00:00Z`);
    if (SPAN === 7 || j === 0 || dt.getUTCDay() === 1) // every day zoomed in; Mondays across the month
      svg += `<text x="${x + cell / 2}" y="10" text-anchor="middle" class="fleet-tick">${dt.getUTCMonth() + 1}/${dt.getUTCDate()}</text>`;
  });
  rs.forEach((row, k) => {
    const y = top + k * rowH;
    svg += `<text x="${row.p ? 12 : 0}" y="${y + rowH - 4}" class="${row.p ? "fleet-sub" : "fleet-row"}">${escHtml(row.label)}</text>`;
    svg += `<line x1="${labelW}" x2="${labelW + ds.length * cell}" y1="${y + rowH - 0.5}" y2="${y + rowH - 0.5}" class="fleet-rule"/>`;
    ds.forEach((d, j) => {
      const n = count.get(`${row.s}|${row.p ?? ""}|${d}`) ?? 0;
      if (!n) return;
      svg += `<rect x="${labelW + j * cell + 0.5}" y="${y + 2}" width="${cell - 1}" height="${rowH - 4}" fill="${color(row.s)}" fill-opacity="${shade(n).toFixed(2)}"><title>${escHtml(row.label)}, ${d}: ${n} site-day${n === 1 ? "" : "s"}</title></rect>`;
    });
  });
  return `<svg class="fleet-strip" viewBox="0 0 ${w} ${h}" width="${w}" role="img" aria-label="Records per source and day">${svg}</svg>`;
}

function depthSvg(recs: Rec[]): string {
  const src = DOC!.sources;
  const zs = recs.map((r) => r.z).filter((z): z is number => z != null);
  const zmax = Math.max(50, ...zs);
  const [labelW, plotW, rowH, top] = [190, 560, 22, 6];
  const x = (z: number) => labelW + (Math.sqrt(z) / Math.sqrt(zmax)) * plotW;
  const h = top + src.length * rowH + 22;
  let svg = "";
  const ticks = [0, 10, 25, 50, 100, 200, 400, 800, 1600].filter((t) => t <= zmax);
  for (const t of ticks) svg += `<line x1="${x(t)}" x2="${x(t)}" y1="${top}" y2="${h - 16}" class="fleet-rule"/><text x="${x(t)}" y="${h - 4}" text-anchor="middle" class="fleet-tick">${t}</text>`;
  src.forEach((s, i) => {
    const y = top + i * rowH;
    svg += `<text x="0" y="${y + rowH / 2 + 4}" class="fleet-row">${escHtml(s.name)}</text>`;
    let k = 0;
    for (const r of recs) {
      if (r.s !== i || r.z == null) continue;
      const jitter = ((k++ * 7919) % 13) / 13 - 0.5; // a fixed spread, so a redraw does not move the dots
      svg += `<circle cx="${x(r.z).toFixed(1)}" cy="${(y + rowH / 2 + jitter * (rowH - 8)).toFixed(1)}" r="1.8" fill="${color(i)}" fill-opacity="0.45"/>`;
    }
  });
  return `<svg class="fleet-depth" viewBox="0 0 ${labelW + plotW + 10} ${h}" width="${labelW + plotW + 10}" role="img" aria-label="Depth of each record, meters, by source">${svg}</svg>`;
}

/** A source's marker as an SVG path around (cx, cy), radius r. */
function shapePath(shape: Shape, cx: number, cy: number, r: number): string {
  if (shape === "circle") return `M${cx - r},${cy}a${r},${r} 0 1,0 ${2 * r},0a${r},${r} 0 1,0 ${-2 * r},0Z`;
  return `M${OUTLINES[shape].map(([x, y]) => `${(cx + x * r).toFixed(1)},${(cy + y * r).toFixed(1)}`).join("L")}Z`;
}

/** Temperature against depth: one marker per record, shape and color by source; the window's records strong, the rest
 * of the file's 30 days faint (when the window is shorter). */
function tempDepthSvg(recs: Rec[]): string {
  const pts = RECS.filter((r) => r.t != null && r.z != null) as (Rec & { t: number; z: number })[];
  if (!pts.length) return `<p class="note">No record with both a temperature and a depth.</p>`;
  const tlo = Math.min(T_LO, Math.floor(Math.min(...pts.map((r) => r.t))));
  const thi = Math.max(T_HI, Math.ceil(Math.max(...pts.map((r) => r.t))));
  const zmax = Math.max(50, ...pts.map((r) => r.z));
  const [left, plotW, top, plotH] = [44, 600, 8, 300];
  const x = (t: number) => left + ((t - tlo) / (thi - tlo)) * plotW;
  const y = (z: number) => top + (Math.sqrt(z) / Math.sqrt(zmax)) * plotH;
  let svg = "";
  for (const z of [0, 10, 25, 50, 100, 200, 400, 800, 1600].filter((z) => z <= zmax))
    svg += `<line x1="${left}" x2="${left + plotW}" y1="${y(z)}" y2="${y(z)}" class="fleet-rule"/><text x="${left - 5}" y="${y(z) + 3}" text-anchor="end" class="fleet-tick">${z}</text>`;
  for (let t = Math.ceil(tlo / 2) * 2; t <= thi; t += 2)
    svg += `<line x1="${x(t)}" x2="${x(t)}" y1="${top}" y2="${top + plotH}" class="fleet-rule"/><text x="${x(t)}" y="${top + plotH + 13}" text-anchor="middle" class="fleet-tick">${t}</text>`;
  svg += `<line x1="${left}" x2="${left + plotW}" y1="${y(DEEP_M)}" y2="${y(DEEP_M)}" class="fleet-deep"/>`;
  const inside = new Set(recs);
  // The window's records with a satellite night: a thin line from the surface value at 0 m down to the record.
  let nSurf = 0;
  for (const r of pts) {
    if (!inside.has(r)) continue;
    const s = surfaceOf(r);
    if (s == null) continue;
    nSurf++;
    svg += `<line x1="${x(s).toFixed(1)}" y1="${top}" x2="${x(r.t).toFixed(1)}" y2="${y(r.z).toFixed(1)}" stroke="${color(r.s)}" stroke-opacity="0.16" stroke-width="0.8"/>`;
  }
  for (const r of pts) {
    if (!inside.has(r)) continue;
    const s = surfaceOf(r);
    if (s != null) svg += `<path d="${shapePath(shapeOf(r.s), x(s), top + 4, 2.6)}" fill="none" stroke="${color(r.s)}" stroke-opacity="0.8" stroke-width="1"/>`;
  }
  SURF_SHOWN = nSurf;
  // The faint ones first, so the window's records sit on top.
  for (const strong of [false, true]) {
    if (strong === false && SPAN >= 30) continue;
    for (const r of pts) {
      if (inside.has(r) !== strong) continue;
      svg += `<path d="${shapePath(shapeOf(r.s), x(r.t), y(r.z), strong ? 2.6 : 2)}" fill="${color(r.s)}" fill-opacity="${strong ? 0.75 : 0.16}"/>`;
    }
  }
  const h = top + plotH + 20;
  return `<svg class="fleet-depth" viewBox="0 0 ${left + plotW + 10} ${h}" width="${left + plotW + 10}" role="img" aria-label="Temperature against depth of each record, by source">${svg}</svg>`;
}

let SURF_SHOWN = 0;

/** The map's key in Temperature mode: the fixed color scale and the marker per source. */
function tempKeyHtml(): string {
  const sb = COLOR === "sb";
  const ramp = sb ? diffStops() : THERMAL;
  const [lo, hi, step] = sb ? [-SB_MAX, SB_MAX, 2] : [T_LO, T_HI, 4];
  const stops = ramp.map((c, k) => `<stop offset="${(k / (ramp.length - 1)).toFixed(3)}" stop-color="${c}"/>`).join("");
  const [w, left] = [300, 8];
  let ticks = "";
  for (let t = lo; t <= hi; t += step) {
    const xx = left + ((t - lo) / (hi - lo)) * w;
    ticks += `<line x1="${xx}" x2="${xx}" y1="12" y2="16" class="fleet-rule"/><text x="${xx}" y="26" text-anchor="middle" class="fleet-tick">${sb ? signed(t, 0) : t}</text>`;
  }
  const bar = `<svg class="fleet-scale" viewBox="0 0 ${w + 2 * left} 30" width="${w + 2 * left}" role="img" aria-label="Color scale, ${lo} to ${hi} degrees Celsius"><defs><linearGradient id="fleet-ramp">${stops}</linearGradient></defs><rect x="${left}" y="0" width="${w}" height="12" fill="url(#fleet-ramp)"/>${ticks}</svg>`;
  const label = sb
    ? `&deg;C, surface minus bottom (teal: surface colder; beyond &plusmn;${SB_MAX} the end colors)`
    : `&deg;C on the map (below ${T_LO} and above ${T_HI} take the end colors)`;
  const none = sb ? `<span><svg class="fleet-glyph" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><rect x="2" y="2" width="8" height="8" fill="${NO_SURFACE}"/></svg>no surface value (cloud, or no night file)</span>` : "";
  const glyph = (s: number) => `<svg class="fleet-glyph" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="${shapePath(shapeOf(s), 6, 6, 4.2)}" fill="${color(s)}"/></svg>`;
  const deep = `<svg class="fleet-glyph" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><circle cx="6" cy="6" r="3.6" fill="none" stroke="#8c8c8c" stroke-width="2"/></svg>`;
  const colorSwitch = `<span class="tabs" role="group" aria-label="Map color"><button class="tab" type="button" data-color="bottom" aria-pressed="${!sb}">Bottom</button><button class="tab" type="button" data-color="sb" aria-pressed="${sb}">Surface &minus; bottom</button></span>`;
  return `<div class="fleet-key-row">${colorSwitch}<span class="fleet-key-label">${label}</span>${bar}</div>` +
    `<div class="fleet-key-row fleet-shapes">${DOC!.sources.map((s, i) => `<span>${glyph(i)}${escHtml(s.name)}</span>`).join("")}<span>${deep}deeper than ${DEEP_M} m (gray ring)</span>${none}</div>`;
}

function tableHtml(recs: Rec[]): string {
  const body = DOC!.sources.map((s, i) => {
    const mine = recs.filter((r) => r.s === i);
    const sites = new Set(mine.map((r) => `${r.lat.toFixed(3)}|${r.lon.toFixed(3)}`)).size;
    const daysSeen = new Set(mine.map((r) => r.day)).size;
    const t = timeliness(i);
    return `<tr><th scope="row"><span class="fleet-key" style="background:${color(i)}"></span>${escHtml(s.name)}<br><small>${escHtml(s.operator)}; ${escHtml(s.cadence)}</small></th>` +
      `<td>${mine.length.toLocaleString("en-US")}</td><td>${sites.toLocaleString("en-US")}</td><td>${daysSeen} of ${SPAN}</td>` +
      `<td>${t.newest}<br><small>${t.delay}</small></td></tr>`;
  }).join("");
  return `<table class="fleet-table"><caption>Bottom observations, last ${SPAN} days: records per source and site, and how current each source is</caption>` +
    `<thead><tr><th>Source</th><th>Site-days</th><th>Sites</th><th>Days</th><th>Timeliness</th></tr></thead><tbody>${body}</tbody></table>`;
}

/** What each source is, and what its depth means. */
function sourcesHtml(): string {
  const meaning: Record<string, string> = {
    grid: "the grid cell's depth (a daily mean of the readings in it)",
    seabed: "the sensor's pressure: on the seabed",
    "deepest point": "the deepest reading, which may sit above the seabed",
  };
  return `<ul class="fleet-sources">${DOC!.sources.map((s, i) => {
    const over = s.overlaps.length ? ` Includes the ${s.overlaps.map((o) => DOC!.sources.find((x) => x.id === o)?.name ?? o).join(" and the ")}; counted apart.` : "";
    return `<li><span class="fleet-key" style="background:${color(i)}"></span><a href="${s.info_url}">${escHtml(s.name)}</a> (${escHtml(s.operator)}). ${escHtml(s.note)} Depth: ${meaning[s.depth_meaning] ?? escHtml(s.depth_meaning)}.${over}</li>`;
  }).join("")}</ul>`;
}

function render(): void {
  if (!EL || !DOC) return;
  const recs = inWindow();
  const ds = days();
  const temp = MODE === "temp";
  const range = `${ds[0]} to ${ds[ds.length - 1]}, UTC`;
  const tdepth = temp ? tempDepthSvg(recs) : "";
  const sstNote = !temp ? "" : !SST_DONE
    ? " Loading the satellite nights."
    : SST_FAILED
      ? "; the satellite nights did not load"
      : SURF_SHOWN
      ? `; hollow at 0 m: the satellite's night SST in the record's DOPPIO cell, ${SURF_SHOWN} of the window's records (the rest under cloud or without a night file)`
      : "; no satellite night SST for the window's records (cloud, or no night file yet)";
  EL.innerHTML =
    `<h2 class="station-group">Bottom temperature from fishing gear and gliders</h2>` +
    `<div class="fleet-bar"><p class="note">${temp
      ? `Each site's newest bottom temperature over the last ${SPAN} days (${range}), as each source reported it. Sources report hours to days late (the table's timeliness), so the last few days are thin. No averages across sites or sources.`
      : `Where and when each source reported over the last ${SPAN} days (${range}), and how long its records took to reach this page. Coverage only: no comparison with the models here.`}</p>` +
    `<span class="fleet-switches"><span class="tabs" role="group" aria-label="Show"><button class="tab" type="button" data-mode="cover" aria-pressed="${!temp}">Coverage</button><button class="tab" type="button" data-mode="temp" aria-pressed="${temp}">Temperature</button></span>` +
    `<span class="tabs" role="group" aria-label="Window"><button class="tab" type="button" data-span="30" aria-pressed="${SPAN === 30}">30 days</button><button class="tab" type="button" data-span="7" aria-pressed="${SPAN === 7}">7 days</button></span></span></div>` +
    (temp ? tempKeyHtml() : "") +
    `<figure class="fleet-fig"><figcaption>Site-days per source and day (darker: more)</figcaption><div class="fleet-scroll">${stripSvg(recs)}</div></figure>` +
    (temp
      ? `<figure class="fleet-fig"><figcaption>Temperature (&deg;C) against depth (meters, square-root scale)${SPAN < 30 ? `; faint: the rest of the last 30 days` : ""}; dashed: ${DEEP_M} m${SST_DONE ? sstNote : ""}</figcaption><div class="fleet-scroll">${tdepth}</div></figure>` +
        `<p class="note">On the map: one marker per source and site, its newest record in the window, fainter the older it is; exact positions at every zoom (FIShBOT's are its own grid cells). A temperature belongs to its depth: on the slope a few kilometers span hundreds of meters.` +
        ` The surface is the satellite's night sea surface temperature (NOAA ACSPO L3S-LEO, the skin of the water), the mean of the clear pixels in DOPPIO's 7 km cell on the record's UTC day; up to a day apart from the record, and none where cloud hid the sea.${SST_DONE ? "" : sstNote}</p>`
      : `<figure class="fleet-fig"><figcaption>Depth of each record, meters (square-root scale)</figcaption><div class="fleet-scroll">${depthSvg(recs)}</div></figure>` +
        `<p class="note">On the map: one dot per source and site, larger for more days observed; zoomed out, sites are gathered into ${DOC.grid_deg}&deg; cells per source. Positions as each source serves them.</p>`) +
    sourcesHtml();
  const redraw = () => {
    render();
    void syncMap();
    HOST?.syncUrl();
  };
  EL.querySelectorAll<HTMLButtonElement>("[data-span]").forEach((b) =>
    b.addEventListener("click", (ev) => {
      ev.stopPropagation(); // the sections' own tab handler expects a station around a tab
      SPAN = Number(b.dataset.span) === 7 ? 7 : 30;
      redraw();
    }),
  );
  EL.querySelectorAll<HTMLButtonElement>("[data-color]").forEach((b) =>
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      COLOR = b.dataset.color === "sb" ? "sb" : "bottom";
      redraw();
    }),
  );
  EL.querySelectorAll<HTMLButtonElement>("[data-mode]").forEach((b) =>
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const m: Mode = b.dataset.mode === "temp" ? "temp" : "cover";
      if (m === MODE) return;
      MODE = m;
      SPAN = defaultSpan(m); // each mode opens on its own window: 7 days for the values, 30 for the coverage
      redraw();
      if (m === "temp") withSst();
    }),
  );
  HOST?.redrawStatus();
}

/** The status column in the Bottom view: the sources, their counts in the window and their timeliness. */
export function statusHtml(): string {
  if (!DOC) return `<p class="note">Loading the bottom observations.</p>`;
  return `<div class="fleet-scroll">${tableHtml(inWindow())}</div>`;
}

/** Show or hide the view: its panel in `el` (the page's section area) and its map layers. */
export async function show(on: boolean, el: HTMLElement | null, host: { syncUrl(): void; redrawStatus(): void }): Promise<void> {
  ON = on;
  HOST = host;
  if (!on) {
    if (DOC) void syncMap();
    return;
  }
  EL = el;
  if (EL && !DOC) EL.innerHTML = `<h2 class="station-group">Bottom temperature from fishing gear and gliders</h2><p class="note">Loading.</p>`;
  try {
    await load();
  } catch (err) {
    console.error(err);
    if (EL) EL.innerHTML = `<h2 class="station-group">Bottom temperature from fishing gear and gliders</h2><p class="note">The bottom observations file is unavailable.</p>`;
    return;
  }
  if (!ON) return;
  render();
  await syncMap();
  if (MODE === "temp") withSst();
}

/** Load the satellite nights (once) and draw again with them. */
let SST_DONE = false;
function withSst(): void {
  if (SST_DONE) return;
  void loadSst().then(() => {
    SST_DONE = true;
    if (!ON) return;
    render();
    void syncMap();
  });
}
