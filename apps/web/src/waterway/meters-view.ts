/** The Current meters view: every current meter and buoy current profiler on the shelf, past and present, from the
 * tile store (jobs: shelf_currents.py). Four places on the page:
 * - the map: one dot per station, gold where it reports now, a gray ring where it has stopped, a ring on the open one;
 * - the list under the map: one line per station, the reporting or the stopped ones, by default those in the map's view;
 * - the dock beside the map (in the status column's place): with no station open, the stations per source and the
 *   coverage strip (stations holding readings per month by source; a drag across months keeps the stations with
 *   readings in them, on the map and in the list); with one open, that station: its months, its hourly speed by depth,
 *   its current along the station's axis at a chosen depth (another depth drawn beside it for comparison), a summary of
 *   each depth over the window, its nearest meters, and links to its record, a CSV of the window and this view;
 * - below, a fold-out with one row per station, month by month.
 * The full station view (`full=1`) puts the open station across the page, with the map as a locator beside it and the
 * current at each depth as small multiples. The open station is in the page's address (`meter=`), so a link opens it.
 * The station list is about 0.5 MB once; a year file loads only when its station is opened. A missing hour stays blank:
 * no gap is filled, and no reading is removed. Loaded on demand by the pages that offer the view (PageParts.meters). */
import { CURRENTS_FLOOR, CURRENTS_RAMP, CURRENTS_RAMP_DARK, CURRENTS_TOP } from "@lhzn-io/timecharts/currents-ramp";
import { getJson } from "@lhzn-io/timecharts/series";
import { CHAIN_ICON, DOWNLOAD_ICON, OUT_ICON } from "../links";
import { escHtml } from "./format";

const TILES = import.meta.env.DEV ? "/tiles/shelf/v1/currents/" : "https://tiles.lhzn.blue/shelf/v1/currents/";

interface Bin { key: string; depth_m?: number; dist_m?: number; label?: string }
interface Reading { time: string; bin: string; spd_kt: number; dir_deg: number; kt: number; x_kt: number }
interface Station {
  id: string; src: string; name: string; operator: string; lat: number; lon: number; kind?: string; status: string;
  cadence_s?: number; axis_deg: number; axis: string; url?: string; project?: string;
  first: string | null; last: string | null; years: number[]; bins: Bin[]; last_obs?: Reading | null;
  /** Hours holding a reading per UTC month, from the month `from` on. */
  months?: { from: string; h: number[] } | null;
}
interface StationsDoc { generated_at: string; note: string; stations: Station[] }
interface YearDoc { id: string; year: number; t0: string; step: number; n: number; axis_deg: number; axis: string; scale: number; bins: Bin[]; kt: (number | null)[][]; x_kt: (number | null)[][] }

/** The sources in the list's order, with the names the page gives them. */
const SOURCES: [string, string][] = [
  ["coops", "NOAA CO-OPS (PORTS and current surveys)"],
  ["neracoos", "NERACOOS buoys and offshore wind buoys"],
  ["cdip", "CDIP wave buoys (hull current meter)"],
  ["ndbc", "NOAA NDBC buoy profilers"],
  ["ooi", "OOI Coastal Pioneer Array"],
];
const SHORT: Record<string, string> = { coops: "CO-OPS", neracoos: "NERACOOS", cdip: "CDIP", ndbc: "NDBC", ooi: "OOI" };

let DOC: StationsDoc | null = null;
let LOADING: Promise<void> | null = null;
let ON = false;
/** The page: its address, its status table, and its masthead and title (`station`: a station's name, or null for the
 * page's own). */
type Host = { syncUrl(): void; redrawStatus(): void; station?(name: string | null): void; places?(): void; meterBase?: string };
let HOST: Host | null = null;
/** The page's section area (the month-by-month chart), the dock beside the map, and the list under it. */
let EL: HTMLElement | null = null;
let DOCK: HTMLElement | null = null;
let LISTBOX: HTMLElement | null = null;
let PICK: Station | null = null;
/** The full station view: the open station across the page's width, the map a locator beside it (`full=1`). */
let FULL = false;
/** The window shown for the open station: "recent" (the last 30 days) or a year. */
let WINDOW: "recent" | number = "recent";
/** The open station's line: its bin, and a second bin drawn beside it (-1: none). Reset when another station opens. */
let LINE = -1;
let CMP = -1;
/** The window's hours as drawn, for the CSV. */
let SHOWN: Frame | null = null;
/** The hours of the window drawn, [first, end), after a zoom in the plots (Ctrl + scroll, drag to pan); null: all of
 * it. Reset when the window or the station changes. */
let ZOOM: [number, number] | null = null;
const ZOOM_MIN = 12;
/** The list: the reporting stations or the stopped ones, and only those in the map's view. */
let LIST: State = "live";
let LIST_IN_VIEW = true;
const YEARS = new Map<string, Promise<YearDoc | null>>();
const LIVE_DAYS = 30;

const KT_PER_MS = 1.943844;
const dark = () => document.documentElement.dataset.theme !== "light";
const css = (name: string, fallback: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
const gold = () => css("--now", "#d8a23a");
const dim = () => css("--dim", "#888888");
const overview = () => document.querySelector<HTMLElement>(".overview");
const refit = () => void import("../map").then((m) => m.refitMap());

async function load(): Promise<void> {
  LOADING ??= getJson<StationsDoc>(`${TILES}stations.json`).then((doc) => {
    DOC = doc;
    doc.stations.forEach((s) => setDigits(s.bins));
  });
  return LOADING;
}

/** A station's year file, fetched once (null where the store has none). */
function year(id: string, y: number): Promise<YearDoc | null> {
  const k = `${id}/${y}`;
  if (!YEARS.has(k)) YEARS.set(k, getJson<YearDoc>(`${TILES}${k}.json`).catch(() => null));
  return YEARS.get(k)!;
}

/** Listed by its operator as an active station. */
const live = (s: Station) => s.status === "live";
/** Hours without a reading before a listed station counts as down: enough for a buoy that sends its data a few times
 * a day. */
const DOWN_H = 72;
/** A station's state: reporting (a reading within DOWN_H of the list's time), down (listed by its operator, no reading
 * for longer), or stopped (no longer listed). Timed from the list, not the reader's clock, so a late list does not
 * mark every station down. */
type State = "live" | "down" | "ended";
function state(s: Station): State {
  if (!live(s)) return "ended";
  const at = DOC ? Date.parse(DOC.generated_at) : Date.now();
  return s.last && at - Date.parse(s.last) <= DOWN_H * 3.6e6 ? "live" : "down";
}
const reporting = (s: Station) => state(s) === "live";
/** "No readings since Jun 7, 2026 (194 days)". */
function downText(s: Station): string {
  if (!s.last) return "No readings yet";
  const days = Math.floor((Date.now() - Date.parse(s.last)) / 86400e3);
  const date = new Date(s.last).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  return `No readings since ${date} (${days} days)`;
}
const day = (iso: string | null) => (iso ? iso.slice(0, 10) : "?");
const yearOf = (iso: string | null) => (iso ? iso.slice(0, 4) : "?");
/** Decimals for each bin's depth (or distance), by station: the fewest, 0 to 2, that keep its bins' labels apart. Most
 * meters bin every meter or more; CO-OPS surveys and some profilers every 0.1 to 0.5 m. */
const DIGITS = new WeakMap<Bin, number>();
function setDigits(bins: Bin[]): void {
  const v = bins.map((b) => b.depth_m ?? b.dist_m).filter((x): x is number => x != null);
  let d = 0;
  while (d < 2 && new Set(v.map((x) => x.toFixed(d))).size < v.length) d++;
  bins.forEach((b) => DIGITS.set(b, d));
}
const meters = (b: Bin, x: number) => `${x.toFixed(DIGITS.get(b) ?? 0)} m`;
const binText = (b: Bin | undefined) =>
  !b ? "" : b.label ?? (b.depth_m != null ? meters(b, b.depth_m) : b.dist_m != null ? `${meters(b, b.dist_m)} from the meter` : `bin ${b.key}`);
/** A bin's row label: its depth or its distance from the meter in meters, else the last part of its name. */
const binShort = (b: Bin) =>
  b.depth_m != null ? meters(b, b.depth_m) : b.dist_m != null ? meters(b, b.dist_m) : (b.label?.split(",").pop()?.trim() ?? b.key);
const axisText = (s: { axis: string; axis_deg: number }) =>
  s.axis === "flood" ? `toward the flood direction (${Math.round(s.axis_deg)}° true)` : "toward true north";
const ageText = (iso: string, now: number) => {
  const h = (now - Date.parse(iso)) / 3.6e6;
  return h < 48 ? `${Math.max(0, Math.round(h))} h ago` : `${Math.round(h / 24)} days ago`;
};
/** Great-circle distance in km. */
function km(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const r = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lon - a.lon) * r) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
const latLon = (s: Station) => `${Math.abs(s.lat).toFixed(2)}° ${s.lat >= 0 ? "N" : "S"}, ${Math.abs(s.lon).toFixed(2)}° ${s.lon < 0 ? "W" : "E"}`;

/* ---------- Colors: speed on the tempo ramp, as the map's currents ---------- */

/** A speed's color (m/s): the table's nearest row in log(speed); the table's rows are close enough that no blend is
 * needed (1/64 of the ramp apart). */
function rampColor(ms: number): string {
  const table = dark() ? CURRENTS_RAMP_DARK : CURRENTS_RAMP;
  const v = Math.min(CURRENTS_TOP, Math.max(CURRENTS_FLOOR, ms));
  const i = table.findIndex(([s]) => s >= v);
  if (i <= 0) return table[i < 0 ? table.length - 1 : 0][1];
  const [s0, c0] = table[i - 1];
  const [s1, c1] = table[i];
  return Math.log(v) - Math.log(s0) < Math.log(s1) - Math.log(v) ? c0 : c1;
}

/* ---------- Map ---------- */

type Feature = { type: "Feature"; geometry: { type: "Point"; coordinates: [number, number] }; properties: Record<string, string | number> };

function features(): Feature[] {
  return (DOC?.stations ?? []).map((s) => ({
    type: "Feature",
    geometry: { type: "Point", coordinates: [s.lon, s.lat] },
    // `on`: drawn; with months chosen on the coverage strip, only the stations holding readings in them
    // `st`: 0 stopped, 1 reporting, 2 down
    properties: { id: s.id, st: { ended: 0, live: 1, down: 2 }[state(s)], on: !RANGE || hoursIn(s, RANGE[0], RANGE[1]) ? 1 : 0 },
  }));
}

const LAYERS = ["meters-ended", "meters-live", "meters-down"] as const;
const problem = () => css("--delayed", "#a02c84");
let HOOKED = false;
let MAPREF: { getBounds(): { contains(p: [number, number]): boolean } } | null = null;

