/** The Current meters view: every current meter and buoy current profiler on the shelf, past and present, from the
 * tile store (jobs: shelf_currents.py). Four parts:
 * - coverage: stations holding readings per month by source, on one axis from the first station to now; a drag across
 *   months lists the stations with readings in them and limits the map to those; a fold-out with one row per station
 *   (optionally only those in the map's view), and the open station's own months;
 * - the map: one dot per station, gold where it reports now, a gray ring where it has stopped;
 * - the list: the live stations with their newest reading, and the stopped ones by source with their dates;
 * - one station at a time, loaded on a click: its hourly speed by depth and its current along the station's axis, over
 *   the last 30 days (live) or a whole year, from that station's year files only.
 * The station list is about 0.5 MB once; a year file loads only when its station is opened. A missing hour stays
 * blank: no gap is filled. Loaded on demand by the pages that offer the view (PageParts.meters). */
import { CURRENTS_FLOOR, CURRENTS_RAMP, CURRENTS_RAMP_DARK, CURRENTS_TOP } from "@lhzn-io/timecharts/currents-ramp";
import { getJson } from "@lhzn-io/timecharts/series";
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
const srcName = (s: string) => SOURCES.find(([k]) => k === s)?.[1] ?? s;
const SHORT: Record<string, string> = { coops: "CO-OPS", neracoos: "NERACOOS", cdip: "CDIP", ndbc: "NDBC", ooi: "OOI" };

let DOC: StationsDoc | null = null;
let LOADING: Promise<void> | null = null;
let ON = false;
let HOST: { syncUrl(): void; redrawStatus(): void } | null = null;
let EL: HTMLElement | null = null;
let PICK: Station | null = null;
/** The window shown for the open station: "recent" (the last 30 days) or a year. */
let WINDOW: "recent" | number = "recent";
const YEARS = new Map<string, Promise<YearDoc | null>>();
const LIVE_DAYS = 30;

const KT_PER_MS = 1.943844;
const dark = () => document.documentElement.dataset.theme !== "light";
const gold = () => getComputedStyle(document.documentElement).getPropertyValue("--now").trim() || "#d8a23a";
const dim = () => getComputedStyle(document.documentElement).getPropertyValue("--dim").trim() || "#888888";

async function load(): Promise<void> {
  LOADING ??= getJson<StationsDoc>(`${TILES}stations.json`).then((doc) => {
    DOC = doc;
  });
  return LOADING;
}

/** A station's year file, fetched once (null where the store has none). */
function year(id: string, y: number): Promise<YearDoc | null> {
  const k = `${id}/${y}`;
  if (!YEARS.has(k)) YEARS.set(k, getJson<YearDoc>(`${TILES}${k}.json`).catch(() => null));
  return YEARS.get(k)!;
}

const live = (s: Station) => s.status === "live";
const day = (iso: string | null) => (iso ? iso.slice(0, 10) : "?");
const binText = (b: Bin | undefined) =>
  !b ? "" : b.label ?? (b.depth_m != null ? `${Math.round(b.depth_m)} m` : b.dist_m != null ? `${Math.round(b.dist_m)} m from the meter` : `bin ${b.key}`);
/** A bin's row label: its depth or its distance from the meter in meters, else the last part of its name. */
const binShort = (b: Bin) =>
  b.depth_m != null ? `${Math.round(b.depth_m)} m` : b.dist_m != null ? `${Math.round(b.dist_m)} m` : (b.label?.split(",").pop()?.trim() ?? b.key);
const axisText = (s: { axis: string; axis_deg: number }) =>
  s.axis === "flood" ? `toward the flood direction (${Math.round(s.axis_deg)}° true)` : "toward true north";
const ageText = (iso: string, now: number) => {
  const h = (now - Date.parse(iso)) / 3.6e6;
  return h < 48 ? `${Math.max(0, Math.round(h))} h ago` : `${Math.round(h / 24)} days ago`;
};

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
    properties: { id: s.id, live: live(s) ? 1 : 0, on: !RANGE || hoursIn(s, RANGE[0], RANGE[1]) ? 1 : 0 },
  }));
}

