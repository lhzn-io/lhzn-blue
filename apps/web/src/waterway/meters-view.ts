/** The Current meters view: every current meter and buoy current profiler on the shelf, past and present, from the
 * tile store (jobs: shelf_currents.py). Three parts:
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
    properties: { id: s.id, live: live(s) ? 1 : 0 },
  }));
}

const LAYERS = ["meters-ended", "meters-live"] as const;
let HOOKED = false;

async function syncMap(): Promise<void> {
  const mapMod = await import("../map");
  const map = await mapMod.mapReady();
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
    m.setPaintProperty("meters-ended", "circle-stroke-color", dim());
    m.setPaintProperty("meters-live", "circle-color", gold());
    m.setPaintProperty("meters-live", "circle-stroke-color", edge);
    for (const id of LAYERS) m.setLayoutProperty(id, "visibility", ON ? "visible" : "none");
  };
  if (!HOOKED) {
    HOOKED = true;
    mapMod.onStyle((m) => add(m)); // again after a theme change replaces the style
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
  if (map.isStyleLoaded()) add(map);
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
    `${s.url ? ` <a href="${s.url}">The operator's record</a>.` : ""}</p>` +
    `<div class="tabs meters-years" role="group" aria-label="Window">${yearsBtns}</div><p class="note">Loading.</p>`;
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

async function open(s: Station, scroll = false): Promise<void> {
  PICK = s;
  WINDOW = live(s) || !s.years.length ? "recent" : s.years[s.years.length - 1];
  await drawStation(s);
  if (scroll) EL?.querySelector("#meters-station")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

/* ---------- Panel ---------- */

const TITLE = "Current meters and profilers";

function render(): void {
  if (!EL || !DOC) return;
  const all = DOC.stations;
  const on = all.filter(live).sort((a, b) => a.name.localeCompare(b.name));
  const off = all.filter((s) => !live(s));
  EL.innerHTML =
    `<h2 class="station-group">${TITLE}</h2>` +
    `<p class="note">${all.length} stations that measured or measure the current on the shelf: ${on.length} reporting now (gold on the map) and ${off.length} stopped (gray rings). ` +
    `Hourly means of each station's readings, split along its axis (the flood direction for CO-OPS meters, true north for the others) and across it. A missing hour is left blank. Open a station from the list or the map.</p>` +
    `<section id="meters-station" class="meters-station"></section>` +
    `<div class="fleet-scroll">${liveTable(on)}</div>` +
    `<h3>Stopped</h3>${endedHtml(off)}`;
  EL.querySelectorAll<HTMLButtonElement>(".meters-open").forEach((b) =>
    b.addEventListener("click", (ev) => {
      ev.stopPropagation(); // the sections' own tab handler expects a station around a tab
      const s = all.find((x) => x.id === b.dataset.id);
      if (s) void open(s, true);
    }),
  );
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
export async function show(on: boolean, el: HTMLElement | null, host: { syncUrl(): void; redrawStatus(): void }): Promise<void> {
  ON = on;
  HOST = host;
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
}