async function syncMap(): Promise<void> {
  const mapMod = await import("../map");
  const map = await mapMod.mapReady();
  MAPREF = map;
  mapKey(map.getContainer()); // drawn at once, not with the dots, which wait for the style
  const add = (m: typeof map) => {
    if (!DOC) return;
    const data = { type: "FeatureCollection" as const, features: features() };
    const source = m.getSource("meters") as { setData(d: unknown): void } | undefined;
    if (source) source.setData(data);
    else m.addSource("meters", { type: "geojson", data });
    const edge = dark() ? "#111111" : "#faf7f0";
    const ink = css("--ink", "#1d2b4c");
    if (!m.getLayer("meters-ended"))
      m.addLayer({
        id: "meters-ended", type: "circle", source: "meters", filter: ["==", ["get", "st"], 0],
        paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 5, 2.5, 10, 5], "circle-color": "rgba(0,0,0,0)", "circle-stroke-width": 1.2, "circle-stroke-color": dim(), "circle-stroke-opacity": 0.8 },
      });
    if (!m.getLayer("meters-live"))
      m.addLayer({
        id: "meters-live", type: "circle", source: "meters", filter: ["==", ["get", "st"], 1],
        paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 5, 4.5, 10, 7.5], "circle-color": gold(), "circle-stroke-width": 1, "circle-stroke-color": edge },
      });
    // Down: listed by its operator, no reading for over DOWN_H hours; the data-problem color.
    if (!m.getLayer("meters-down"))
      m.addLayer({
        id: "meters-down", type: "circle", source: "meters", filter: ["==", ["get", "st"], 2],
        paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 5, 4.5, 10, 7.5], "circle-color": problem(), "circle-stroke-width": 1, "circle-stroke-color": edge },
      });
    // The open station: a ring around its dot.
    if (!m.getLayer("meters-pick"))
      m.addLayer({
        id: "meters-pick", type: "circle", source: "meters", filter: ["==", ["get", "id"], ""],
        paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 5, 8, 10, 12], "circle-color": "rgba(0,0,0,0)", "circle-stroke-width": 2, "circle-stroke-color": ink },
      });
    m.setFilter("meters-ended", ["all", ["==", ["get", "st"], 0], ["==", ["get", "on"], 1]]);
    m.setFilter("meters-live", ["all", ["==", ["get", "st"], 1], ["==", ["get", "on"], 1]]);
    m.setFilter("meters-down", ["all", ["==", ["get", "st"], 2], ["==", ["get", "on"], 1]]);
    m.setPaintProperty("meters-down", "circle-color", problem());
    m.setPaintProperty("meters-down", "circle-stroke-color", edge);
    m.setFilter("meters-pick", ["==", ["get", "id"], PICK?.id ?? ""]);
    m.setPaintProperty("meters-ended", "circle-stroke-color", dim());
    m.setPaintProperty("meters-live", "circle-color", gold());
    m.setPaintProperty("meters-live", "circle-stroke-color", edge);
    m.setPaintProperty("meters-pick", "circle-stroke-color", ink);
    for (const id of [...LAYERS, "meters-pick"]) m.setLayoutProperty(id, "visibility", ON ? "visible" : "none");
  };
  if (!HOOKED) {
    HOOKED = true;
    mapMod.onStyle((m) => add(m)); // again after a theme change replaces the style
    map.on("moveend", () => {
      if (!ON) return;
      if (IN_VIEW) drawEach();
      if (LIST_IN_VIEW) renderList();
    });
    for (const id of LAYERS) {
      map.on("click", id, (e) => {
        const sid = e.features?.[0]?.properties?.id as string | undefined;
        const s = DOC?.stations.find((x) => x.id === sid);
        if (s) void open(s, true);
      });
      map.on("mouseenter", id, () => (map.getCanvas().style.cursor = "pointer"));
      map.on("mouseleave", id, () => (map.getCanvas().style.cursor = ""));
    }
  }
  // isStyleLoaded is false while tiles load, and onStyle runs only on a later style load: draw when the map is idle.
  if (map.isStyleLoaded()) add(map);
  else map.once("idle", () => add(map));
}

/** The map's key, folded until asked for: what the dots and rings mean. Bottom left, clear of the credits' (i). */
function mapKey(box: HTMLElement): void {
  let key = box.querySelector<HTMLDetailsElement>(".meters-mapkey");
  if (!key) {
    key = document.createElement("details");
    key.className = "meters-mapkey";
    key.innerHTML =
      `<summary>Key</summary><ul>` +
      `<li><i class="mk-live"></i>Reporting</li>` +
      `<li><i class="mk-down"></i>Down: no reading in over ${DOWN_H / 24} days</li>` +
      `<li><i class="mk-ended"></i>Stopped</li>` +
      `<li><i class="mk-pick"></i>Open station</li></ul>`;
    // A click inside the key is not a click on the map.
    for (const ev of ["click", "dblclick", "mousedown", "pointerdown", "wheel"]) key.addEventListener(ev, (e) => e.stopPropagation());
    box.appendChild(key);
  }
  key.hidden = !ON;
}

/* ---------- The list: one line per station ---------- */

function readingHtml(s: Station): string {
  const r = s.last_obs;
  if (!r) return `<small>no reading yet</small>`;
  const b = s.bins.find((x) => x.key === r.bin);
  return `${r.spd_kt.toFixed(2)} kt toward ${r.dir_deg}° <small>${escHtml(binText(b))}, ${ageText(r.time, Date.now())}</small>`;
}

/** The stations the list shows: reporting, down or stopped, within the chosen months, and in the map's view if asked. */
function listed(): Station[] {
  let all = (DOC?.stations ?? []).filter((s) => state(s) === LIST);
  if (RANGE) all = all.filter((s) => hoursIn(s, RANGE![0], RANGE![1]));
  if (LIST_IN_VIEW && MAPREF) {
    const b = MAPREF.getBounds();
    all = all.filter((s) => b.contains([s.lon, s.lat]));
  }
  return LIST === "live"
    ? all.sort((a, b) => a.name.localeCompare(b.name))
    : all.sort((a, b) => (b.last ?? "").localeCompare(a.last ?? "") || a.name.localeCompare(b.name));
}

function renderList(): void {
  const box = LISTBOX;
  if (!box || !DOC) return;
  const list = listed();
  const all = DOC.stations;
  const n = { live: 0, down: 0, ended: 0 };
  all.forEach((s) => n[state(s)]++);
  const last = (s: Station) =>
    LIST === "live" ? readingHtml(s) : LIST === "down" ? `<small class="meters-down-note">${escHtml(downText(s))}</small>` : `<small>${escHtml(s.project ?? "")}</small>`;
  const rows = list.map((s) =>
    `<tr${PICK === s ? ` class="meters-row-on"` : ""}><th scope="row"><button type="button" class="meters-open" data-id="${s.id}">${escHtml(s.name)}</button></th>` +
    `<td>${SHORT[s.src] ?? s.src}</td><td>${s.bins.length || 1}</td>` +
    `<td>${yearOf(s.first)} to ${reporting(s) ? "now" : yearOf(s.last)}</td><td>${last(s)}</td></tr>`).join("");
  const span = RANGE ? (RANGE[0] === RANGE[1] ? mText(RANGE[0]) : `${mText(RANGE[0])} to ${mText(RANGE[1])}`) : "";
  const where = [RANGE ? `with readings in ${span}` : "", LIST_IN_VIEW ? "in the map's view" : ""].filter(Boolean).join(", ");
  box.innerHTML =
    `<div class="tabs meters-modes" role="group" aria-label="Stations">` +
    `<button class="tab" type="button" data-list="live" aria-pressed="${LIST === "live"}">Reporting (${n.live})</button>` +
    (n.down || LIST === "down" ? `<button class="tab meters-down-tab" type="button" data-list="down" aria-pressed="${LIST === "down"}">Down (${n.down})</button>` : "") +
    `<button class="tab" type="button" data-list="ended" aria-pressed="${LIST === "ended"}">Stopped (${n.ended})</button>` +
    `<label class="meters-inview-list"><input type="checkbox"${LIST_IN_VIEW ? " checked" : ""}> In the map's view</label></div>` +
    (list.length
      ? `<div class="fleet-scroll meters-list-scroll"><table class="fleet-table meters-table"><caption>${list.length} station${list.length === 1 ? "" : "s"}${where ? `, ${where}` : ""}</caption>` +
        `<thead><tr><th>Station</th><th>Source</th><th>Depths</th><th>Record</th><th>${{ live: "Newest hourly mean", down: "Down", ended: "Project" }[LIST]}</th></tr></thead><tbody>${rows}</tbody></table></div>`
      : `<p class="note">No ${{ live: "reporting", down: "down", ended: "stopped" }[LIST]} station${where ? ` ${where}` : ""}. Zoom out, or clear the box to list them all.</p>`);
  box.querySelectorAll<HTMLButtonElement>("[data-list]").forEach((b) =>
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      LIST = b.dataset.list === "ended" ? "ended" : b.dataset.list === "down" ? "down" : "live";
      renderList();
    }),
  );
  box.querySelector<HTMLInputElement>(".meters-inview-list input")?.addEventListener("change", (ev) => {
    LIST_IN_VIEW = (ev.target as HTMLInputElement).checked;
    renderList();
  });
  hookOpen(box);
}

/** The station buttons in `root` open their station. */
function hookOpen(root: HTMLElement): void {
  root.querySelectorAll<HTMLButtonElement>(".meters-open").forEach((b) =>
    b.addEventListener("click", (ev) => {
      ev.stopPropagation(); // the sections' own tab handler expects a station around a tab
      const s = DOC?.stations.find((x) => x.id === b.dataset.id);
      if (s) void open(s, true, b.dataset.month ? Number(b.dataset.month) : undefined);
    }),
  );
}

/* ---------- One station ---------- */

interface Frame { t0: number; n: number; bins: Bin[]; a: (number | null)[][]; x: (number | null)[][] }

/** The window's hours from the station's year files, on one hourly axis (null where no file holds the hour). */
async function frame(s: Station): Promise<Frame | null> {
  let start: number, end: number, years: number[];
  if (WINDOW === "recent") {
    end = s.last ? Date.parse(s.last) + 3.6e6 : Date.now();
    start = end - LIVE_DAYS * 86400e3;
    years = [...new Set([new Date(start).getUTCFullYear(), new Date(end - 1).getUTCFullYear()])].filter((y) => s.years.includes(y));
  } else {
    start = Date.UTC(WINDOW, 0, 1);
    end = Date.UTC(WINDOW + 1, 0, 1);
    years = [WINDOW];
  }
  const docs = (await Promise.all(years.map((y) => year(s.id, y)))).filter((d): d is YearDoc => !!d);
  if (!docs.length) return null;
  if (WINDOW !== "recent") {
    // A year runs from its file's first hour to its last: a survey of a few weeks fills the plot.
    start = Date.parse(docs[0].t0);
    end = start + docs[0].n * docs[0].step * 1000;
  }
  // Shallowest first where every bin has a depth (the file keeps CO-OPS's bin numbers, which count from the meter).
  const own = s.bins.length ? s.bins : docs[docs.length - 1].bins;
  const bins = own.every((b) => b.depth_m != null) ? [...own].sort((p, q) => p.depth_m! - q.depth_m!) : own;
  if (!s.bins.length) setDigits(bins); // the year file's own bins
  const n = Math.round((end - start) / 3.6e6);
  const a = bins.map(() => new Array<number | null>(n).fill(null));
  const x = bins.map(() => new Array<number | null>(n).fill(null));
  for (const d of docs) {
    const t0 = Date.parse(d.t0);
    d.bins.forEach((b, k) => {
      const j = bins.findIndex((bb) => bb.key === b.key);
      if (j < 0) return;
      for (let i = 0; i < d.n; i++) {
        const h = Math.round((t0 + i * d.step * 1000 - start) / 3.6e6);
        if (h < 0 || h >= n) continue;
        const av = d.kt[k][i], xv = d.x_kt[k][i];
        if (av != null) a[j][h] = av * d.scale;
        if (xv != null) x[j][h] = xv * d.scale;
      }
    });
  }
  return { t0: start, n, bins, a, x };
}