const LAYERS = ["meters-ended", "meters-live"] as const;
let HOOKED = false;
let MAPREF: { getBounds(): { contains(p: [number, number]): boolean } } | null = null;

async function syncMap(): Promise<void> {
  const mapMod = await import("../map");
  const map = await mapMod.mapReady();
  MAPREF = map;
  const add = (m: typeof map) => {
    if (!DOC) return;
    const data = { type: "FeatureCollection" as const, features: features() };
    const source = m.getSource("meters") as { setData(d: unknown): void } | undefined;
    if (source) source.setData(data);
    else m.addSource("meters", { type: "geojson", data });
    const edge = dark() ? "#111111" : "#faf7f0";
    if (!m.getLayer("meters-ended"))
      m.addLayer({
        id: "meters-ended", type: "circle", source: "meters", filter: ["==", ["get", "live"], 0],
        paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 5, 2.5, 10, 5], "circle-color": "rgba(0,0,0,0)", "circle-stroke-width": 1.2, "circle-stroke-color": dim(), "circle-stroke-opacity": 0.8 },
      });
    if (!m.getLayer("meters-live"))
      m.addLayer({
        id: "meters-live", type: "circle", source: "meters", filter: ["==", ["get", "live"], 1],
        paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 5, 4.5, 10, 7.5], "circle-color": gold(), "circle-stroke-width": 1, "circle-stroke-color": edge },
      });
    m.setFilter("meters-ended", ["all", ["==", ["get", "live"], 0], ["==", ["get", "on"], 1]]);
    m.setFilter("meters-live", ["all", ["==", ["get", "live"], 1], ["==", ["get", "on"], 1]]);
    m.setPaintProperty("meters-ended", "circle-stroke-color", dim());
    m.setPaintProperty("meters-live", "circle-color", gold());
    m.setPaintProperty("meters-live", "circle-stroke-color", edge);
    for (const id of LAYERS) m.setLayoutProperty(id, "visibility", ON ? "visible" : "none");
  };
  if (!HOOKED) {
    HOOKED = true;
    mapMod.onStyle((m) => add(m)); // again after a theme change replaces the style
    map.on("moveend", () => {
      if (ON && IN_VIEW) drawEach();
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

/* ---------- The list ---------- */

function readingHtml(s: Station): string {
  const r = s.last_obs;
  if (!r) return `<small>no reading yet</small>`;
  const b = s.bins.find((x) => x.key === r.bin);
  return `${r.spd_kt.toFixed(2)} kt toward ${r.dir_deg}°<br><small>${escHtml(binText(b))}; ${ageText(r.time, Date.now())}</small>`;
}

function liveTable(list: Station[]): string {
  const rows = list.map((s) =>
    `<tr><th scope="row"><button type="button" class="meters-open" data-id="${s.id}">${escHtml(s.name)}</button><br><small>${escHtml(s.operator)}</small></th>` +
    `<td>${readingHtml(s)}</td><td>${s.bins.length > 1 ? `${s.bins.length} depths` : "1 depth"}</td><td>${day(s.first)}</td></tr>`).join("");
  return `<table class="fleet-table meters-table"><caption>Reporting now: ${list.length} stations, newest hourly mean</caption>` +
    `<thead><tr><th>Station</th><th>Newest</th><th>Depths</th><th>Since</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function endedHtml(list: Station[]): string {
  return SOURCES.map(([src]) => {
    const mine = list.filter((s) => s.src === src).sort((a, b) => (b.last ?? "").localeCompare(a.last ?? ""));
    if (!mine.length) return "";
    const items = mine.map((s) =>
      `<li><button type="button" class="meters-open" data-id="${s.id}">${escHtml(s.name)}</button> ` +
      `<small>${day(s.first)} to ${day(s.last)}${s.project ? `; ${escHtml(s.project)}` : ""}${s.url ? `; <a href="${s.url}">record at ${escHtml(s.operator)}</a>` : ""}</small></li>`).join("");
    return `<details class="meters-ended"><summary>${escHtml(srcName(src))}: ${mine.length} stopped</summary><ul>${items}</ul></details>`;
  }).join("");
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
  const listed = s.bins.length ? s.bins : docs[docs.length - 1].bins;
  const bins = listed.every((b) => b.depth_m != null) ? [...listed].sort((p, q) => p.depth_m! - q.depth_m!) : listed;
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

/** The bin the line follows: the newest reading's (the real-time bin for CO-OPS), else the first. */
const lineBin = (s: Station, f: Frame) => Math.max(0, f.bins.findIndex((b) => b.key === s.last_obs?.bin));

const PLOT_W = 720;
const LABEL_W = 92;

/** Speed by depth and hour on the tempo ramp, one column per pixel (the hours in it averaged); blank where none. */
function drawSpeed(canvas: HTMLCanvasElement, f: Frame): void {
  const rows = f.bins.length;
  const rowH = rows > 12 ? 6 : rows > 1 ? 10 : 18;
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

/** Ticks on the window's time axis: days across 30 days, months across a year. */
function ticks(f: Frame): { x: number; label: string }[] {
  const out: { x: number; label: string }[] = [];
  const span = f.n * 3.6e6;
  const end = f.t0 + span;
  if (f.n <= 24 * 40) {
    for (let t = Math.ceil(f.t0 / 86400e3) * 86400e3; t < end; t += 86400e3) {
      const d = new Date(t);
      if (f.n <= 24 * 10 || d.getUTCDay() === 1) out.push({ x: ((t - f.t0) / span) * PLOT_W, label: `${d.getUTCMonth() + 1}/${d.getUTCDate()}` });
    }
  } else {
    const y = new Date(f.t0).getUTCFullYear();
    for (let m = 0; m < 12; m++) {
      const t = Date.UTC(y, m, 1);
      if (t >= f.t0 && t < end) out.push({ x: ((t - f.t0) / span) * PLOT_W, label: new Date(t).toLocaleDateString("en-US", { month: "short", timeZone: "UTC" }) });
    }
  }
  return out;
}

/** The current along the station's axis at one bin, gold, with zero marked; hours missing leave a break. */
function alongSvg(s: Station, f: Frame, r: number): string {
  const h = 120;
  const vals = f.a[r];
  const finite = vals.filter((v): v is number => v != null);
  const top = Math.max(0.2, ...finite.map(Math.abs));
  const y = (v: number) => h / 2 - (v / top) * (h / 2 - 6);
  const per = PLOT_W / f.n;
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
  const tk = ticks(f).map((t) => `<line x1="${LABEL_W + t.x}" x2="${LABEL_W + t.x}" y1="0" y2="${h}" class="fleet-rule"/><text x="${LABEL_W + t.x}" y="${h + 11}" text-anchor="middle" class="fleet-tick">${t.label}</text>`).join("");
  const sign = s.axis === "flood" ? ["flood", "ebb"] : ["north", "south"];
  return `<svg class="fleet-strip" viewBox="0 0 ${LABEL_W + PLOT_W + 4} ${h + 14}" width="${LABEL_W + PLOT_W + 4}" role="img" aria-label="Current along the axis, knots">` +
    `${tk}<line x1="${LABEL_W}" x2="${LABEL_W + PLOT_W}" y1="${h / 2}" y2="${h / 2}" class="fleet-rule"/>` +
    `<text x="0" y="12" class="fleet-sub">+${top.toFixed(1)} kt ${sign[0]}</text><text x="0" y="${h / 2 + 4}" class="fleet-sub">0</text><text x="0" y="${h - 2}" class="fleet-sub">${top.toFixed(1)} kt ${sign[1]}</text>` +
    `<path d="${path}" transform="translate(${LABEL_W},0)" fill="none" stroke="${gold()}" stroke-width="1.2"/></svg>`;
}

function binLabels(f: Frame): string {
  const rows = f.bins.length;
  const rowH = rows > 12 ? 6 : rows > 1 ? 10 : 18;
  const every = rows > 12 ? Math.ceil(rows / 8) : 1;
  return f.bins.map((b, i) => (i % every ? "" : `<text x="${LABEL_W - 6}" y="${i * rowH + rowH / 2 + 3}" text-anchor="end" class="fleet-tick">${escHtml(binShort(b))}</text>`)).join("");
}

async function drawStation(s: Station): Promise<void> {
  const box = EL?.querySelector<HTMLElement>("#meters-station");
  if (!box) return;
  const yearsBtns = [`<button class="tab" type="button" data-win="recent" aria-pressed="${WINDOW === "recent"}">Last ${LIVE_DAYS} days${live(s) ? "" : " of record"}</button>`,
    ...[...s.years].reverse().map((y) => `<button class="tab" type="button" data-win="${y}" aria-pressed="${WINDOW === y}">${y}</button>`)].join("");
  box.innerHTML =
    `<h3>${escHtml(s.name)}</h3>` +
    `<p class="note">${escHtml(s.operator)}${s.project ? `, ${escHtml(s.project)}` : ""}. ${live(s) ? "Reporting" : "Stopped"}; records ${day(s.first)} to ${day(s.last)}.` +
    `${s.url ? ` <a href="${s.url}">The operator's record</a>.` : ""}</p>` + stationCovSvg(s) +
    `<div class="tabs meters-years" role="group" aria-label="Window">${yearsBtns}</div><p class="note">Loading.</p>`;
  const own = box.querySelector<SVGSVGElement>(".meters-own");
  own?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const r = own.getBoundingClientRect();
    const x = ((ev.clientX - r.left) * (LABEL_W + PLOT_W + 4)) / r.width - LABEL_W;
    const m = Number(own.dataset.from) + Math.floor((x / PLOT_W) * Number(own.dataset.n));
    const y = Math.floor(m / 12);
    if (x >= 0 && s.years.includes(y) && WINDOW !== y) {
      WINDOW = y;
      void drawStation(s);
    }
  });
  box.querySelectorAll<HTMLButtonElement>("[data-win]").forEach((b) =>
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      WINDOW = b.dataset.win === "recent" ? "recent" : Number(b.dataset.win);
      void drawStation(s);
    }),
  );
  const f = await frame(s);
  if (PICK !== s) return; // another station was opened meanwhile
  const out = box.querySelector<HTMLElement>("p.note:last-child")!;
  if (!f || !f.a.some((row) => row.some((v) => v != null))) {
    out.textContent = WINDOW === "recent" ? `No hourly means in the last ${LIVE_DAYS} days of its record.` : `No hourly means in ${WINDOW}.`;
    return;
  }
  const r = lineBin(s, f);
  const rows = f.bins.length;
  const rowH = rows > 12 ? 6 : rows > 1 ? 10 : 18;
  const fig = document.createElement("div");
  fig.innerHTML =
    `<figure class="fleet-fig"><figcaption>Speed by ${f.bins.some((b) => b.dist_m != null) ? "distance from the meter" : "depth"}, hourly mean (tempo scale, as the map's currents; blank: no reading)</figcaption>` +
    `<div class="fleet-scroll meters-speed"><svg class="meters-labels" width="${LABEL_W}" height="${rows * rowH}">${binLabels(f)}</svg><canvas></canvas></div></figure>` +
    `<figure class="fleet-fig"><figcaption>Current ${escHtml(axisText(s))} at ${escHtml(binText(f.bins[r]))}, knots</figcaption><div class="fleet-scroll">${alongSvg(s, f, r)}</div></figure>`;
  out.replaceWith(fig);
  drawSpeed(fig.querySelector("canvas")!, f);
}

/** Open a station: its last 30 days if it reports, else its last year; or the year of `month` where it holds one. */
async function open(s: Station, scroll = false, month?: number): Promise<void> {
  PICK = s;
  WINDOW = live(s) || !s.years.length ? "recent" : s.years[s.years.length - 1];
  if (month != null) {
    const held = s.years.find((y) => y >= Math.floor(month / 12)); // years are ascending
    if (held != null) WINDOW = held;
  }
  await drawStation(s);
  if (scroll) EL?.querySelector("#meters-station")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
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

/** The view's part of the page's address: the chosen months ("months=201401-201506"). */
export function linkParams(): [string, string][] {
  if (!RANGE) return [];
  return [["months", RANGE[0] === RANGE[1] ? monthCode(RANGE[0]) : `${monthCode(RANGE[0])}-${monthCode(RANGE[1])}`]];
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

/** Year ticks on the shared axis: every 5 years across more than 15, else every year. */
function yearTicks(h: number): string {
  const y0 = Math.floor(AX.m0 / 12), y1 = Math.floor((AX.m0 + AX.n - 1) / 12);
  const step = y1 - y0 > 15 ? 5 : 1;
  const w = PLOT_W / AX.n;
  let out = "";
  for (let y = Math.ceil(y0 / step) * step; y <= y1; y += step) {
    const x = COV_L + (y * 12 - AX.m0) * w;
    if (x < COV_L) continue;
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
    `${yearTicks(h)}${rows}<rect class="meters-sel meters-drag" x="0" y="0" width="0" height="${h}" visibility="hidden"/>${sel}</svg>`;
}

/** The month under a pointer on a strip drawn on the shared axis (clamped to it). */
function monthAt(el: Element, clientX: number): number {
  const r = el.getBoundingClientRect();
  const vb = COV_L + PLOT_W + 4;
  const x = ((clientX - r.left) * vb) / r.width - COV_L;
  return AX.m0 + Math.max(0, Math.min(AX.n - 1, Math.floor((x / PLOT_W) * AX.n)));
}

function readout(text: string): void {
  const el = EL?.querySelector<HTMLElement>("#meters-readout");
  if (el) el.textContent = text;
}

const READOUT_HELP = "Point at a month for its stations. Drag across months (or click one) to list the stations holding readings in them; the map then shows only those.";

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
    render();
    void syncMap();
    HOST?.syncUrl();
  });
}

/** The stations holding readings in the chosen months, by source, with their hours there. */
function rangeHtml(all: Station[]): string {
  if (!RANGE) return "";
  const [a, b] = RANGE;
  const span = a === b ? mText(a) : `${mText(a)} to ${mText(b)}`;
  const hit = all.map((s) => [s, hoursIn(s, a, b)] as const).filter(([, h]) => h);
  const open = hit.length <= 40;
  const groups = SOURCES.map(([src]) => {
    const mine = hit.filter(([s]) => s.src === src).sort((p, q) => q[1] - p[1]);
    if (!mine.length) return "";
    const items = mine.map(([s, h]) => `<li><button type="button" class="meters-open" data-id="${s.id}" data-month="${a}">${escHtml(s.name)}</button> <small>${h.toLocaleString("en-US")} h</small></li>`).join("");
    return `<details class="meters-ended"${open ? " open" : ""}><summary>${escHtml(srcName(src))}: ${mine.length}</summary><ul>${items}</ul></details>`;
  }).join("");
  return `<div class="meters-range"><p class="note">Readings in ${span}: ${hit.length} station${hit.length === 1 ? "" : "s"}, each with its hours holding a reading. ` +
    `<button type="button" class="meters-clear">Show all stations</button></p>${groups}</div>`;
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
  const width = EACH_L + PLOT_W + 4;
  const ratio = window.devicePixelRatio || 1;
  box.innerHTML = `<canvas></canvas>`;
  const canvas = box.querySelector("canvas")!;
  canvas.width = width * ratio;
  canvas.height = (top + 14) * ratio;
  canvas.style.width = `${width}px`;
  canvas.style.height = `${top + 14}px`;
  const g = canvas.getContext("2d")!;
  g.scale(ratio, ratio);
  const css = getComputedStyle(document.documentElement);
  const ink = css.getPropertyValue("--dim").trim() || "#888888";
  const w = PLOT_W / AX.n;
  // year rules and labels
  g.strokeStyle = css.getPropertyValue("--chart-rule").trim() || "rgba(128,128,128,0.3)";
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
    g.fillStyle = css.getPropertyValue("--chart-rule").trim() || "rgba(128,128,128,0.3)";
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
    return { s: r.s, m: AX.m0 + Math.max(0, Math.min(AX.n - 1, Math.floor((px / PLOT_W) * AX.n))) };
  };
  canvas.addEventListener("mousemove", (e) => {
    const hit = at(e);
    canvas.style.cursor = hit ? "pointer" : "";
    if (hit) readout(`${hit.s.name} (${SHORT[hit.s.src]}), ${mText(hit.m)}: ${hoursAt(hit.s, hit.m).toLocaleString("en-US")} of ${mHours(hit.m)} hours with a reading.`);
  });
  canvas.addEventListener("click", (e) => {
    const hit = at(e);
    if (hit) void open(hit.s, true, hit.m);
  });
}

/** The open station's own months, a cell per month on its record's span; a click opens that month's year. */
function stationCovSvg(s: Station): string {
  if (!s.months) return "";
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
  const yEvery = n > 180 ? 5 : n > 48 ? 2 : 1;
  for (let m = f; m < f + n; m++) {
    const yr = Math.floor(m / 12);
    if (m % 12 === 0 && yr % yEvery === 0) tk += `<line x1="${LABEL_W + (m - f) * w}" x2="${LABEL_W + (m - f) * w}" y1="0" y2="${h}" class="fleet-rule"/><text x="${LABEL_W + (m - f) * w}" y="${h + 11}" text-anchor="middle" class="fleet-tick">${yr}</text>`;
  }
  if (!tk || n <= 24) tk += `<text x="${LABEL_W}" y="${h + 11}" class="fleet-tick">${mText(f)}</text>`;
  return `<figure class="fleet-fig"><figcaption>Hours with a reading per month (click a month for its year)</figcaption><div class="fleet-scroll">` +
    `<svg class="fleet-strip meters-own" data-from="${f}" data-n="${n}" viewBox="0 0 ${LABEL_W + PLOT_W + 4} ${h + 14}" width="${LABEL_W + PLOT_W + 4}" role="img" aria-label="Hours with a reading per month">` +
    `${tk}${cells}</svg></div></figure>`;
}

/* ---------- Panel ---------- */

const TITLE = "Current meters and profilers";

function render(): void {
  if (!EL || !DOC) return;
  const all = DOC.stations;
  const on = all.filter(live).sort((a, b) => a.name.localeCompare(b.name));
  const off = all.filter((s) => !live(s));
  const wasOpen = !!EL.querySelector<HTMLDetailsElement>(".meters-each")?.open;
  setAxis(all);
  EL.innerHTML =
    `<h2 class="station-group">${TITLE}</h2>` +
    `<p class="note">${all.length} stations that measured or measure the current on the shelf: ${on.length} reporting now (gold on the map) and ${off.length} stopped (gray rings). ` +
    `Hourly means of each station's readings, split along its axis (the flood direction for CO-OPS meters, true north for the others) and across it. A missing hour is left blank. Open a station from the list or the map.</p>` +
    `<figure class="fleet-fig"><figcaption>Stations holding readings per month, by source (darker: more stations)</figcaption>` +
    `<div class="fleet-scroll">${coverageSvg()}</div></figure>` +
    `<p class="note meters-readout" id="meters-readout" aria-live="polite">${READOUT_HELP}</p>` +
    rangeHtml(all) +
    `<details class="meters-each"${wasOpen ? " open" : ""}><summary>Each station, month by month</summary>` +
    `<p class="note"><label><input type="checkbox" class="meters-inview"${IN_VIEW ? " checked" : ""}> Only the stations in the map's view</label>. ` +
    `Darker: more of the month's hours hold a reading. Point at a row for its station; click to open it at that month's year.</p>` +
    `<div class="fleet-scroll" id="meters-each-plot"></div></details>` +
    `<section id="meters-station" class="meters-station"></section>` +
    `<div class="fleet-scroll">${liveTable(on)}</div>` +
    `<h3>Stopped</h3>${endedHtml(off)}`;
  EL.querySelectorAll<HTMLButtonElement>(".meters-open").forEach((b) =>
    b.addEventListener("click", (ev) => {
      ev.stopPropagation(); // the sections' own tab handler expects a station around a tab
      const s = all.find((x) => x.id === b.dataset.id);
      if (s) void open(s, true, b.dataset.month ? Number(b.dataset.month) : undefined);
    }),
  );
  hookCoverage(EL.querySelector<SVGSVGElement>(".meters-cov")!);
  EL.querySelector(".meters-clear")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    RANGE = null;
    render();
    void syncMap();
    HOST?.syncUrl();
  });
  EL.querySelector(".meters-each")?.addEventListener("toggle", () => drawEach());
  EL.querySelector<HTMLInputElement>(".meters-inview")?.addEventListener("change", (ev) => {
    IN_VIEW = (ev.target as HTMLInputElement).checked;
    drawEach();
  });
  drawEach();
  if (PICK) void drawStation(PICK);
  HOST?.redrawStatus();
}

/** The status column in the Current meters view: stations per source, reporting and stopped. */
export function statusHtml(): string {
  if (!DOC) return `<p class="note">Loading the current meters.</p>`;
  const rows = SOURCES.map(([src, name]) => {
    const mine = DOC!.stations.filter((s) => s.src === src);
    if (!mine.length) return "";
    const on = mine.filter(live).length;
    const first = mine.map((s) => s.first).filter((d): d is string => !!d).sort()[0];
    return `<tr><th scope="row">${escHtml(name)}</th><td>${on}</td><td>${mine.length - on}</td><td>${first ? first.slice(0, 4) : ""}</td></tr>`;
  }).join("");
  return `<div class="fleet-scroll"><table class="fleet-table"><caption>Current meters and profilers by source</caption>` +
    `<thead><tr><th>Source</th><th>Reporting</th><th>Stopped</th><th>Since</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

/** Show or hide the view: its panel in `el` (the page's section area) and its map layers. */
export async function show(on: boolean, el: HTMLElement | null, host: { syncUrl(): void; redrawStatus(): void; months?: string | null }): Promise<void> {
  ON = on;
  HOST = host;
  if (!LINK_READ) {
    LINK_READ = true;
    RANGE = parseMonths(host.months ?? null); // the page's link, once
  }
  // The stations' pins hide while the view is on: its own dots include every buoy that carried a current meter.
  document.documentElement.classList.toggle("meters-on", on);
  if (!on) {
    if (DOC) void syncMap();
    return;
  }
  EL = el;
  if (EL && !DOC) EL.innerHTML = `<h2 class="station-group">${TITLE}</h2><p class="note">Loading.</p>`;
  try {
    await load();
  } catch (err) {
    console.error(err);
    if (EL) EL.innerHTML = `<h2 class="station-group">${TITLE}</h2><p class="note">The current meters' station list is unavailable.</p>`;
    return;
  }
  if (!ON) return;
  render();
  await syncMap();
  if (RANGE) host.syncUrl(); // a linked range clamped to this month reads back as it stands
}