/** The frame's hours inside the zoom (all of them with none). */
function zoomed(f: Frame): Frame {
  if (!ZOOM) return f;
  const [h0, h1] = ZOOM;
  return { t0: f.t0 + h0 * 3.6e6, n: h1 - h0, bins: f.bins, a: f.a.map((r) => r.slice(h0, h1)), x: f.x.map((r) => r.slice(h0, h1)) };
}

/** The bin the line follows by default: the newest reading's (the real-time bin for CO-OPS), else the first. */
const lineBin = (s: Station, f: Frame) => Math.max(0, f.bins.findIndex((b) => b.key === s.last_obs?.bin));

/** The dock's plots' width in px, fitted to the dock before each draw; the month-by-month chart below keeps EACH_W. */
let PLOT_W = 720;
const LABEL_W = 92;
const EACH_W = 720;
const rowHeight = (rows: number) => (rows > 12 ? 6 : rows > 1 ? 10 : 18);

/** Fit PLOT_W to the dock: 200 to 720 px beside the map, up to 1100 in the full station view. */
function fitWidth(): void {
  const w = DOCK?.clientWidth ?? 0;
  if (w) PLOT_W = Math.round(Math.max(200, Math.min(FULL ? 1100 : 720, w - LABEL_W - 8)));
}

/** Speed by depth and hour on the tempo ramp, one column per pixel (the hours in it averaged); blank where none. */
function drawSpeed(canvas: HTMLCanvasElement, f: Frame): void {
  const rows = f.bins.length;
  const rowH = rowHeight(rows);
  const ratio = window.devicePixelRatio || 1;
  canvas.width = PLOT_W * ratio;
  canvas.height = rows * rowH * ratio;
  canvas.style.width = `${PLOT_W}px`;
  canvas.style.height = `${rows * rowH}px`;
  const g = canvas.getContext("2d")!;
  g.scale(ratio, ratio);
  const per = f.n / PLOT_W;
  for (let r = 0; r < rows; r++) {
    for (let px = 0; px < PLOT_W; px++) {
      let sum = 0, k = 0;
      const h0 = Math.floor(px * per);
      const h1 = Math.min(f.n, Math.max(h0 + 1, Math.floor((px + 1) * per)));
      for (let h = h0; h < h1; h++) {
        const a = f.a[r][h], x = f.x[r][h];
        if (a == null || x == null) continue;
        sum += Math.hypot(a, x);
        k++;
      }
      if (!k) continue;
      g.fillStyle = rampColor(sum / k / KT_PER_MS);
      g.fillRect(px, r * rowH, 1.02, rowH);
    }
  }
}

/** Ticks on the window's time axis: hours across up to 3 days (the date at midnight), days across 30 days (every
 * Monday on a narrow plot), months across a year. */
function ticks(f: Frame): { x: number; label: string }[] {
  const out: { x: number; label: string }[] = [];
  const span = f.n * 3.6e6;
  const end = f.t0 + span;
  if (f.n <= 72) {
    const step = (f.n <= 30 ? 3 : 6) * 3.6e6;
    for (let t = Math.ceil(f.t0 / step) * step; t < end; t += step) {
      const d = new Date(t);
      const label = d.getUTCHours() ? `${String(d.getUTCHours()).padStart(2, "0")}:00` : `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
      out.push({ x: ((t - f.t0) / span) * PLOT_W, label });
    }
  } else if (f.n <= 24 * 40) {
    const daily = f.n <= 24 * 10 || PLOT_W / (f.n / 24) >= 34;
    for (let t = Math.ceil(f.t0 / 86400e3) * 86400e3; t < end; t += 86400e3) {
      const d = new Date(t);
      if (daily || d.getUTCDay() === 1) out.push({ x: ((t - f.t0) / span) * PLOT_W, label: `${d.getUTCMonth() + 1}/${d.getUTCDate()}` });
    }
  } else {
    const y = new Date(f.t0).getUTCFullYear();
    const every = PLOT_W < 420 ? 2 : 1;
    for (let m = 0; m < 12; m += every) {
      const t = Date.UTC(y, m, 1);
      if (t >= f.t0 && t < end) out.push({ x: ((t - f.t0) / span) * PLOT_W, label: new Date(t).toLocaleDateString("en-US", { month: "short", timeZone: "UTC" }) });
    }
  }
  return out;
}

/** One bin's values as an SVG path on the plot's x axis, broken where hours are missing. */
function pathOf(vals: (number | null)[], y: (v: number) => number, per: number): string {
  let path = "";
  let pen = false;
  vals.forEach((v, i) => {
    if (v == null) {
      pen = false;
      return;
    }
    path += `${pen ? "L" : "M"}${(i * per).toFixed(1)},${y(v).toFixed(1)}`;
    pen = true;
  });
  return path;
}

/** The current along the station's axis at bin r, gold, with bin c (if any) beside it in the ink color; zero marked;
 * hours missing leave a break. One scale for both. */
function alongSvg(s: Station, f: Frame, r: number, c: number): string {
  const h = 96;
  const finite = [...f.a[r], ...(c >= 0 ? f.a[c] : [])].filter((v): v is number => v != null);
  const top = Math.max(0.2, ...finite.map(Math.abs));
  const y = (v: number) => h / 2 - (v / top) * (h / 2 - 6);
  const per = PLOT_W / f.n;
  const tk = ticks(f).map((t) => `<line x1="${LABEL_W + t.x}" x2="${LABEL_W + t.x}" y1="0" y2="${h}" class="fleet-rule"/><text x="${LABEL_W + t.x}" y="${h + 11}" text-anchor="middle" class="fleet-tick">${t.label}</text>`).join("");
  const sign = s.axis === "flood" ? ["flood", "ebb"] : ["north", "south"];
  const second = c >= 0 ? `<path d="${pathOf(f.a[c], y, per)}" transform="translate(${LABEL_W},0)" fill="none" stroke="${css("--ink-soft", "#555555")}" stroke-width="1" stroke-opacity="0.8"/>` : "";
  return `<svg class="fleet-strip" viewBox="0 0 ${LABEL_W + PLOT_W + 4} ${h + 14}" width="${LABEL_W + PLOT_W + 4}" role="img" aria-label="Current along the axis, knots">` +
    `${tk}<line x1="${LABEL_W}" x2="${LABEL_W + PLOT_W}" y1="${h / 2}" y2="${h / 2}" class="fleet-rule"/>` +
    `<text x="0" y="12" class="fleet-sub">+${top.toFixed(1)} kt ${sign[0]}</text><text x="0" y="${h / 2 + 4}" class="fleet-sub">0</text><text x="0" y="${h - 2}" class="fleet-sub">${top.toFixed(1)} kt ${sign[1]}</text>` +
    `${second}<path d="${pathOf(f.a[r], y, per)}" transform="translate(${LABEL_W},0)" fill="none" stroke="${gold()}" stroke-width="1.2"/></svg>`;
}

function binLabels(f: Frame): string {
  const rows = f.bins.length;
  const rowH = rowHeight(rows);
  const every = rows > 12 ? Math.ceil(rows / 8) : 1;
  return f.bins.map((b, i) => (i % every ? "" : `<text x="${LABEL_W - 6}" y="${i * rowH + rowH / 2 + 3}" text-anchor="end" class="fleet-tick">${escHtml(binShort(b))}</text>`)).join("");
}

/** The full station view's small multiples: the current along the axis at each depth (at most 12, evenly spaced from
 * the shallowest to the deepest), one scale for all, so the depths can be compared at a glance. */
function eachDepthHtml(f: Frame, st: BinStats[]): string {
  const rows = f.bins.length;
  const pick = rows <= 12 ? f.bins.map((_, i) => i) : [...new Set(Array.from({ length: 12 }, (_, k) => Math.round((k * (rows - 1)) / 11)))];
  // The scale: the largest 99th percentile of |along| among the depths not shaded in the table; a shaded depth's
  // readings beyond it are drawn at the strip's edge (clipped), not removed.
  const p99 = (r: number) => {
    const v = f.a[r].filter((x): x is number => x != null).map(Math.abs).sort((p, q) => p - q);
    return v.length ? v[Math.floor(0.99 * (v.length - 1))] : 0;
  };
  const sound = pick.filter((r) => !st[r]?.odd);
  const top = Math.max(0.2, ...(sound.length ? sound : pick).map(p99));
  const clipped = pick.some((r) => f.a[r].some((v) => v != null && Math.abs(v) > top));
  const h = 30;
  const y = (v: number) => h / 2 - (Math.max(-top, Math.min(top, v)) / top) * (h / 2 - 2);
  const per = PLOT_W / f.n;
  const line = gold();
  const strips = pick.map((r) =>
    `<svg class="fleet-strip" data-r="${r}" viewBox="0 0 ${LABEL_W + PLOT_W + 4} ${h}" width="${LABEL_W + PLOT_W + 4}" role="img" aria-label="Current along the axis at ${escHtml(binShort(f.bins[r]))}">` +
    `<line x1="${LABEL_W}" x2="${LABEL_W + PLOT_W}" y1="${h / 2}" y2="${h / 2}" class="fleet-rule"/>` +
    `<text x="${LABEL_W - 6}" y="${h / 2 + 3}" text-anchor="end" class="fleet-tick">${escHtml(binShort(f.bins[r]))}</text>` +
    `<path d="${pathOf(f.a[r], y, per)}" transform="translate(${LABEL_W},0)" fill="none" stroke="${line}" stroke-width="0.9"/></svg>`).join("");
  const tk = ticks(f).map((t) => `<text x="${LABEL_W + t.x}" y="10" text-anchor="middle" class="fleet-tick">${t.label}</text>`).join("");
  return `<figure class="fleet-fig meters-multiples"><figcaption>${pick.length === rows ? "At each depth" : `At ${pick.length} of ${rows} depths`}, one scale: ±${top.toFixed(1)} kt` +
    `${clipped ? "; beyond it at the edge" : ""}</figcaption>` +
    `<div class="fleet-scroll">${strips}<svg class="fleet-strip" viewBox="0 0 ${LABEL_W + PLOT_W + 4} 12" width="${LABEL_W + PLOT_W + 4}" aria-hidden="true">${tk}</svg></div></figure>`;
}

/** Each bin over the window: hours with a reading, median and 99th percentile speed (kt), and the share of
 * consecutive hours whose direction turns more than 90°. */
interface BinStats { hours: number; med: number; p99: number; turns: number; odd: boolean }
function binStats(f: Frame): BinStats[] {
  const out = f.bins.map((_, r) => {
    const sp: number[] = [];
    let turns = 0, pairs = 0, prev: number | null = null;
    for (let i = 0; i < f.n; i++) {
      const a = f.a[r][i], x = f.x[r][i];
      if (a == null || x == null) {
        prev = null;
        continue;
      }
      sp.push(Math.hypot(a, x));
      const d = Math.atan2(x, a);
      if (prev != null) {
        let dd = Math.abs(d - prev);
        if (dd > Math.PI) dd = 2 * Math.PI - dd;
        pairs++;
        if (dd > Math.PI / 2) turns++;
      }
      prev = d;
    }
    sp.sort((p, q) => p - q);
    const q = (p: number) => (sp.length ? sp[Math.floor(p * (sp.length - 1))] : NaN);
    return { hours: sp.length, med: q(0.5), p99: q(0.99), turns: pairs ? turns / pairs : NaN, odd: false };
  });
  // A bin far from the others: its 99th percentile over three times theirs (their median) and its turns over twice
  // theirs. Shaded in the table only; its readings stay as published.
  const mid = (v: number[]) => {
    const w = v.filter(Number.isFinite).sort((p, q) => p - q);
    return w.length ? w[Math.floor((w.length - 1) / 2)] : NaN;
  };
  out.forEach((b, i) => {
    const others = out.filter((o, j) => j !== i && o.hours > 24);
    if (b.hours < 24 || others.length < 2) return;
    b.odd = b.p99 > 3 * mid(others.map((o) => o.p99)) && b.turns > 2 * mid(others.map((o) => o.turns));
  });
  return out;
}

function statsHtml(f: Frame, st: BinStats[]): string {
  const pct = (v: number) => (Number.isFinite(v) ? `${Math.round(v * 100)}%` : "");
  const kt = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : "");
  const word = f.bins.some((b) => b.dist_m != null) ? "Bin" : "Depth";
  const rows = f.bins.map((b, i) => {
    const s = st[i];
    return `<tr${s.odd ? ` class="meters-odd" title="Far from the other depths in both speed and turns; readings as published"` : ""}><th scope="row">${escHtml(binShort(b))}</th><td>${s.hours.toLocaleString("en-US")}</td><td>${kt(s.med)}</td><td>${kt(s.p99)}</td><td>${pct(s.turns)}</td></tr>`;
  }).join("");
  // What turns and shading mean is in the station's (i).
  return `<div class="fleet-scroll"><table class="fleet-table meters-stats"><caption>Each ${word.toLowerCase()} over the hours drawn</caption>` +
    `<thead><tr><th>${word}</th><th>Hours</th><th>Median kt</th><th>99th pct kt</th><th>Turns &gt; 90°</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

/** The nearest stations to s, with their distance. */
function nearestHtml(s: Station): string {
  const near = (DOC?.stations ?? []).filter((x) => x !== s).map((x) => [x, km(s, x)] as const).sort((p, q) => p[1] - q[1]).slice(0, 4);
  if (!near.length) return "";
  const rows = near.map(([x, d]) => `<tr><th scope="row"><button type="button" class="meters-open" data-id="${x.id}">${escHtml(x.name)}</button></th><td>${d < 10 ? d.toFixed(1) : Math.round(d)} km</td><td>${yearOf(x.first)} to ${reporting(x) ? "now" : yearOf(x.last)}</td></tr>`).join("");
  return `<div class="fleet-scroll"><table class="fleet-table"><caption>Nearest meters</caption><thead><tr><th>Station</th><th>Distance</th><th>Record</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

/** The drawn window as CSV: one row per hour and bin holding a reading. */
function csvOf(s: Station, f: Frame): string {
  const lines = [`# ${s.name} (${s.operator}), hourly means, knots; along: ${axisText(s)}; across: 90 degrees clockwise from it`, "time_utc,bin,depth_m,along_kt,across_kt"];
  for (let i = 0; i < f.n; i++) {
    const t = new Date(f.t0 + i * 3.6e6).toISOString().slice(0, 13) + ":00Z";
    f.bins.forEach((b, r) => {
      const a = f.a[r][i], x = f.x[r][i];
      if (a == null && x == null) return;
      lines.push(`${t},${b.key},${b.depth_m ?? b.dist_m ?? ""},${a == null ? "" : a.toFixed(2)},${x == null ? "" : x.toFixed(2)}`);
    });
  }
  return lines.join("\n") + "\n";
}

/** This page's address with the open station, in the full station view (the meter's own path, <base>meters/<id>/,
 * where the page has one) or beside the map. */
function fullHref(full: boolean): string {
  const u = new URL(location.href);
  const base = HOST?.meterBase;
  if (PICK && base) {
    u.searchParams.delete("meter");
    u.searchParams.delete("full");
    if (full) {
      u.pathname = meterPath(base, PICK.id);
      u.searchParams.delete("view"); // the path names the view
    } else {
      u.pathname = base;
      u.searchParams.set("view", "meters");
      u.searchParams.set("meter", PICK.id);
    }
  } else {
    if (PICK) u.searchParams.set("meter", PICK.id);
    if (full) u.searchParams.set("full", "1");
    else u.searchParams.delete("full");
  }
  return `${u.pathname}${u.search.replace(/%2C/g, ",")}${u.hash}`;
}

/** A meter's full station view at its own address: <base>meters/<id>/ (read by the page, waterway/page.ts). */
const meterPath = (base: string, id: string) => `${base}meters/${id.toLowerCase()}/`;

/** The station's (i), open across redraws once opened. */
let ABOUT_OPEN = false;

/** The bar over the open station: back to all stations, the full station view or back to the map, then icons: copy
 * this view's link, the operator's record, the hours drawn as CSV, and the (i) with the station's credits and how to
 * read and move the plots. */
function bar(): string {
  return `<div class="meters-bar"><button type="button" class="meters-back">All stations</button>` +
    (FULL
      ? `<a class="meters-full-link" href="${escHtml(fullHref(false))}" data-full="0">Back to the map</a>`
      : `<a class="meters-full-link" href="${escHtml(fullHref(true))}" data-full="1">Full station view</a>`) +
    `<span class="meters-tools"><button type="button" class="fig-link meters-copy" aria-label="Copy a link to this view" title="Copy a link to this view">${CHAIN_ICON}</button>` +
    `${PICK?.url ? `<a class="fig-guide meters-rec" href="${PICK.url}" aria-label="The operator's record" title="The operator's record">${OUT_ICON}</a>` : ""}` +
    `<button type="button" class="fig-link meters-csv" disabled aria-label="CSV of the hours drawn" title="CSV of the hours drawn">${DOWNLOAD_ICON}</button>` +
    `<button type="button" class="fig-info meters-info" aria-expanded="${ABOUT_OPEN}" aria-controls="meters-about" title="About this station and its plots">i</button></span></div>`;
}

/** The (i)'s text: the station's credits and record, then how to read and move the plots. */
function aboutHtml(s: Station): string {
  const depths = s.bins.filter((b) => b.depth_m != null).map((b) => b.depth_m!);
  const span = depths.length > 1 ? `, ${Math.round(Math.min(...depths))} to ${Math.round(Math.max(...depths))} m` : depths.length ? ` at ${Math.round(depths[0])} m` : "";
  return `<div class="note meters-about" id="meters-about"${ABOUT_OPEN ? "" : " hidden"}>` +
    `<p>${escHtml(s.operator)}${s.project ? `, ${escHtml(s.project)}` : ""}. ${latLon(s)}. ` +
    `${s.bins.length > 1 ? `${s.bins.length} depths` : "1 depth"}${span}. ${{ live: "Reporting", down: `Down: ${SHORT[s.src] ?? s.src} still lists it`, ended: "Stopped" }[state(s)]}; records ${day(s.first)} to ${day(s.last)}.</p>` +
    `<p>A click on a month in the record opens its year. On a plot, Ctrl + scroll (or a trackpad pinch) zooms, a drag pans, ` +
    `a double-click shows the whole window, and the pointer reads an hour. The speed colors are the tempo scale; blank: no reading. ` +
    `Turns: the share of consecutive hours whose direction changes by more than 90°. A shaded depth is far from the others in ` +
    `both speed and turns; its readings are as the operator published them. ` +
    `<a href="/docs/shelf-observations/current-meters/">Method</a></p></div>`;
}

/** Into or out of the full station view: the page's layout, the map's size, the address, the dock redrawn. As the
 * view's other choices, it replaces the address rather than adding a history entry (the page's own Back handler
 * rewrites the address from the view's state); "Back to the map" leaves it. */
function setFull(on: boolean): void {
  FULL = on && !!PICK;
  markFull();
  refit();
  HOST?.syncUrl();
  if (PICK) void drawStation(PICK);
  if (FULL) {
    window.scrollTo({ top: 0 }); // the masthead names the station
    void locate();
  }
}

/** The page's layout for the full station view, and its masthead and title: there they name the open station, as a
 * station's own page does (the waterway above, the station below). */
function markFull(): void {
  const on = FULL && ON && !!PICK;
  overview()?.classList.toggle("meters-full", on);
  HOST?.station?.(on ? PICK!.name : null);
  HOST?.places?.(); // the Stations menu names the open station
}

/** The locator: the map centered on the open station, at a zoom that shows its neighbors (about 300 km across). */
async function locate(): Promise<void> {
  if (!PICK) return;
  const m = await import("../map");
  const map = await m.mapReady();
  map.resize();
  void m.focusOn({ lon: PICK.lon, lat: PICK.lat, zoom: 6.6 }, true);
}

async function drawStation(s: Station): Promise<void> {
  const box = DOCK;
  if (!box) return;
  markFull();
  fitWidth();
  // The last 30 days, and the years: a tab each where there are few, else a menu.
  const recent = `<button class="tab" type="button" data-win="recent" aria-pressed="${WINDOW === "recent"}">Last ${LIVE_DAYS} days${reporting(s) ? "" : " of record"}</button>`;
  const yrs = [...s.years].reverse();
  const yearsBtns = yrs.length <= 4
    ? recent + yrs.map((y) => `<button class="tab" type="button" data-win="${y}" aria-pressed="${WINDOW === y}">${y}</button>`).join("")
    : recent + `<label class="meters-year">Year <select class="meters-year-pick"><option value=""${WINDOW === "recent" ? " selected" : ""}>choose</option>` +
      yrs.map((y) => `<option value="${y}"${WINDOW === y ? " selected" : ""}>${y}</option>`).join("") + `</select></label>`;
  // After a zoom in the plots: the hours drawn, a click returning to the whole window.
  const unzoom = `<button class="tab meters-unzoom" type="button" aria-pressed="true" hidden title="Show the whole window"></button>`;
  const tabs = `<div class="tabs meters-years" role="group" aria-label="Window">${yearsBtns}${unzoom}</div>`;
  box.innerHTML =
    bar() +
    `<h2 class="station-group meters-name">${escHtml(s.name)}</h2>` +
    (state(s) === "down" ? `<p class="meters-down-flag">${escHtml(downText(s))}; ${escHtml(SHORT[s.src] ?? s.src)} still lists the station.</p>` : "") +
    aboutHtml(s) +
    stationCovSvg(s, tabs) +
    `<p class="note meters-wait">Loading.</p>` +
    nearestHtml(s);
  hookDock(box, s);
  const own = box.querySelector<SVGSVGElement>(".meters-own");
  own?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const r = own.getBoundingClientRect();
    const x = ((ev.clientX - r.left) * (LABEL_W + PLOT_W + 4)) / r.width - LABEL_W;
    const m = Number(own.dataset.from) + Math.floor((x / PLOT_W) * Number(own.dataset.n));
    const y = Math.floor(m / 12);
    if (x >= 0 && s.years.includes(y) && WINDOW !== y) {
      WINDOW = y;
      ZOOM = null;
      void drawStation(s);
    }
  });
  box.querySelectorAll<HTMLButtonElement>("[data-win]").forEach((b) =>
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      WINDOW = b.dataset.win === "recent" ? "recent" : Number(b.dataset.win);
      ZOOM = null;
      void drawStation(s);
    }),
  );
  box.querySelector<HTMLSelectElement>(".meters-year-pick")?.addEventListener("change", (ev) => {
    const v = (ev.target as HTMLSelectElement).value;
    if (!v) return;
    WINDOW = Number(v);
    ZOOM = null;
    void drawStation(s);
  });
  const f = await frame(s);
  if (PICK !== s) return; // another station was opened meanwhile
  const out = box.querySelector<HTMLElement>(".meters-wait");
  if (!out) return;
  SHOWN = null;
  if (!f || !f.a.some((row) => row.some((v) => v != null))) {
    out.textContent = WINDOW === "recent" ? `No hourly means in the last ${LIVE_DAYS} days of its record.` : `No hourly means in ${WINDOW}.`;
    return;
  }
  const csvBtn = box.querySelector<HTMLButtonElement>(".meters-csv");
  if (csvBtn) csvBtn.disabled = false;
  if (LINE < 0 || LINE >= f.bins.length) LINE = lineBin(s, f);
  if (CMP >= f.bins.length) CMP = -1;
  if (PENDING_SPAN) {
    // A link's zoom, in the window's hours; none where it falls outside the window.
    const h0 = Math.max(0, Math.round((PENDING_SPAN[0] - f.t0) / 3.6e6));
    const h1 = Math.min(f.n, Math.round((PENDING_SPAN[1] - f.t0) / 3.6e6));
    ZOOM = h1 - h0 >= ZOOM_MIN ? [h0, h1] : null;
    PENDING_SPAN = null;
  }
  if (ZOOM && (ZOOM[1] > f.n || ZOOM[1] - ZOOM[0] >= f.n)) ZOOM = null;
  const rows = f.bins.length;
  const word = f.bins.some((b) => b.dist_m != null) ? "distance from the meter" : "depth";
  const opts = (sel: number, none: boolean) =>
    (none ? `<option value="-1"${sel < 0 ? " selected" : ""}>none</option>` : "") +
    f.bins.map((b, i) => `<option value="${i}"${i === sel ? " selected" : ""}>${escHtml(binShort(b))}</option>`).join("");
  const fig = document.createElement("div");
  fig.className = "meters-plots";
  // The plots, the table and the CSV follow the hours drawn: the window, or the part of it zoomed into.
  const paint = () => {
    const v = zoomed(f);
    SHOWN = v;
    syncSoon(); // the link's window and zoom
    const st = binStats(v);
    fig.classList.toggle("meters-zoomed", !!ZOOM);
    const chip = box.querySelector<HTMLButtonElement>(".meters-unzoom");
    if (chip) {
      chip.hidden = !ZOOM;
      chip.textContent = `${dateHour(v.t0)} to ${dateHour(v.t0 + v.n * 3.6e6)} UTC \u00d7`;
    }
    fig.innerHTML =
      `<figure class="fleet-fig"><figcaption>Speed by ${word}, hourly mean</figcaption>` +
      `<div class="fleet-scroll meters-speed meters-plot"><svg class="meters-labels" width="${LABEL_W}" height="${rows * rowHeight(rows)}">${binLabels(v)}</svg><canvas></canvas><span class="meters-cursor" hidden></span></div></figure>` +
      `<figure class="fleet-fig"><figcaption><span>Current ${escHtml(axisText(s))}, knots</span>` +
      (rows > 1
        ? `<span class="meters-pickers"><label><span class="meters-key" style="background:${gold()}"></span>at <select class="meters-line">${opts(LINE, false)}</select></label>` +
          `<label><span class="meters-key meters-key-cmp"></span>beside it <select class="meters-cmp">${opts(CMP, true)}</select></label></span>`
        : "") +
      `</figcaption>` +
      `<div class="fleet-scroll meters-along meters-plot">${alongSvg(s, v, LINE, CMP)}<span class="meters-cursor" hidden></span></div></figure>` +
      (FULL && rows > 1 ? eachDepthHtml(v, st) : "") +
      (rows > 1 ? statsHtml(v, st) : "");
    fig.querySelector(".meters-multiples .fleet-scroll")?.classList.add("meters-plot");
    fig.querySelector(".meters-multiples .fleet-scroll")?.insertAdjacentHTML("beforeend", `<span class="meters-cursor" hidden></span>`);
    drawSpeed(fig.querySelector("canvas")!, v);
    fig.querySelector<HTMLSelectElement>(".meters-line")?.addEventListener("change", (ev) => {
      LINE = Number((ev.target as HTMLSelectElement).value);
      paint();
    });
    fig.querySelector<HTMLSelectElement>(".meters-cmp")?.addEventListener("change", (ev) => {
      CMP = Number((ev.target as HTMLSelectElement).value);
      paint();
    });
  };
  paint();
  out.replaceWith(fig);
  hookZoom(fig, s, f, paint);
  box.querySelector(".meters-unzoom")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    ZOOM = null;
    if (PICK === s && fig.isConnected) paint();
  });
}

const dateHour = (t: number) =>
  new Date(t).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" });

let TIP_HOOKED = false;
/** The pointer's readings over the plots: one box on the page, placed beside the pointer. */
function tipEl(): HTMLElement {
  let tip = document.querySelector<HTMLElement>(".meters-tip");
  if (!tip) {
    tip = document.createElement("div");
    tip.className = "meters-tip";
    tip.setAttribute("role", "tooltip");
    tip.hidden = true;
    document.body.append(tip);
  }
  return tip;
}

/** Point, zoom and pan on the plots: the pointer's hour in a tooltip, with a rule across each plot; Ctrl +
 * scroll (or a trackpad's pinch) zooms about the pointer, at least ZOOM_MIN hours; a drag pans a zoomed window (mouse
 * and pen; a finger scrolls the page); a double-click returns to the whole window. Listeners on the figure's box, which
 * outlives each repaint. */
function hookZoom(fig: HTMLElement, s: Station, f: Frame, paint: () => void): void {
  const W = LABEL_W + PLOT_W + 4;
  let queued = false;
  const repaint = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      if (PICK === s && fig.isConnected) paint();
    });
  };
  /** The plot under the pointer and the pointer's place along its time axis (0 to 1), or null off the data. */
  const at = (e: MouseEvent): { el: Element; u: number } | null => {
    const el = (e.target as Element).closest?.(".meters-speed canvas, .meters-plot svg.fleet-strip");
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const x0 = el instanceof HTMLCanvasElement ? r.left : r.left + (LABEL_W * r.width) / W;
    const w = el instanceof HTMLCanvasElement ? r.width : (PLOT_W * r.width) / W;
    const u = (e.clientX - x0) / w;
    return u >= 0 && u <= 1 ? { el, u } : null;
  };
  const sign = s.axis === "flood" ? ["flood", "ebb"] : ["north", "south"];
  const kt = (v: number | null | undefined) => (v == null ? "no reading" : `${v >= 0 ? "+" : "\u2212"}${Math.abs(v).toFixed(2)} kt ${v >= 0 ? sign[0] : sign[1]}`);
  const tip = tipEl();
  const hover = (e: PointerEvent) => {
    const p = drag ? null : at(e);
    const v = SHOWN;
    if (!v) return;
    fig.querySelectorAll<HTMLElement>(".meters-cursor").forEach((c) => {
      if (!p) {
        c.hidden = true;
        return;
      }
      const box = c.parentElement!.getBoundingClientRect();
      c.style.left = `${e.clientX - box.left + c.parentElement!.scrollLeft}px`;
      c.hidden = false;
    });
    if (!p) {
      tip.hidden = true;
      return;
    }
    const i = Math.min(v.n - 1, Math.floor(p.u * v.n));
    let bins = [LINE, ...(CMP >= 0 ? [CMP] : [])];
    if (p.el instanceof HTMLCanvasElement) {
      const r = p.el.getBoundingClientRect();
      bins = [Math.min(v.bins.length - 1, Math.max(0, Math.floor(((e.clientY - r.top) / r.height) * v.bins.length)))];
    } else if ((p.el as HTMLElement).dataset.r) bins = [Number((p.el as HTMLElement).dataset.r)];
    const each = bins.map((r) => {
      const a = v.a[r]?.[i], x = v.x[r]?.[i];
      const speed = a != null && x != null ? `, ${Math.hypot(a, x).toFixed(2)} kt speed` : "";
      return `${escHtml(binShort(v.bins[r]))} ${kt(a)}${speed}`;
    });
    tip.innerHTML = `<b>${dateHour(v.t0 + i * 3.6e6)} UTC</b>${each.map((x) => `<br>${x}`).join("")}`;
    tip.hidden = false;
    // Beside the pointer, flipped to its left or above it near the window's edges.
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    const left = e.clientX + 14 + tw > window.innerWidth - 4 ? e.clientX - 14 - tw : e.clientX + 14;
    const top = e.clientY + 16 + th > window.innerHeight - 4 ? e.clientY - 12 - th : e.clientY + 16;
    tip.style.left = `${Math.max(4, left)}px`;
    tip.style.top = `${Math.max(4, top)}px`;
  };
  fig.addEventListener("pointermove", hover);
  fig.addEventListener("pointerleave", () => {
    fig.querySelectorAll<HTMLElement>(".meters-cursor").forEach((c) => (c.hidden = true));
    tip.hidden = true;
  });
  if (!TIP_HOOKED) {
    TIP_HOOKED = true;
    window.addEventListener("scroll", () => (tipEl().hidden = true), { passive: true });
  }
  fig.addEventListener("wheel", (e) => {
    if (!e.ctrlKey && !e.metaKey) return; // a plain scroll moves the page
    const p = at(e);
    if (!p) return;
    e.preventDefault(); // not the browser's own zoom
    const [h0, h1] = ZOOM ?? [0, f.n];
    const span = h1 - h0;
    const next = Math.round(Math.max(ZOOM_MIN, Math.min(f.n, span * Math.exp(Math.max(-0.5, Math.min(0.5, e.deltaY * 0.002))))));
    if (next >= f.n) ZOOM = null;
    else {
      const anchor = h0 + p.u * span;
      const a = Math.round(Math.max(0, Math.min(f.n - next, anchor - p.u * next)));
      ZOOM = [a, a + next];
    }
    repaint();
  }, { passive: false });
  let drag: { x: number; z: [number, number]; w: number } | null = null;
  fig.addEventListener("pointerdown", (e) => {
    if (!ZOOM || e.button !== 0 || e.pointerType === "touch") return;
    const p = at(e);
    if (!p) return;
    const r = p.el.getBoundingClientRect();
    drag = { x: e.clientX, z: ZOOM, w: p.el instanceof HTMLCanvasElement ? r.width : (PLOT_W * r.width) / W };
    fig.setPointerCapture(e.pointerId);
    fig.classList.add("meters-dragging");
    e.preventDefault();
  });
  fig.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const span = drag.z[1] - drag.z[0];
    const a = Math.round(Math.max(0, Math.min(f.n - span, drag.z[0] - ((e.clientX - drag.x) / drag.w) * span)));
    if (ZOOM && a !== ZOOM[0]) {
      ZOOM = [a, a + span];
      repaint();
    }
  });
  const stop = (e: PointerEvent) => {
    if (!drag) return;
    drag = null;
    fig.classList.remove("meters-dragging");
    if (fig.hasPointerCapture(e.pointerId)) fig.releasePointerCapture(e.pointerId);
  };
  fig.addEventListener("pointerup", stop);
  fig.addEventListener("pointercancel", stop);
  fig.addEventListener("dblclick", (e) => {
    if (!ZOOM || !at(e)) return;
    ZOOM = null;
    repaint();
  });
}

/** The dock's bar: back to all stations, the full station view, copy this view's link, the window as CSV. */
function hookDock(box: HTMLElement, s: Station): void {
  hookOpen(box);
  box.querySelector<HTMLButtonElement>(".meters-info")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    ABOUT_OPEN = !ABOUT_OPEN;
    (ev.currentTarget as HTMLElement).setAttribute("aria-expanded", String(ABOUT_OPEN));
    const about = box.querySelector<HTMLElement>(".meters-about");
    if (about) about.hidden = !ABOUT_OPEN;
  });
  box.querySelector<HTMLAnchorElement>(".meters-full-link")?.addEventListener("click", (ev) => {
    if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button !== 0) return; // a new tab or window follows the link
    ev.preventDefault();
    ev.stopPropagation();
    setFull((ev.currentTarget as HTMLElement).dataset.full === "1");
  });
  box.querySelector(".meters-back")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    PICK = null;
    SHOWN = null;
    if (FULL) setFull(false);
    renderDock();
    renderList();
    void syncMap();
    HOST?.syncUrl();
  });
  const copy = box.querySelector<HTMLButtonElement>(".meters-copy");
  copy?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    HOST?.syncUrl();
    void navigator.clipboard?.writeText(location.href).then(() => {
      copy.dataset.copied = "";
      setTimeout(() => delete copy.dataset.copied, 2000);
    });
  });
  box.querySelector(".meters-csv")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (!SHOWN) return;
    const url = URL.createObjectURL(new Blob([csvOf(s, SHOWN)], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url;
    const stamp = (t: number) => new Date(t).toISOString().slice(0, 13).replace(/[-:]/g, "") + "Z";
    a.download = ZOOM ? `${s.id}-${stamp(SHOWN.t0)}-${stamp(SHOWN.t0 + SHOWN.n * 3.6e6)}.csv` : `${s.id}-${WINDOW === "recent" ? "last-30-days" : WINDOW}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
}

/** Open a station in the dock: its last 30 days if it reports, else its last year; or the year of `month` where it
 * holds one. */
async function open(s: Station, scroll = false, month?: number): Promise<void> {
  if (PICK !== s) {
    LINE = -1;
    CMP = -1;
  }
  PICK = s;
  ZOOM = null;
  PENDING_SPAN = null;
  WINDOW = defaultWindow(s);
  if (month != null) {
    const held = s.years.find((y) => y >= Math.floor(month / 12)); // years are ascending
    if (held != null) WINDOW = held;
  }
  HOST?.syncUrl();
  void syncMap();
  renderList();
  const done = drawStation(s);
  if (scroll && DOCK) {
    DOCK.scrollTop = 0;
    const r = DOCK.getBoundingClientRect();
    if (FULL) window.scrollTo({ top: 0, behavior: "smooth" }); // the full view: up to the masthead, which names it
    else if (r.top < 0 || r.top > window.innerHeight * 0.6) DOCK.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  await done;
}

/* ---------- Coverage: hours with a reading per month ---------- */

/** Months as y * 12 + (month - 1). */
const mIdx = (ym: string) => Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7)) - 1;
const mText = (m: number) =>
  new Date(Date.UTC(Math.floor(m / 12), m % 12, 1)).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
const mHours = (m: number) => (Date.UTC(Math.floor(m / 12), (m % 12) + 1, 1) - Date.UTC(Math.floor(m / 12), m % 12, 1)) / 3.6e6;
const thisMonth = () => new Date().getUTCFullYear() * 12 + new Date().getUTCMonth();

/** A station's hours with a reading in month m (0 outside its record). */
function hoursAt(s: Station, m: number): number {
  if (!s.months) return 0;
  const i = m - mIdx(s.months.from);
  return i >= 0 && i < s.months.h.length ? s.months.h[i] : 0;
}

function hoursIn(s: Station, a: number, b: number): number {
  let n = 0;
  for (let m = a; m <= b; m++) n += hoursAt(s, m);
  return n;
}

/** A link's months: "201401" (one month) or "201401-201506" (first and last, inclusive), absolute UTC months. */
function parseMonths(v: string | null): [number, number] | null {
  const m = /^(\d{4})(\d{2})(?:-(\d{4})(\d{2}))?$/.exec(v ?? "");
  const valid = (y?: string, mo?: string) => y == null || (Number(y) >= 1990 && Number(mo) >= 1 && Number(mo) <= 12);
  if (!m || !valid(m[1], m[2]) || !valid(m[3], m[4])) return null;
  const a = Number(m[1]) * 12 + Number(m[2]) - 1;
  const b = m[3] ? Number(m[3]) * 12 + Number(m[4]) - 1 : a;
  const [lo, hi] = [Math.min(a, b), Math.min(Math.max(a, b), thisMonth())];
  return lo <= hi ? [lo, hi] : null; // a range wholly after this month reads as none
}

const monthCode = (m: number) => `${Math.floor(m / 12)}${String((m % 12) + 1).padStart(2, "0")}`;

/** The months chosen on the coverage strip, first and last (inclusive), or none; a link's `months` sets them. */
let RANGE: [number, number] | null = null;
let LINK_READ = false;
/** The station a link names (`meter=`), opened once the station list has loaded. */
let LINK_METER: string | null = null;
/** A link's window (`window=2019` or `window=recent`) and zoom (`span=20190301T00Z-20190315T00Z`, absolute UTC hours),
 * applied to the station it opens. */
let LINK_WINDOW: string | null = null;
let LINK_SPAN: [number, number] | null = null;
/** The span still to apply once the station's window has loaded. */
let PENDING_SPAN: [number, number] | null = null;

const hourCode = (t: number) => new Date(t).toISOString().slice(0, 13).replace(/[-:]/g, "") + "Z";

/** A link's span: two UTC hours, "20190301T00Z-20190315T00Z", in order and at least ZOOM_MIN hours apart. */
function parseSpan(v: string | null): [number, number] | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})Z-(\d{4})(\d{2})(\d{2})T(\d{2})Z$/i.exec(v ?? "");
  if (!m) return null;
  const a = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4]), b = Date.UTC(+m[5], +m[6] - 1, +m[7], +m[8]);
  return Number.isFinite(a) && Number.isFinite(b) && b - a >= ZOOM_MIN * 3.6e6 ? [a, b] : null;
}

/** The window a station opens on: the last 30 days where it reports, else its last year. */
const defaultWindow = (s: Station): "recent" | number => (live(s) || !s.years.length ? "recent" : s.years[s.years.length - 1]);

/** The view's part of the page's address: the chosen months ("months=201401-201506"), the open station, the full
 * station view, and the station's window and zoom where they are not where it opens. */
export function linkParams(): [string, string][] {
  const out: [string, string][] = [];
  if (RANGE) out.push(["months", RANGE[0] === RANGE[1] ? monthCode(RANGE[0]) : `${monthCode(RANGE[0])}-${monthCode(RANGE[1])}`]);
  const id = PICK?.id ?? LINK_METER;
  if (id) out.push(["meter", id]);
  if (id && FULL) out.push(["full", "1"]);
  if (PICK) {
    if (WINDOW !== defaultWindow(PICK)) out.push(["window", String(WINDOW)]);
    if (ZOOM && SHOWN) out.push(["span", `${hourCode(SHOWN.t0)}-${hourCode(SHOWN.t0 + SHOWN.n * 3.6e6)}`]);
  } else if (LINK_METER) {
    if (LINK_WINDOW) out.push(["window", LINK_WINDOW]);
    if (LINK_SPAN) out.push(["span", `${hourCode(LINK_SPAN[0])}-${hourCode(LINK_SPAN[1])}`]);
  }
  return out;
}

/** The address follows a zoom or a pan a moment after it stops, not at every step. */
let SYNC_SOON: ReturnType<typeof setTimeout> | undefined;
function syncSoon(): void {
  clearTimeout(SYNC_SOON);
  SYNC_SOON = setTimeout(() => HOST?.syncUrl(), 300);
}
/** The per-station chart lists only the stations inside the map's view. */
let IN_VIEW = false;
/** The coverage strips' shared month axis: from the earliest station's first month to this month. */
let AX = { m0: 0, n: 1 };
/** Stations reporting per source and month, on AX. */
let COUNTS = new Map<string, number[]>();
const COV_L = 78;
const COV_ROW = 16;

function setAxis(all: Station[]): void {
  const firsts = all.filter((s) => s.months).map((s) => mIdx(s.months!.from));
  const m0 = firsts.length ? Math.min(...firsts) : thisMonth();
  AX = { m0, n: thisMonth() - m0 + 1 };
  COUNTS = new Map(SOURCES.map(([src]) => {
    const mine = all.filter((s) => s.src === src && s.months);
    return [src, Array.from({ length: AX.n }, (_, i) => mine.reduce((k, s) => k + (hoursAt(s, AX.m0 + i) ? 1 : 0), 0))];
  }));
}

/** Year ticks on an axis `width` px wide from x0: every 5 years across more than 15 (or on a narrow axis), else every
 * year. */
function yearTicks(h: number, x0: number, width: number): string {
  const y0 = Math.floor(AX.m0 / 12), y1 = Math.floor((AX.m0 + AX.n - 1) / 12);
  const step = y1 - y0 > 15 || width / (y1 - y0 + 1) < 30 ? 5 : 1;
  const w = width / AX.n;
  let out = "";
  for (let y = Math.ceil(y0 / step) * step; y <= y1; y += step) {
    const x = x0 + (y * 12 - AX.m0) * w;
    if (x < x0) continue;
    out += `<line x1="${x}" x2="${x}" y1="0" y2="${h}" class="fleet-rule"/><text x="${x}" y="${h + 11}" text-anchor="middle" class="fleet-tick">${y}</text>`;
  }
  return out;
}

/** One row per source: a cell per month where any of its stations holds a reading, darker with more stations. */
function coverageSvg(): string {
  const w = PLOT_W / AX.n;
  const h = SOURCES.length * COV_ROW;
  const fill = gold();
  let rows = "";
  SOURCES.forEach(([src], r) => {
    const counts = COUNTS.get(src) ?? [];
    const top = Math.max(1, ...counts);
    const y = r * COV_ROW;
    rows += `<text x="${COV_L - 6}" y="${y + COV_ROW / 2 + 3}" text-anchor="end" class="fleet-sub">${SHORT[src]}</text>`;
    counts.forEach((c, i) => {
      if (c) rows += `<rect x="${(COV_L + i * w).toFixed(2)}" y="${y + 2}" width="${(w + 0.4).toFixed(2)}" height="${COV_ROW - 4}" fill="${fill}" fill-opacity="${(0.2 + (0.8 * c) / top).toFixed(2)}"/>`;
    });
  });
  const sel = RANGE ? `<rect class="meters-sel" x="${COV_L + (RANGE[0] - AX.m0) * w}" y="0" width="${(RANGE[1] - RANGE[0] + 1) * w}" height="${h}"/>` : "";
  return `<svg class="fleet-strip meters-cov" viewBox="0 0 ${COV_L + PLOT_W + 4} ${h + 14}" width="${COV_L + PLOT_W + 4}" role="img" aria-label="Stations reporting per month, by source">` +
    `${yearTicks(h, COV_L, PLOT_W)}${rows}<rect class="meters-sel meters-drag" x="0" y="0" width="0" height="${h}" visibility="hidden"/>${sel}</svg>`;
}

/** The month under a pointer on the coverage strip (clamped to it). */
function monthAt(el: Element, clientX: number): number {
  const r = el.getBoundingClientRect();
  const vb = COV_L + PLOT_W + 4;
  const x = ((clientX - r.left) * vb) / r.width - COV_L;
  return AX.m0 + Math.max(0, Math.min(AX.n - 1, Math.floor((x / PLOT_W) * AX.n)));
}

function readout(text: string): void {
  const el = document.getElementById("meters-readout");
  if (el) el.textContent = text;
}

const READOUT_HELP = "Point at a month for its stations. Drag across months (or click one) to keep the stations holding readings in them, on the map and in the list.";

/** A range chosen or cleared: the dock, the list, the month-by-month chart and the map follow. */
function rangeChanged(): void {
  renderDock();
  renderList();
  drawEach();
  void syncMap();
  HOST?.syncUrl();
}

function hookCoverage(svg: SVGSVGElement): void {
  const drag = svg.querySelector<SVGRectElement>(".meters-drag")!;
  const w = PLOT_W / AX.n;
  let from: number | null = null;
  const band = (a: number, b: number) => {
    const [lo, hi] = a <= b ? [a, b] : [b, a];
    drag.setAttribute("x", String(COV_L + (lo - AX.m0) * w));
    drag.setAttribute("width", String((hi - lo + 1) * w));
    drag.setAttribute("visibility", "visible");
  };
  svg.addEventListener("pointermove", (e) => {
    const m = monthAt(svg, e.clientX);
    if (from != null) band(from, m);
    const parts = SOURCES.map(([src]) => [SHORT[src], COUNTS.get(src)?.[m - AX.m0] ?? 0] as const).filter(([, c]) => c);
    readout(`${mText(m)}: ${parts.length ? parts.map(([n, c]) => `${n} ${c}`).join(", ") : "no station holds a reading"}${parts.length ? " stations" : ""}.`);
  });
  svg.addEventListener("pointerleave", () => {
    if (from == null) readout(READOUT_HELP);
  });
  svg.addEventListener("pointerdown", (e) => {
    from = monthAt(svg, e.clientX);
    svg.setPointerCapture(e.pointerId);
    band(from, from);
  });
  svg.addEventListener("pointerup", (e) => {
    if (from == null) return;
    const m = monthAt(svg, e.clientX);
    RANGE = from <= m ? [from, m] : [m, from];
    from = null;
    rangeChanged();
  });
}

/** Rows of the per-station chart: per source, a header, then its stations by first month. */
type EachRow = { head: string } | { s: Station };
let EACH: { rows: EachRow[]; rowH: number; y: number[] } | null = null;
const EACH_L = 150;

function eachList(): Station[] {
  const all = (DOC?.stations ?? []).filter((s) => s.months);
  if (!IN_VIEW || !MAPREF) return all;
  const b = MAPREF.getBounds();
  return all.filter((s) => b.contains([s.lon, s.lat]));
}

/** One row per station on the shared axis, a cell per month holding readings, darker as more of its hours do. */
function drawEach(): void {
  const box = EL?.querySelector<HTMLElement>("#meters-each-plot");
  if (!box || !EL?.querySelector<HTMLDetailsElement>(".meters-each")?.open) return;
  const list = eachList();
  const rows: EachRow[] = [];
  for (const [src] of SOURCES) {
    const mine = list.filter((s) => s.src === src).sort((p, q) => p.months!.from.localeCompare(q.months!.from) || p.name.localeCompare(q.name));
    if (!mine.length) continue;
    rows.push({ head: `${SHORT[src]} (${mine.length})` });
    for (const s of mine) rows.push({ s });
  }
  const n = rows.length - rows.filter((r) => "head" in r).length;
  if (!n) {
    box.innerHTML = `<p class="note">No station in the map's view holds a reading.</p>`;
    EACH = null;
    return;
  }
  const rowH = n <= 40 ? 12 : n <= 120 ? 6 : 4;
  const headH = 13;
  const y: number[] = [];
  let top = 0;
  for (const r of rows) {
    y.push(top);
    top += "head" in r ? headH : rowH;
  }
  EACH = { rows, rowH, y };
  const width = EACH_L + EACH_W + 4;
  const ratio = window.devicePixelRatio || 1;
  box.innerHTML = `<canvas></canvas>`;
  const canvas = box.querySelector("canvas")!;
  canvas.width = width * ratio;
  canvas.height = (top + 14) * ratio;
  canvas.style.width = `${width}px`;
  canvas.style.height = `${top + 14}px`;
  const g = canvas.getContext("2d")!;
  g.scale(ratio, ratio);
  const ink = dim();
  const w = EACH_W / AX.n;
  // year rules and labels
  g.strokeStyle = css("--chart-rule", "rgba(128,128,128,0.3)");
  g.fillStyle = ink;
  g.font = "9px ui-monospace, monospace";
  g.textAlign = "center";
  const y0 = Math.floor(AX.m0 / 12), y1 = Math.floor((AX.m0 + AX.n - 1) / 12);
  const step = y1 - y0 > 15 ? 5 : 1;
  for (let yr = Math.ceil(y0 / step) * step; yr <= y1; yr += step) {
    const x = EACH_L + (yr * 12 - AX.m0) * w;
    if (x < EACH_L) continue;
    g.beginPath();
    g.moveTo(x + 0.5, 0);
    g.lineTo(x + 0.5, top);
    g.stroke();
    g.fillText(String(yr), x, top + 11);
  }
  if (RANGE) {
    g.fillStyle = css("--chart-rule", "rgba(128,128,128,0.3)");
    g.fillRect(EACH_L + (RANGE[0] - AX.m0) * w, 0, (RANGE[1] - RANGE[0] + 1) * w, top);
  }
  const fill = gold();
  g.textAlign = "right";
  rows.forEach((r, k) => {
    if ("head" in r) {
      g.globalAlpha = 1;
      g.fillStyle = ink;
      g.font = "600 10px system-ui, sans-serif";
      g.textAlign = "left";
      g.fillText(r.head, 0, y[k] + 10);
      g.textAlign = "right";
      return;
    }
    const s = r.s;
    if (rowH >= 12) {
      g.globalAlpha = 1;
      g.fillStyle = ink;
      g.font = "10px system-ui, sans-serif";
      const name = s.name.length > 26 ? `${s.name.slice(0, 25)}…` : s.name;
      g.fillText(name, EACH_L - 6, y[k] + rowH - 3);
    }
    g.fillStyle = fill;
    const f = mIdx(s.months!.from);
    s.months!.h.forEach((hrs, i) => {
      if (!hrs) return;
      g.globalAlpha = 0.25 + 0.75 * Math.min(1, hrs / mHours(f + i));
      g.fillRect(EACH_L + (f + i - AX.m0) * w, y[k] + 0.5, Math.max(1, w + 0.4), rowH - 1);
    });
  });
  g.globalAlpha = 1;
  const at = (e: MouseEvent): { s: Station; m: number } | null => {
    if (!EACH) return null;
    const rect = canvas.getBoundingClientRect();
    const py = e.clientY - rect.top, px = e.clientX - rect.left - EACH_L;
    const k = EACH.y.findIndex((yy, i) => py >= yy && (i === EACH!.y.length - 1 || py < EACH!.y[i + 1]));
    if (k < 0) return null;
    const r = EACH.rows[k];
    if ("head" in r) return null;
    return { s: r.s, m: AX.m0 + Math.max(0, Math.min(AX.n - 1, Math.floor((px / EACH_W) * AX.n))) };
  };
  const tip = EL?.querySelector<HTMLElement>("#meters-each-readout");
  canvas.addEventListener("mousemove", (e) => {
    const hit = at(e);
    canvas.style.cursor = hit ? "pointer" : "";
    if (hit && tip) tip.textContent = `${hit.s.name} (${SHORT[hit.s.src]}), ${mText(hit.m)}: ${hoursAt(hit.s, hit.m).toLocaleString("en-US")} of ${mHours(hit.m)} hours with a reading.`;
  });
  canvas.addEventListener("click", (e) => {
    const hit = at(e);
    if (hit) void open(hit.s, true, hit.m);
  });
}

/** The open station's own months, a cell per month on its record's span; a click opens that month's year. */
function stationCovSvg(s: Station, tabs: string): string {
  if (!s.months) return tabs;
  const f = mIdx(s.months.from);
  const n = Math.max(12, s.months.h.length);
  const w = PLOT_W / n;
  const h = 14;
  const fill = gold();
  let cells = "";
  s.months.h.forEach((hrs, i) => {
    if (hrs) cells += `<rect x="${(LABEL_W + i * w).toFixed(2)}" y="1" width="${(w + 0.4).toFixed(2)}" height="${h - 2}" fill="${fill}" fill-opacity="${(0.25 + 0.75 * Math.min(1, hrs / mHours(f + i))).toFixed(2)}"><title>${mText(f + i)}: ${hrs} of ${mHours(f + i)} hours</title></rect>`;
  });
  let tk = "";
  const years = n / 12;
  const yEvery = years > 15 || PLOT_W / years < 26 ? 5 : years > 4 || PLOT_W / years < 40 ? 2 : 1;
  for (let m = f; m < f + n; m++) {
    const yr = Math.floor(m / 12);
    if (m % 12 === 0 && yr % yEvery === 0) tk += `<line x1="${LABEL_W + (m - f) * w}" x2="${LABEL_W + (m - f) * w}" y1="0" y2="${h}" class="fleet-rule"/><text x="${LABEL_W + (m - f) * w}" y="${h + 11}" text-anchor="middle" class="fleet-tick">${yr}</text>`;
  }
  if (!tk || n <= 24) tk += `<text x="${LABEL_W}" y="${h + 11}" class="fleet-tick">${mText(f)}</text>`;
  return `<figure class="fleet-fig meters-record"><figcaption><span>Hours with a reading per month</span>${tabs}</figcaption><div class="fleet-scroll">` +
    `<svg class="fleet-strip meters-own" data-from="${f}" data-n="${n}" viewBox="0 0 ${LABEL_W + PLOT_W + 4} ${h + 14}" width="${LABEL_W + PLOT_W + 4}" role="img" aria-label="Hours with a reading per month">` +
    `${tk}${cells}</svg></div></figure>`;
}

/* ---------- The dock and the panel ---------- */

const TITLE = "Current meters and profilers";

/** The stations per source, reporting and stopped. */
function sourcesTable(): string {
  if (!DOC) return "";
  const rows = SOURCES.map(([src, name]) => {
    const mine = DOC!.stations.filter((s) => s.src === src);
    if (!mine.length) return "";
    const n = { live: 0, down: 0, ended: 0 };
    mine.forEach((s) => n[state(s)]++);
    const first = mine.map((s) => s.first).filter((d): d is string => !!d).sort()[0];
    return `<tr><th scope="row">${escHtml(name)}</th><td>${n.live}</td><td>${n.down || ""}</td><td>${n.ended}</td><td>${first ? first.slice(0, 4) : ""}</td></tr>`;
  }).join("");
  return `<div class="fleet-scroll"><table class="fleet-table"><caption>Stations by source</caption>` +
    `<thead><tr><th>Source</th><th>Reporting</th><th>Down</th><th>Stopped</th><th>Since</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

/** The dock: the open station, or with none open, what the view holds, the sources and the coverage strip. */
function renderDock(): void {
  if (!DOCK || !DOC) return;
  if (PICK) {
    void drawStation(PICK);
    return;
  }
  markFull(); // no station open: the overview's layout and masthead
  fitWidth();
  const all = DOC.stations;
  const n = { live: 0, down: 0, ended: 0 };
  all.forEach((s) => n[state(s)]++);
  const span = RANGE ? (RANGE[0] === RANGE[1] ? mText(RANGE[0]) : `${mText(RANGE[0])} to ${mText(RANGE[1])}`) : "";
  const hit = RANGE ? all.filter((s) => hoursIn(s, RANGE![0], RANGE![1])).length : 0;
  DOCK.innerHTML =
    `<h2 class="station-group">${TITLE}</h2>` +
    `<p class="note">${all.length} stations that measured or measure the current on the shelf: ${n.live} reporting now (gold on the map), ` +
    `${n.down ? `${n.down} down (magenta: listed by their operator, no reading for over ${DOWN_H / 24} days), ` : ""}and ${n.ended} stopped (gray rings). ` +
    `Hourly means of each station's readings, split along its axis (the flood direction for CO-OPS meters, true north for the others) and across it. A missing hour is left blank. ` +
    `Open a station from the map or the list under it; it opens here.</p>` +
    sourcesTable() +
    `<figure class="fleet-fig"><figcaption>Stations holding readings per month, by source (darker: more stations)</figcaption><div class="fleet-scroll">${coverageSvg()}</div></figure>` +
    `<p class="note meters-readout" id="meters-readout" aria-live="polite">${READOUT_HELP}</p>` +
    (RANGE ? `<p class="note">Readings in ${span}: ${hit} station${hit === 1 ? "" : "s"}, on the map and in the list. <button type="button" class="meters-clear">Show all stations</button></p>` : "");
  hookCoverage(DOCK.querySelector<SVGSVGElement>(".meters-cov")!);
  DOCK.querySelector(".meters-clear")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    RANGE = null;
    rangeChanged();
  });
}

/** The section below the overview: the stations month by month (the list is under the map, the station beside it). */
function render(): void {
  if (!EL || !DOC) return;
  const wasOpen = !!EL.querySelector<HTMLDetailsElement>(".meters-each")?.open;
  setAxis(DOC.stations);
  EL.innerHTML =
    `<h2 class="station-group">${TITLE}: each station's record</h2>` +
    `<details class="meters-each"${wasOpen ? " open" : ""}><summary>Each station, month by month</summary>` +
    `<p class="note"><label><input type="checkbox" class="meters-inview"${IN_VIEW ? " checked" : ""}> Only the stations in the map's view</label>. ` +
    `Darker: more of the month's hours hold a reading. Point at a row for its station; click to open it at that month's year.</p>` +
    `<p class="note" id="meters-each-readout" aria-live="polite"></p>` +
    `<div class="fleet-scroll" id="meters-each-plot"></div></details>`;
  EL.querySelector(".meters-each")?.addEventListener("toggle", () => drawEach());
  EL.querySelector<HTMLInputElement>(".meters-inview")?.addEventListener("change", (ev) => {
    IN_VIEW = (ev.target as HTMLInputElement).checked;
    drawEach();
  });
  renderList();
  drawEach();
  renderDock();
}

/** The status column is the dock's place in this view (the dock holds the sources): nothing to draw there. */
/** The page's Stations menu in this view: the current meters in place of the buoys and shore stations. The open
 * station's nearest first, then the reporting stations and the down ones, and a way back to all of them; the open
 * station names the menu. Null with the view off. */
export function menuHtml(): string | null {
  const m = menuGroups();
  return m && `<details class="place-menu meters-menu"><summary class="tab${PICK ? " current" : ""}">${escHtml(m.name)}</summary><div class="place-pop">${m.html}</div></details>`;
}

/** The menu's name (the open station, or "Current meters") and its groups of links: the band's menu on a wide screen,
 * the top bar's place picker on a phone. Null with the view off. */
export function menuGroups(): { name: string; html: string } | null {
  if (!ON || !DOC) return null;
  // Each link's address: the station in the full view at its own path, or beside the map; "" for all of them. The open
  // station's window and zoom stay with it.
  const href = (id: string) => {
    const u = new URL(location.href);
    const base = HOST?.meterBase;
    if (!base) {
      u.searchParams.set("meter", id);
      return escHtml(`${u.pathname}${u.search}`);
    }
    for (const k of ["meter", "full", "window", "span"]) u.searchParams.delete(k);
    if (id && FULL) {
      u.pathname = meterPath(base, id);
      u.searchParams.delete("view");
    } else {
      u.pathname = base;
      u.searchParams.set("view", "meters");
      if (id) u.searchParams.set("meter", id);
    }
    return escHtml(`${u.pathname}${u.search.replace(/%2C/g, ",")}`);
  };
  const item = (s: Station) =>
    `<a href="${href(s.id)}" data-meter="${s.id}" class="meters-pick-${state(s)}"${PICK === s ? ' aria-current="page"' : ""}>${escHtml(s.name)}</a>`;
  const byName = (a: Station, b: Station) => a.name.localeCompare(b.name);
  const near = PICK ? DOC.stations.filter((x) => x !== PICK).map((x) => [x, km(PICK!, x)] as const).sort((p, q) => p[1] - q[1]).slice(0, 6).map(([x]) => x) : [];
  const group = (title: string, list: Station[]) => (list.length ? `<p class="place-group">${title}</p>${list.map(item).join("")}` : "");
  const html =
    group("Nearest", near) +
    group("Reporting", DOC.stations.filter((s) => state(s) === "live").sort(byName)) +
    group("Down", DOC.stations.filter((s) => state(s) === "down").sort(byName)) +
    `<p class="place-group">All</p><a href="${href("")}" data-meter="">All ${DOC.stations.length} stations, on the map and in the list</a>`;
  return { name: PICK?.name ?? "Current meters", html };
}

/** The Stations menu's current meters (the band's menu, or the top bar's picker on a phone): a click opens the station
 * here (a new tab or window follows the link). */
let MENU_HOOKED = false;
function hookMenu(): void {
  if (MENU_HOOKED) return;
  MENU_HOOKED = true;
  document.addEventListener("click", (e) => {
    const a = (e.target as Element | null)?.closest?.(".meters-menu a[data-meter], #place-panel a[data-meter]") as HTMLAnchorElement | null;
    if (!a || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    a.closest("details")?.removeAttribute("open");
    if (a.closest("#place-panel")) {
      a.closest("#place-panel")!.classList.remove("open");
      document.getElementById("place-pick")?.setAttribute("aria-expanded", "false");
    }
    const s = DOC?.stations.find((x) => x.id === a.dataset.meter);
    if (s) void open(s, true);
    else if (PICK) DOCK?.querySelector<HTMLButtonElement>(".meters-back")?.click();
  });
}

export function statusHtml(): string {
  return "";
}

/** The dock beside the map, in the status column's place, and the list under the map in its column: kept by this
 * module and shown only while the view is on (site.css: .meters-on). */
function dock(): void {
  if (!LISTBOX?.isConnected) {
    const col = document.querySelector<HTMLElement>(".map-col");
    if (col) {
      LISTBOX = document.createElement("section");
      LISTBOX.id = "meters-list";
      LISTBOX.className = "meters-list";
      LISTBOX.setAttribute("aria-label", "Current meters: the stations");
      col.append(LISTBOX);
    }
  }
  if (DOCK?.isConnected) return;
  const status = document.getElementById("status");
  if (!status) return;
  DOCK = document.createElement("section");
  DOCK.id = "meters-dock";
  DOCK.className = "meters-dock";
  DOCK.setAttribute("aria-label", "Current meters: the open station, or all stations");
  status.after(DOCK);
}

let WIDTH_SEEN = 0;
let RESIZE: ReturnType<typeof setTimeout> | undefined;
/** The dock's plots follow its width: redraw once a resize settles. */
function onResize(): void {
  clearTimeout(RESIZE);
  RESIZE = setTimeout(() => {
    const w = DOCK?.clientWidth ?? 0;
    if (!ON || !w || w === WIDTH_SEEN) return;
    WIDTH_SEEN = w;
    renderDock();
  }, 200);
}
let LISTENING = false;

/** Show or hide the view: its dock beside the map, its list under it, its chart in `el` (the page's section area) and
 * its map layers. */
export async function show(on: boolean, el: HTMLElement | null, host: Host & { months?: string | null; meter?: string | null; full?: string | null; window?: string | null; span?: string | null }): Promise<void> {
  ON = on;
  HOST = host;
  if (!LINK_READ) {
    LINK_READ = true;
    RANGE = parseMonths(host.months ?? null); // the page's link, once
    LINK_METER = host.meter ?? null;
    FULL = !!LINK_METER && host.full === "1";
    LINK_WINDOW = host.window === "recent" || /^\d{4}$/.test(host.window ?? "") ? host.window! : null;
    LINK_SPAN = parseSpan(host.span ?? null);
  }
  if (!LISTENING) {
    LISTENING = true;
    window.addEventListener("resize", onResize);
  }
  // The stations' pins hide while the view is on: its own dots include every buoy that carried a current meter.
  document.documentElement.classList.toggle("meters-on", on);
  if (!on) {
    const wasFull = !!overview()?.classList.contains("meters-full");
    markFull(); // off: the page's own layout, masthead and title
    if (wasFull) refit();
    if (DOC) void syncMap();
    return;
  }
  EL = el;
  hookMenu();
  dock();
  if (DOCK && !DOC) DOCK.innerHTML = `<h2 class="station-group">${TITLE}</h2><p class="note">Loading.</p>`;
  try {
    await load();
  } catch (err) {
    console.error(err);
    if (DOCK) DOCK.innerHTML = `<h2 class="station-group">${TITLE}</h2><p class="note">The current meters' station list is unavailable.</p>`;
    return;
  }
  if (!ON) return;
  let missed = false; // a linked station the list does not hold: the address drops it
  if (LINK_METER) {
    const s = DOC?.stations.find((x) => x.id === LINK_METER);
    LINK_METER = null;
    missed = !s;
    if (s) {
      PICK = s;
      WINDOW = defaultWindow(s);
      // With months chosen, the year of the last one, unless a reporting station's months reach last month.
      const y = RANGE ? Math.floor(RANGE[1] / 12) : null;
      if (RANGE && y != null && s.years.includes(y) && !(live(s) && RANGE[1] >= thisMonth() - 1)) WINDOW = y;
      // The link's own window wins; a zoom without one opens the year it starts in, where the last 30 days no longer
      // reach back to it.
      const recentStart = (s.last ? Date.parse(s.last) + 3.6e6 : Date.now()) - LIVE_DAYS * 86400e3;
      const spanYear = LINK_SPAN ? new Date(LINK_SPAN[0]).getUTCFullYear() : null;
      if (LINK_WINDOW === "recent") WINDOW = "recent";
      else if (LINK_WINDOW && s.years.includes(Number(LINK_WINDOW))) WINDOW = Number(LINK_WINDOW);
      else if (LINK_SPAN && spanYear != null && (WINDOW !== "recent" || LINK_SPAN[0] < recentStart) && s.years.includes(spanYear)) WINDOW = spanYear;
      PENDING_SPAN = LINK_SPAN;
    } else FULL = false;
    LINK_WINDOW = null;
    LINK_SPAN = null;
  }
  if (FULL) {
    markFull();
    refit();
  }
  render();
  WIDTH_SEEN = DOCK?.clientWidth ?? 0;
  await syncMap();
  if (FULL) {
    void locate();
    window.scrollTo({ top: 0 }); // a link to the full view opens at the masthead
  }
  renderList(); // the map's bounds are known now
  host.redrawStatus();
  if (RANGE || PICK || missed) host.syncUrl(); // a linked range clamped to this month reads back as it stands
}
