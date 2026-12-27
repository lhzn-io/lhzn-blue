/** A waterway's page on the engine: the overview (map, time bar, status table, outlook, wind strip), a section per
 * station with its readouts and figures for the selected view, the zoom view, the About dialogs, Collect and the AI
 * prompt. Everything particular to a waterway comes in through mountWaterwayPage: its config (waterways/<id>.ts), its
 * data adapter (adapters/<id>.ts) and its own parts (each station's About, its shore table, its tides diagram). */
import "./places.css";
import { renderLines, YELLOW, type ChartOptions, type Line } from "@lhzn-io/timecharts/chart";
import { wireHints } from "../hints";
import { chainButton, docsLink, navigateTo, revealLinked, wireLinks } from "../links";
import { METHODS, docsHref } from "../methods";
import { compass, windArrow, windGlyphs } from "@lhzn-io/timecharts/wind-dir";
import { comfortTableHtml } from "../comfort-thresholds";
import { smoothByAge } from "../trends";
import type { FieldData, FieldKind, RasterHistory } from "../fields";
import { wireSuggest } from "../suggest";
import {
  COVERAGE_MIN, DAY, DO_LEVELS, HOUR, Hourly, STRAT, dF, getJson, grid, yearLines, type LastObs,
  type Live, type Meta, type MetaSeries, type WaveObs,
} from "@lhzn-io/timecharts/series";
import { mountAdvisories } from "../advisory";
import { ago, escHtml, fmtClock, fmtDate, fmtRun, fmtWhenMin, signed } from "./format";
import { zoned } from "@lhzn-io/timecharts/dst";
import { canFullScreen, FULL_SCREEN_ICON, wireFullScreen } from "@lhzn-io/timecharts/fullscreen";
import { asOfNow, AT, atFuture, atLabel, isAsOf, setAt, sparklineOf } from "./cursor";
import { holdRoom } from "./room";
import { formatMapView, parseMapView, type MapView } from "../map-view";
import { pinTimeline } from "./pin-time";
import { datumOf, DEPTH_LABEL, isWater, noWaterSensor, obsState, overallState, type StationData, stationState, type VarKey, WATER_VARS } from "./station-data";
import { stationPin, stationTables } from "./cells";
import { configureModels } from "./models";
import type { StationDataWaterway } from "./config";
import type { Adapter, Panels, WaveSensor } from "./adapter";
import { type Built, type Fig, legendHtml, openZoom, redrawZoom, visibleYears, wireLegend, wireZoom } from "./figures";
import { stationReadouts } from "./readouts";
import { openAbout, wireAbout } from "./about";
import { configureData, onModelData, requestRedraw } from "./data";
import { archiveLoading, chooseRun, chosenRun, FCST, forecastAt, gfsAt, HRRR_HIST_LABEL, hrrrAsOf, hrrrHist, loadArchivedRuns, loadForecast, mountVintage, noRunNote, runForecastAt, runHeld, setRunRequest, unmountRunSlider } from "./forecast";
import { configureNwps, loadArchivedWaves, loadNecofsWaves, loadNwps, mountNwpsVintage, NECOFS_WAVES, necofsWavesLabel, necofsWavesRuns, necofsWavesSeries, NWPS, nwpsLabel, nwpsRunAt, nwpsRuns, nwpsSeries } from "./nwps";
import { OUTLOOK, outlookHtml } from "./outlook";
import { longRange, mountLongRange, NEXT48, onLongRange } from "./next48";
import { mountRevisions, revisionsOn, setRevisionTime } from "./revisions";
import { ADV, ADV_WIND, advisoriesFor, configureAdvisories, loadAdvisories, zoneOf, zonesInForce } from "./advisories";
import { fitStripDates, hideWsTip, moveStripCursor, showWsTip, windAcrossHtml, WS_BACK, wsPoint } from "./wind-strip";
import { windRoseHtml } from "./wind-rose";
import { DEPARTURE, loadTides, onTides, predictedHour, TIDES } from "./tides";
import { departureBuilt, departureRowsSvg, drawLadder, highestAheadHtml, hiloAround, hiloBuilt, levelBuilt, tidesTable } from "./tides-view";
import { predictionBuilt, predictionRecord } from "./prediction";
import { BINS_WINDOW, meterBinsBuilt, type MeterColours, meterFanSvg, meterFlowBuilt, meterRecord, meterStart, METER_WINDOW } from "./meter";
import { cfs, dailyFlow, ordinal, pct, percentileOf, riverFlow } from "./rivers";
import { gaugePins, riverReadoutsHtml, riverTable, wireRiverHover } from "./rivers-view";
import { dropDown, wireMore } from "./phone-bar";
import { updatedStrip, wireOutageIcon } from "./freshness";
import { BOAT, wireBoat } from "./boat";
import { wireLocate } from "./locate";
import { embedMode, PLOT_PAGES, plotSlug, type PlotPage } from "./embed";
import { wireCollect } from "./prompt";
import { currentSpeed, metricTemp, setUnit, tempOpts, waveUnit, WIND_UNITS, windFmt, windVal, WU } from "./units";
import { CURRENT_PAIR } from "./current-pair";
import { isLevel3d, station3dTabs, station3dView, syncStation3d, wireStation3dTabs } from "./station-3d";
import { configureVirtual, loadVirtual, makeVirtual, virtualFromPath, VIRTUAL_ID, virtualIntro, virtualPath, VIRTUAL_PLOTS, virtualReadouts, virtualSources, VCURRENT, VSST, VWAVES } from "./virtual";

/** The waterway this page is mounted for (mountWaterwayPage), and its parts. */
let CFG: StationDataWaterway;
let PARTS: PageParts;
/** The Bottom view's module (waterway/fleet-view.ts), once a page that offers the view has loaded it. */
let FLEET: typeof import("./fleet-view") | null = null;
/** The Current meters view's module (waterway/meters-view.ts), likewise. */
let METERS: typeof import("./meters-view") | null = null;
/** Its data adapter (waterway/adapter.ts). */
let A: Adapter;
/** The adapter's optional parts, empty where the waterway has none. */
const riverSecs = (): StationData[] => A.RIVER_SECTIONS ?? [];
const panelsOf = (id: string): Panels => A.panelsOf?.(id) ?? {};
const wavesOf = (id: string): WaveSensor | null => A.wavesOf?.(id) ?? null;
const lastWave = (id: string): WaveObs | null => A.lastWave?.(id) ?? null;
const wavesText = (id: string, short?: boolean): string => A.wavesText?.(id, short) ?? "";
/** Station pages (<base><station>/), when the page is mounted with them; the station this page is for (null on the
 * overview). */
let PAGES: { base: string } | null = null;
let STATION_ID: string | null = null;
/** A current meter's address (<base>meters/<id>/): its id, opened in the Current meters view's full station view; ""
 * for <base>meters/ alone (the view); null on any other address. */
let METER_PATH: string | null = null;
/** A virtual buoy's page (<base>at/<lat>,<lon>/): the point read from the models only (waterway/virtual.ts); its
 * station id is VIRTUAL_ID. */
let VIRTUAL: StationData | null = null;
/** The plot page a virtual buoy's address names ("wind"), or "" on the point's own page. */
let VIRTUAL_SLUG = "";
const onStation = (d: StationData) => !STATION_ID || d.meta.id === STATION_ID;
/** Whether a shore station has anything to show in a view: a tide gauge with no weather sensors stays out of Wind &
 * waves, and one with no thermometer out of Temperature (USGS Rye reports water level only). */
const hasView = (d: StationData, v: VarKey) =>
  v !== "bottom" && // the Bottom view has no stations: its panel is waterway/fleet-view.ts
  v !== "meters" && // nor the Current meters view: waterway/meters-view.ts
  (d.kind !== "shore" ||
  (v === "wind" ? !!(d.met?.wind || d.met?.air || d.met?.pressure)
    : v === "temp" ? !!d.temp.hourly.SFC || d.meta.series.some((s) => s.hours > 0)
    : true));
/** Move to a station's page (or the overview, null) within the page; null until the page has loaded. */
let goToPlace: ((id: string | null, push: boolean) => Promise<void>) | null = null;
/** The masthead and title as the page has them, for the way back to the overview. */
let MAST: { top: string; bottom: string; title: string; canonical: string } | null = null;

let DATA = "";
const $ = (id: string) => document.getElementById(id)!;
/**
 * Series colors per theme. Dark ("chart room"): brand yellow for this year, past years darkening into the
 * night. Light ("gilded china"): gold for this year, past years in cobalt fading toward the cream. In both,
 * this year is the only line of its hue and weight, and older years recede. Contrast on the light ground
 * was checked on eggshell: gold 3.6:1, cobalt ramp 8.0:1 to 2.5:1, depth, wind and air lines 4.5:1 or more.
 */
interface Palette {
  now: string; // this year, live readings
  contrast: string; // neutral lines (gusts, hourly differences): white on dark, navy on light
  delayed: string; // down and data problems
  caution: string; // a condition near a threshold: minor flood, water well above the prediction
  depth: Record<string, string>;
  line: string; // a plot's one series (wind, pressure, waves, a river's turbidity)
  second: string; // a second kind of series on the same axis (air against water)
  ramp: { L: [number, number]; C: [number, number]; h: [number, number] }; // strong to pale willow blues, for order
  bands: [string, string]; // surface-minus-bottom threshold shading: outer, inner
  oxygen: [string, string, string]; // dissolved oxygen shading: anoxic, hypoxic, below the growth criterion
  advisory: [string, string]; // NWS advisories behind the wind, in brick red: small craft, gale and above
  advisoryStrip: [string, string]; // the same, as a thin strip along a forecast's time axis (stronger, being thin)
  levelStrip: [string, string]; // the hours a wind forecast reaches those levels, fainter than an advisory issued
  miss: string; // a forecast's typical miss, either side of it: faint lavender, apart from the forecast's own blue
  gfs: string; // a second model beside the first: GFS past HRRR's reach and NECOFS beside NWPS's waves; muted green
  yearStops: { t: number; L: number; C: number; h: number }[];
}

const PALETTES: Record<"dark" | "light", Palette> = {
  dark: {
    now: YELLOW,
    contrast: "#ffffff",
    delayed: "#ea6cb4",
    caution: "#f0b135",
    depth: { SFC: YELLOW, MID: "#ffffff", BTM: "#7fb8d8" },
    line: "#7fb8d8", // pale willow blue
    second: "#ffffff",
    ramp: { L: [0.86, 0.52], C: [0.06, 0.09], h: [225, 255] },
    bands: ["rgba(255,255,255,0.04)", "rgba(127,184,216,0.12)"],
    oxygen: ["rgba(240,177,53,0.26)", "rgba(240,177,53,0.14)", "rgba(240,177,53,0.05)"],
    advisory: ["rgba(210,74,55,0.16)", "rgba(210,74,55,0.36)"],
    advisoryStrip: ["rgba(210,74,55,0.5)", "rgba(210,74,55,0.9)"],
    levelStrip: ["rgba(210,74,55,0.3)", "rgba(210,74,55,0.55)"],
    miss: "#b7a2dd",
    gfs: "#86d1ab",
    yearStops: [
      { t: 0, L: 0.78, C: 0.07, h: 225 }, // pale willow blue
      { t: 0.3, L: 0.64, C: 0.09, h: 245 },
      { t: 1, L: 0.46, C: 0.09, h: 258 }, // deep cobalt, 2.2:1 on the page
    ],
  },
  light: {
    now: "#a37b00", // gilded gold, 3.6:1 on eggshell; this year is also the boldest line and named in legend and tooltip
    contrast: "#1c2a48",
    delayed: "#a02c84",
    caution: "#a35a00",
    depth: { SFC: "#133c8b", MID: "#4a7fae", BTM: "#86a8cb" }, // cobalt to pale willow, surface to bottom
    line: "#133c8b", // cobalt
    second: "#86a8cb", // pale willow
    ramp: { L: [0.36, 0.72], C: [0.13, 0.06], h: [262, 245] },
    bands: ["rgba(28,42,72,0.04)", "rgba(58,120,161,0.12)"],
    oxygen: ["rgba(163,90,0,0.22)", "rgba(163,90,0,0.12)", "rgba(163,90,0,0.045)"],
    advisory: ["rgba(158,36,24,0.09)", "rgba(158,36,24,0.24)"],
    advisoryStrip: ["rgba(158,36,24,0.4)", "rgba(158,36,24,0.8)"],
    levelStrip: ["rgba(158,36,24,0.26)", "rgba(158,36,24,0.5)"],
    miss: "#9a84cc",
    gfs: "#2f7d5b",
    yearStops: [
      { t: 0, L: 0.42, C: 0.13, h: 262 }, // deep cobalt
      { t: 0.35, L: 0.52, C: 0.11, h: 256 },
      { t: 1, L: 0.7, C: 0.06, h: 245 }, // pale willow blue, 2.5:1 on eggshell
    ],
  },
};

type Theme = keyof typeof PALETTES;
let P: Palette = PALETTES.dark;

function currentTheme(): Theme {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}


let VK: VarKey = "wind"; // a first visit opens on Wind & waves (the waves map); a link or a remembered view wins
/** What a link asked for: ?view=oxygen&layer=sst&t=-30d#WLIS-col (see linkUrl). */
const LINK = new URLSearchParams(location.search);
// The Bottom view was "fleet" until 2026-12-14: old links still open it.
if (LINK.get("view") === "fleet") LINK.set("view", "bottom");
/** The map's view where a reader moved it or a link names it ("map=41.0512,-72.8034,9.60"); null for the page's own view
 * (the waterway, or a station's page on its station). */
let mapLink: MapView | null = parseMapView(LINK.get("map"));
let VIEW_ASKED = !!LINK.get("view"); // a link or a remembered view; otherwise the waterway's own first view
try {
  const kept = localStorage.getItem("lhzn-blue-water-var");
  const saved = LINK.get("view") ?? (kept === "fleet" ? "bottom" : kept);
  if (saved && saved in WATER_VARS) VK = saved as VarKey;
  VIEW_ASKED ||= !!saved;
} catch {
  /* private mode: Wind & waves */
}
let EMBED: Kind | null = null;
let EMBED_STATION = "";
/** A plot page (/<waterway>/<station>/<plot>/): the one figure, with the time bar and a reading line (waterway/embed.ts). */
let PLOT_PAGE = false;
let PLOT: PlotPage | null = null;
/** The depth an address names ("depth=btm"): a water plot page's, or on a station page the linked plot's (LINKED_PLOT, the
 * address's "#WLIS-yoy"); then a plot page's tabs. Empty: the station's first. */
let PLOT_DEPTH = "";
const LINKED_PLOT = decodeURIComponent(location.hash.slice(1));
/** A water or river plot page: its time bar is on the days scale (90 days back), which its plot's window covers. */
const waterPlotPage = () => PLOT_PAGE && !!EMBED && ((FIGS[EMBED].varies && isWater(VK)) || VK === "rivers");
/** A river gauge, which has plot pages but no station page. */
const isGauge = (id: string | null) => !!id && !!CFG.rivers.gauges?.includes(id);
const V = () => WATER_VARS[VK];








/** The next predicted high or low after now. */
/** Feet to one decimal, with a true minus sign and no "-0.0". */

/* ---------- State and derived values ---------- */



/** OKLCH to sRGB hex (for the year ramp). */
function oklch(L: number, C: number, h: number): string {
  const a = C * Math.cos((h * Math.PI) / 180);
  const b = C * Math.sin((h * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const lin = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
  const g = (x: number) => {
    x = Math.min(1, Math.max(0, x));
    return x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055;
  };
  return "#" + lin.map((x) => Math.round(g(x) * 255).toString(16).padStart(2, "0")).join("");
}

/**
 * Year colors: the current year is the only line in the theme's "now" color, and the boldest. Earlier
 * years step away from it by age (see PALETTES): in the dark theme, pale willow blue to deep cobalt (the
 * darkest 2.2:1 on the page against the yellow's 11.7:1); in the light theme, deep cobalt to pale willow blue. Adjacent years are told apart by the tooltip and by legend highlighting.
 */
/** n willow blues from strong to pale, for series that have an order (basin size, west to east). */
function willowRamp(n: number): string[] {
  const { L, C, h } = P.ramp;
  return Array.from({ length: n }, (_, i) => {
    const u = n <= 1 ? 0 : i / (n - 1);
    return oklch(L[0] + (L[1] - L[0]) * u, C[0] + (C[1] - C[0]) * u, h[0] + (h[1] - h[0]) * u);
  });
}

/** A current meter's plot colours: measured gold, and its bins from strong (nearest the meter) to pale. */
function meterColours(): MeterColours {
  const { L, C, h } = P.ramp;
  return { measured: P.now, ramp: (u) => oklch(L[0] + (L[1] - L[0]) * u, C[0] + (C[1] - C[0]) * u, h[0] + (h[1] - h[0]) * u) };
}

/** A meter's plan at the page's time: every bin's current seen from above (meter.ts draws it). */
function drawMeterFan(d: StationData): void {
  const hero = d.meta.id === STATION_ID ? document.getElementById("meter-hero-plot") : null;
  const el = hero ?? document.getElementById(`${d.meta.id}-mfan`);
  if (!el) return;
  // The drawing is 300 units tall and as wide as its box allows, so a unit is the box's height over 300 on screen.
  const [w, h] = [el.clientWidth, el.clientHeight];
  const { svg, legend, note } = meterFanSvg(d, AT, meterColours(), w && h ? w / h : undefined, h ? h / 300 : 1);
  el.innerHTML = svg;
  const lg = document.getElementById(hero ? "meter-hero-legend" : `${d.meta.id}-mfan-legend`);
  if (lg) lg.innerHTML = legend;
  PLOT_NOTES.set(`${d.meta.id}-mfan`, note);
}

function yearStyle(offset: number, maxOffset: number): Pick<Line, "color" | "width" | "opacity"> {
  if (offset === 0) return { color: P.now, width: 2.6, opacity: 1 };
  const t = maxOffset <= 1 ? 0 : (offset - 1) / (maxOffset - 1);
  const S = P.yearStops;
  const [a, b] = t <= S[1].t ? [S[0], S[1]] : [S[1], S[2]];
  const u = (t - a.t) / (b.t - a.t);
  return {
    color: oklch(a.L + (b.L - a.L) * u, a.C + (b.C - a.C) * u, a.h + (b.h - a.h) * u),
    width: offset === 1 ? 1.3 : 1.05,
    opacity: 0.88,
  };
}

/** Stratification is a temperature measure, whichever variable is shown. */

/* ---------- Figures: one builder per view, used inline and in the zoom view ---------- */

type Kind = "yoy" | "chg" | "col" | "sb" | "next48" | "vwaves" | "vcur" | "vsst" | "hilo" | "dep" | "lvl" | "mflow" | "mfan" | "mbins" | "pflow" | "wind" | "air" | "tide" | "waves" | "pressure" | "flow" | "share" | "rturb" | "ryoy" | "rpct" | "bturb";

/**
 * Charts sit in two columns, and a chart shares its time axis with the ones above and below it: the left
 * column follows the year comparison (96 days back, 14 ahead), the right column the 7-day change (60 days
 * back). Every station uses the same axes, so outages show as aligned empty stretches.
 */
const LEFT = (d: StationData): [number, number] => [d.now - 96 * DAY, d.now + 14 * DAY];
const RIGHT = (d: StationData): [number, number] => [d.now - 60 * DAY, d.now];





/** The strongest hourly gust of each Eastern-time day, with the hour it happened (epoch seconds, knots). */
function dailyPeaks(gust: Hourly | null): [number, number][] {
  if (!gust) return [];
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
  const best = new Map<string, [number, number]>();
  gust.v.forEach((g, i) => {
    if (Number.isNaN(g)) return;
    const t = gust.t0 + i * HOUR;
    const key = day.format(new Date(t * 1000));
    const cur = best.get(key);
    if (!cur || g > cur[1]) best.set(key, [t, g]);
  });
  return [...best.values()];
}

/** Why a recent chart is empty, with where to look instead. */
function emptyNote(d: StationData): string {
  if (d.kind === "shore" && isWater(VK) && VK !== "temp") return `${d.meta.name} measures water temperature only; ${V().label.toLowerCase()} comes from the buoys.`;
  const p = panelsOf(d.meta.id);
  const t = A.lastSeen(d);
  const last = Number.isFinite(t) ? `Last reading: ${fmtDate.format(new Date(t * 1000))}. ` : "";
  const panel = p.water_quality ? ` or the <a href="${p.water_quality}">${CFG.operator} water quality panel</a>` : "";
  return `No published data in this window. ${last}See Full record${panel}.`;
}



/** Our holdings for one series: hours with data, share of the span, and where the history comes from. */
function coverageNote(d: StationData, depth: string): string {
  const h = d.hourly[depth];
  const s = d.meta.series.find((x) => x.depth === depth);
  if (!h || !s) return "";
  let have = 0;
  h.v.forEach((x) => {
    if (!Number.isNaN(x)) have++;
  });
  const start = fmtDate.format(new Date(h.t0 * 1000));
  const end = fmtDate.format(new Date(h.lastValid() * 1000));
  const kept = s.sources.filter((x) => x.kind === "archive");
  const archived = kept.length
    ? `; includes history no longer on the server, kept from our own saved downloads (${kept.map((x) => `${x.dataset} to ${x.last_obs?.slice(0, 10)}`).join(", ")})`
    : "";
  return `${s.label}: ${start} to ${end}, ${have.toLocaleString()} hourly values, ${Math.round((100 * have) / h.v.length)}% of the span; gaps are periods with no data${archived}.`;
}

/** Axis unit and tooltip precision for the selected variable; for oxygen, the reference levels as shading
 * (with the axis reaching down to the hypoxia level, so it is always in view). */
function varOpts(levels = true): Partial<ChartOptions> & { unit: string } {
  const base = { unit: V().unit, hoverDigits: V().digits };
  if (VK !== "oxygen" || !levels) return base;
  return {
    ...base,
    floor: DO_LEVELS.hypoxic - 0.5,
    bands: [
      { y0: -1, y1: DO_LEVELS.anoxic, fill: P.oxygen[0] },
      { y0: DO_LEVELS.anoxic, y1: DO_LEVELS.hypoxic, fill: P.oxygen[1] },
      { y0: DO_LEVELS.hypoxic, y1: DO_LEVELS.growth, fill: P.oxygen[2] },
    ],
  };
}

let OXYGEN_NOTE = "";

/** The whole record as one timeline, each year's stretch in that year's color. */
/** Anything with a start and a value at a time: an hourly series, or a river's daily flow. */
type Series = { t0: number; at(t: number): number };

function timelineBuilt(d: StationData, series: Series | null, depth: string, xs: number[], extra: Partial<ChartOptions>): Built {
  if (!series) return { opts: { xs, lines: [], ...varOpts(), unit: V().unit, ...extra }, legend: [] };
  const current = new Date(d.now * 1000).getUTCFullYear();
  const first = new Date(series.t0 * 1000).getUTCFullYear();
  const maxOffset = Math.max(1, current - first);
  const years = [...Array(current - first + 1).keys()].map((i) => first + i);
  const lines = years
    .map((y) => ({
      ys: xs.map((t) => (new Date(t * 1000).getUTCFullYear() === y ? series.at(t) : NaN)),
      label: String(y),
      ...yearStyle(current - y, maxOffset),
    }))
    .filter((l) => l.ys.some((v) => Number.isFinite(v)));
  return {
    opts: { xs, lines, ...varOpts(), unit: V().unit, empty: emptyNote(d), ...extra },
    legend: yearsLegend(lines.map((l) => [l.label, l.color, l.opacity ?? 1])),
    note: [coverageNote(d, depth), VK === "oxygen" && extra.bands === undefined ? OXYGEN_NOTE : ""].filter(Boolean).join(" "),
  };
}

/** A legend of years, this year's first: this year, then one entry for the rest ("earlier years", fainter as they go
 * back); each year is in the plot's hover. */
function yearsLegend(entries: [string, string, number][]): [string, string, number, string?][] {
  const desc = [...entries].sort((a, b) => Number(b[0]) - Number(a[0]));
  return desc.length > 2 ? [desc[0], ["", desc[1][1], desc[1][2], "earlier years"]] : desc;
}

function yearBuilt(d: StationData, series: Series | null, xs: number[], extra: Partial<ChartOptions>): Built {
  const all = series ? yearLines(series, xs, d.now) : [];
  const { shown, hidden } = visibleYears(all);
  // Scale the ramp to the whole record, so a year keeps its color when another is hidden or the view pans.
  const maxOffset = Math.max(1, ...all.map((l) => l.offset));
  const lines = [...shown].reverse().map((l) => ({ ys: l.values, label: String(l.year), ...yearStyle(l.offset, maxOffset) }));
  const notes = [
    hidden.length ? `not drawn (under ${COVERAGE_MIN * 100}% coverage in this window): ${hidden.map((l) => l.year).join(", ")}` : "",
    VK === "oxygen" && extra.bands === undefined ? OXYGEN_NOTE : "",
  ].filter(Boolean);
  return {
    opts: { xs, lines, ...varOpts(), unit: V().unit, empty: emptyNote(d), ...extra },
    legend: yearsLegend(shown.map((l) => [String(l.year), yearStyle(l.offset, maxOffset).color, yearStyle(l.offset, maxOffset).opacity ?? 1])),
    note: notes.length ? notes.join("; ") : undefined,
  };
}

/** A river's years as runoff added up from the window's first date, in inches of water over the gauged basin: rising
 * lines that seldom cross, so a dry year runs below the others and a flood is a step rather than a spike. A year whose
 * record starts more than 3 days after the first date, or has a longer gap, is left out (its total would not compare);
 * shorter gaps hold the last day's flow. The earlier years' median runs dashed; this year, the median and the wettest
 * and driest earlier years are named at their ends. */
const IN_PER_CFS_DAY_SQMI = (86400 * 0.0283168 * 39.3701) / 2.58999e6; // 1 cfs for a day over 1 sq mi, in inches
function runoffBuilt(d: StationData, xs: number[]): Built {
  const b = yearBuilt(d, dailyFlow(d), xs, { marker: { x: d.now, label: "now" }, empty: "No flow in this window." });
  const step = xs.length > 1 ? xs[1] - xs[0] : HOUR;
  const perStep = (IN_PER_CFS_DAY_SQMI / d.gauge!.drainage_sqmi) * (step / DAY);
  const slack = Math.round((3 * DAY) / step);
  const cumulative = (ys: number[]): number[] | null => {
    const first = ys.findIndex(Number.isFinite);
    let last = ys.length - 1;
    while (last >= 0 && !Number.isFinite(ys[last])) last--;
    if (first < 0 || first > slack) return null;
    let sum = 0, held = NaN, gap = 0;
    const out = ys.map(() => NaN);
    for (let i = first; i <= last; i++) {
      if (Number.isFinite(ys[i])) [held, gap] = [ys[i], 0];
      else if (++gap > slack) return null;
      sum += held * perStep;
      out[i] = sum;
    }
    return out;
  };
  const kept: Line[] = [];
  const dropped: string[] = [];
  for (const l of b.opts.lines) {
    const ys = cumulative(l.ys);
    if (ys) kept.push({ ...l, ys });
    else dropped.push(l.label);
  }
  const year = Math.max(...kept.map((l) => Number(l.label)));
  const earlier = kept.filter((l) => Number(l.label) !== year);
  const median = xs.map((_, i) => {
    const vs = earlier.map((l) => l.ys[i]).filter(Number.isFinite).sort((a, c) => a - c);
    return vs.length >= 3 ? (vs.length % 2 ? vs[(vs.length - 1) / 2] : (vs[vs.length / 2 - 1] + vs[vs.length / 2]) / 2) : NaN;
  });
  const total = (l: Line) => [...l.ys].reverse().find(Number.isFinite) ?? NaN;
  const byTotal = [...earlier].sort((a, c) => total(a) - total(c));
  const named = new Set([byTotal[0], byTotal[byTotal.length - 1]].filter(Boolean));
  // The earlier years faint, as the next 48 hours plot draws its earlier runs, and fainter with age; this year stands
  // out in its own color.
  const oldest = Math.min(...earlier.map((l) => Number(l.label)));
  const faint = (l: Line): Line => {
    const age = (year - Number(l.label) - 1) / Math.max(1, year - oldest - 1);
    return { ...l, color: P.line, width: 0.8, opacity: 0.3 - 0.22 * age };
  };
  const lines: Line[] = [
    ...kept.map((l) => ({ ...(Number(l.label) === year ? l : faint(l)), end: Number(l.label) === year || named.has(l) ? l.label : undefined })),
    ...(earlier.length >= 3 ? [{ ys: median, color: P.contrast, width: 1.1, opacity: 0.8, dash: "4 3", label: "Median of earlier years", end: "median" }] : []),
  ];
  // This year last, drawn on top.
  lines.sort((a, c) => (Number(a.label) === year ? 1 : 0) - (Number(c.label) === year ? 1 : 0));
  return {
    opts: { ...b.opts, lines, unit: " in", hoverDigits: 2, zero: true, floor: 0, bands: [] },
    legend: [
      ...b.legend.filter(([l]) => l === String(year)),
      ["", P.line, 0.3, "earlier years"],
      ["Median of earlier years", P.contrast, 0.8, "median"],
    ],
    note: [
      `runoff added up from ${fmtDate.format(new Date(xs[0] * 1000))}: the daily mean flow, spread over the ${d.gauge!.drainage_sqmi.toLocaleString("en-US")} square miles the gauge drains, as inches of water`,
      dropped.length ? `left out (a record starting after the first date, or a gap of more than 3 days): ${dropped.join(", ")}` : "",
      b.note ?? "",
    ].filter(Boolean).join("; "),
  };
}

const FIGS: Record<Kind, Fig> = {
  yoy: {
    title: "This year against earlier years",
    varies: true,
    in: (k) => isWater(k),
    sub: "same dates each year",
    depthTabs: true,
    seasonal: true,
    available: () => true,
    window: LEFT,
    maxSpan: 366 * DAY,
    build: (d, depth, x0, x1, full) =>
      full
        ? timelineBuilt(d, d.m36[depth], depth, grid(x0, x1), { marker: { x: d.now, label: "now" } })
        : yearBuilt(d, d.m36[depth], grid(x0, x1), { marker: { x: d.now, label: "now" } }),
  },
  chg: {
    title: "7-day change",
    varies: true,
    in: (k) => isWater(k),
    sub: "",
    depthTabs: true,
    seasonal: true,
    available: () => true,
    window: RIGHT,
    maxSpan: 366 * DAY,
    build: (d, depth, x0, x1, full) =>
      full
        ? timelineBuilt(d, d.chg[depth], depth, grid(x0, x1), { zero: true, bands: [], floor: undefined })
        : yearBuilt(d, d.chg[depth], grid(x0, x1), { zero: true, bands: [], floor: undefined }),
  },
  col: {
    title: "Water column",
    varies: true,
    in: (k) => isWater(k),
    sub: "",
    depthTabs: false,
    seasonal: false,
    available: (d) => d.depths.length >= 2,
    window: LEFT,
    maxSpan: 2 * 366 * DAY,
    build: (d, _depth, x0, x1) => {
      const xs = grid(x0, x1);
      const lines: Line[] = [];
      const legend: [string, string, number][] = [];
      for (const s of [...d.meta.series].reverse()) {
        const h = d.hourly[s.depth];
        const m = d.m36[s.depth];
        if (!h || !m) continue;
        const color = P.depth[s.depth];
        lines.push({ ys: xs.map((t) => h.at(t)), color, width: 0.8, opacity: 0.22, label: `${s.label} hourly`, tip: false });
        lines.push({ ys: xs.map((t) => m.at(t)), color, width: 1.8, opacity: 1, label: `${s.label} 36h` });
        legend.unshift([s.label, color, 1]);
      }
      return { opts: { xs, lines, ...varOpts(), empty: emptyNote(d) }, legend, note: VK === "oxygen" ? OXYGEN_NOTE : undefined };
    },
  },
  sb: {
    title: "Surface minus bottom",
    varies: true,
    in: (k) => isWater(k),
    sub: "",
    depthTabs: false,
    seasonal: false,
    available: (d) => !!d.delta,
    window: RIGHT,
    maxSpan: 2 * 366 * DAY,
    build: (d, _depth, x0, x1) => {
      const xs = grid(x0, x1);
      const { delta, delta36 } = d;
      const lines: Line[] =
        delta && delta36
          ? [
              { ys: xs.map((t) => delta.at(t)), color: P.contrast, width: 0.9, opacity: 0.5, label: "hourly" },
              { ys: xs.map((t) => delta36.at(t)), color: P.now, width: 1.8, label: "36h mean" },
            ]
          : [];
      const legend: [string, string, number][] = [["hourly", P.contrast, 0.5], ["36h mean", P.now, 1]];
      if (VK !== "temp") {
        // Salinity and oxygen differences have no working thresholds here; the stratification bands are thermal.
        return { opts: { xs, lines, ...varOpts(false), zero: true, hoverDigits: 2, empty: emptyNote(d) }, legend };
      }
      const [mx, st] = [dF(STRAT.mixed), dF(STRAT.stratified)];
      return {
        opts: {
          xs, lines, unit: "°F", zero: true, hoverDigits: 2, empty: emptyNote(d),
          bands: [
            { y0: -st, y1: st, fill: P.bands[0] },
            { y0: -mx, y1: mx, fill: P.bands[1] },
          ],
        },
        legend,
        note: `shading marks the working thresholds: inner band mixed (under ${STRAT.mixed} °C${metricTemp() ? "" : `, ${dF(STRAT.mixed).toFixed(2)} °F`}), outer band weakly stratified (to ${STRAT.stratified} °C)`,
      };
    },
  },
  next48: NEXT48,
  vwaves: VWAVES,
  vcur: CURRENT_PAIR, // measured (HF radar) beside forecast (NECOFS), at buoys and virtual buoys; NECOFS alone without radar
  vsst: VSST,
  // The wind record: no longer a plot of the Wind view (the next 48 hours, named Wind, took its place and its page's
  // address); kept for the wind strip under surface minus bottom in the water views, and the strip's zoom.
  wind: {
    title: "Wind",
    varies: false,
    in: () => false,
    sub: "and each day's peak gust",
    depthTabs: false,
    seasonal: false,
    available: (d) => !!d.met?.wind && Number.isFinite(d.met.wind.lastValid()),
    window: LEFT,
    maxSpan: 100 * DAY,
    start: (d) => d.met?.wind?.t0 ?? d.now,
    build: (d, _depth, x0, x1) => {
      const xs = grid(x0, x1);
      const m = d.met;
      // Detail where a mariner needs it: hourly for the last two days, then smoother with age (a 6h half-life by two
      // weeks back, a day by a month back), at any zoom.
      const smooth = m?.wind ? smoothByAge(m.wind, d.now) : null;
      const smoothLabel = "Wind, smoothed by age (hourly for 2 days)";
      const peaks = dailyPeaks(m?.gust ?? null);
      const u = WIND_UNITS[WU];
      const fmtU = (v: number) => `${v.toFixed(u.digits)} ${u.label}`;
      // Each day's strongest gust, placed on the grid point nearest its hour.
      const step = xs.length > 1 ? xs[1] - xs[0] : HOUR;
      const peakYs = xs.map(() => NaN);
      for (const [t, g] of peaks) {
        const i = Math.round((t - xs[0]) / step);
        if (i >= 0 && i < xs.length) peakYs[i] = windVal(g);
      }
      const hh = hrrrHist(d.meta.id, xs[0], xs[xs.length - 1], (t) => m?.wind?.at(t) ?? NaN);
      const lines: Line[] = m
        ? [
            ...(hh?.wind ? [{ ys: xs.map((t) => (Number.isFinite(m.wind?.at(t) ?? NaN) ? NaN : windVal(hh.wind!.at(t)))), color: P.line, width: 1, opacity: 0.7, dash: "4 3", label: HRRR_HIST_LABEL, fmt: fmtU }] : []),
            { ys: peakYs, color: P.contrast, opacity: 0.55, label: "Daily peak gust", dots: true, fmt: fmtU },
            { ys: xs.map((t) => windVal(m.wind?.at(t) ?? NaN)), color: P.line, width: 0.7, opacity: 0.22, label: "Wind, hourly", fmt: fmtU },
            { ys: xs.map((t) => windVal(m.gust?.at(t) ?? NaN)), color: P.contrast, label: "Gust, hourly", hidden: true, fmt: fmtU },
            { ys: xs.map((t) => windVal(smooth?.at(t) ?? NaN)), color: P.line, width: 1.8, label: smoothLabel, fmt: fmtU },
            { ys: xs.map((t) => m.dir?.at(t) ?? NaN), color: P.line, label: "From", hidden: true, fmt: (v) => `${compass(v)} (${Math.round(v)}°)` },
          ]
        : [];
      if (!ADV) void loadAdvisories();
      const zone = zoneOf(d.meta.id);
      const fmtWhen = (t: number) => fmtDate.format(new Date(t * 1000));
      const spans = advisoriesFor(d.meta.id)
        .filter((a) => a.kind in ADV_WIND && a.t1 > x0 && a.t0 < x1)
        .map((a) => ({ x0: a.t0, x1: a.t1, fill: P.advisory[ADV_WIND[a.kind]], title: `${ADV!.kinds[a.kind]}, ${a.zone}: ${fmtWhen(a.t0)} to ${fmtWhen(a.t1)}` }));
      return {
        opts: {
          xs, lines, spans, unit: ` ${u.label}`, zero: true, empty: "No weather data in this window.",
          glyphs: m?.dir ? windGlyphs(xs[0], xs[xs.length - 1], (t) => ({ from: m.dir!.at(t), kt: m.wind?.at(t) ?? NaN, color: P.line })) : undefined,
        },
        legend: [[smoothLabel, P.line, 1, "Wind"], ["Wind, hourly", P.line, 0.35, "Hourly"], ["Daily peak gust", P.contrast, 0.55, "Peak gust"], ...(hh?.wind ? [[HRRR_HIST_LABEL, P.line, 0.7, "HRRR in gaps"] as [string, string, number, string]] : [])],
        note: zone ? `red: NWS small craft advisory (light), gale or stronger (dark), zone ${zone}` : undefined,
      };
    },
  },
  air: {
    title: "Air and water temperature",
    label: (d) => (d.kind === "airport" ? "Air temperature" : "Air and water temperature"),
    varies: false,
    in: (k) => k === "temp" || k === "wind",
    sub: "",
    depthTabs: false,
    seasonal: false,
    available: (d) => !!d.met?.air,
    // Under temperature it sits below the water column (left axis); under wind and waves, beside the wind (right).
    window: (d) => (VK === "wind" ? RIGHT(d) : LEFT(d)),
    maxSpan: 100 * DAY,
    start: (d) => d.met?.air?.t0 ?? d.now,
    build: (d, _depth, x0, x1) => {
      const xs = grid(x0, x1);
      const top = d.depths[0];
      const water = d.temp.hourly[top];
      const label = `Water, ${DEPTH_LABEL[top].toLowerCase()}`;
      const noWater = d.kind === "airport"; // an airport has no water sensor
      const lines: Line[] = [
        ...(noWater ? [] : [{ ys: xs.map((t) => water?.at(t) ?? NaN), color: P.depth[top], width: 1.6, label }]),
        { ys: xs.map((t) => d.met?.air?.at(t) ?? NaN), color: P.second, width: 1.3, label: "Air" },
      ];
      const hh = hrrrHist(d.meta.id, xs[0], xs[xs.length - 1], (t) => d.met?.air?.at(t) ?? NaN);
      if (hh?.air) lines.push({ ys: xs.map((t) => (Number.isFinite(d.met?.air?.at(t) ?? NaN) ? NaN : hh.air!.at(t))), color: P.second, width: 1, opacity: 0.7, dash: "4 3", label: "Air, HRRR (last forecast before each hour)" });
      return {
        opts: { xs, lines, unit: "°F", empty: emptyNote(d) },
        legend: [...(noWater ? [] : [[label, P.depth[top], 1] as [string, string, number]]), ["Air", P.second, 1], ...(hh?.air ? [["Air, HRRR before each hour", P.second, 0.7, "HRRR in gaps"] as [string, string, number, string]] : [])],
      };
    },
  },
  tide: {
    title: "Departure from prediction",
    sub: "observed minus predicted",
    varies: false,
    in: (k) => k !== "rivers" && k !== "tides",
    depthTabs: false,
    seasonal: false,
    available: (d) => !!d.level && d.tides.length > 0,
    window: (d) => [d.now - 10 * DAY, d.now + 3 * DAY],
    maxSpan: 100 * DAY,
    start: (d) => d.level?.t0 ?? d.now,
    build: (d, _depth, x0, x1) => departureBuilt(d, x0, x1),
  },
  hilo: {
    title: "Highs and lows",
    sub: "each tide",
    varies: false,
    wide: true,
    in: (k) => k === "tides",
    depthTabs: false,
    seasonal: false,
    available: (d) => d.kind === "shore" && d.tides.length > 0,
    window: (d) => [d.now - 35 * DAY, d.now + 7 * DAY],
    maxSpan: 60 * DAY,
    start: (d) => d.level?.t0 ?? d.now,
    build: (d, _depth, x0, x1) => hiloBuilt(d, x0, x1),
  },
  dep: {
    title: "Departure from prediction",
    sub: "observed minus predicted",
    varies: false,
    wide: true,
    in: (k) => k === "tides",
    depthTabs: false,
    seasonal: false,
    available: (d) => d.kind === "shore" && !!d.level && d.tides.length > 0,
    window: (d) => [d.now - 35 * DAY, d.now + 7 * DAY],
    maxSpan: 60 * DAY,
    start: (d) => d.level?.t0 ?? d.now,
    build: (d, _depth, x0, x1) => departureBuilt(d, x0, x1),
  },
  lvl: {
    title: "Water level",
    sub: "observed, hourly",
    varies: false,
    wide: true,
    in: (k) => k === "tides",
    depthTabs: false,
    seasonal: false,
    available: (d) => d.kind === "shore" && !!d.level && !d.tides.length,
    window: (d) => [d.now - 14 * DAY, d.now + DAY],
    maxSpan: 60 * DAY,
    start: (d) => d.level?.t0 ?? d.now,
    build: (d, _depth, x0, x1) => levelBuilt(d, x0, x1),
  },
  mflow: {
    title: "Current against prediction and model",
    sub: "along the flood direction",
    varies: false,
    wide: true,
    in: (k) => k === "tides",
    depthTabs: false,
    seasonal: false,
    available: (d) => d.kind === "meter",
    window: METER_WINDOW,
    maxSpan: 30 * DAY,
    start: meterStart,
    build: (d, _depth, x0, x1) => meterFlowBuilt(d, x0, x1, meterColours()),
  },
  mfan: {
    title: "Seen from above",
    sub: "north up, every bin at the page's time",
    varies: false,
    wide: true,
    in: (k) => k === "tides",
    depthTabs: false,
    seasonal: false,
    available: (d) => d.kind === "meter" && d.meta.id !== STATION_ID, // on the meter's own page the plan is the hero
    window: BINS_WINDOW,
    maxSpan: 30 * DAY,
    start: meterStart,
    // Drawn as a plan (drawMeterFan), not a chart: the build is only the bins' timeline, for the prompt and links.
    build: (d, _depth, x0, x1) => meterBinsBuilt(d, x0, x1, meterColours()),
  },
  mbins: {
    title: "Across the channel",
    sub: "every bin of the meter",
    varies: false,
    wide: true,
    in: (k) => k === "tides",
    depthTabs: false,
    seasonal: false,
    available: (d) => d.kind === "meter" && (d.meter?.binsM.length ?? 0) > 1,
    window: BINS_WINDOW,
    maxSpan: 30 * DAY,
    start: meterStart,
    build: (d, _depth, x0, x1) => meterBinsBuilt(d, x0, x1, meterColours()),
  },
  pflow: {
    title: "Predicted tidal current",
    sub: "along the flood direction, flood positive",
    varies: false,
    wide: true,
    in: (k) => k === "tides",
    depthTabs: false,
    seasonal: false,
    available: (d) => d.kind === "prediction",
    window: (d) => [d.now - DAY, d.now + 2 * DAY],
    maxSpan: 30 * DAY,
    start: (d) => d.prediction?.kt?.t0 ?? d.now,
    build: (d, _depth, x0, x1) => predictionBuilt(d, x0, x1),
  },
  waves: {
    title: "Waves",
    sub: "height and each hour's highest wave",
    varies: false,
    in: (k) => k === "wind",
    depthTabs: false,
    seasonal: false,
    available: (d) => d.kind === "buoy" && !!wavesOf(d.meta.id)?.sensor,
    // As the Wind plot: 36 hours back to 48 ahead, or 7 days ahead with the shared "7 days" switch (NWPS reaches 6
    // days, NECOFS about 4.5), so the two plots line up in time. Full record shows the measured past.
    // Around the time bar's time where it is past (the models as they stood then), else around now.
    window: () => {
      const now = Math.floor(asOfNow() / HOUR) * HOUR;
      return [now - 36 * HOUR, now + (longRange() ? 7 * DAY : 48 * HOUR)];
    },
    reach: () => Math.floor(asOfNow() / HOUR) * HOUR + 7 * DAY, // the zoom reaches the 7 days' end
    maxSpan: 2 * 366 * DAY,
    start: (d) => d.waves?.hs?.t0 ?? d.now,
    build: (d, _depth, x0, x1) => {
      const xs = grid(x0, x1);
      const w = d.waves;
      const u = waveUnit();
      const val = (m: number) => m * u.factor;
      const fmt = (v: number) => `${v.toFixed(u.digits)} ${u.label}`;
      if (!NWPS) void loadNwps();
      if (!NECOFS_WAVES) void loadNecofsWaves();
      const model = nwpsSeries(d.meta.id, xs).map(val);
      const hasModel = model.some(Number.isFinite);
      // NECOFS beside NWPS: its newest run, in the second model's green (as GFS beside HRRR on the wind plot); its
      // period is a mean period, so it is given in the hover only, never drawn against the buoy's dominant period.
      const necofs = necofsWavesSeries(d.meta.id, xs).map(val);
      const hasNecofs = necofs.some(Number.isFinite);
      // Beside a model line, measurements take the measured gold (as in the next-48-hours plot); alone, the series colour.
      const measured = hasModel || hasNecofs ? P.now : P.line;
      const lines: Line[] = [
        ...(w
          ? [
              { ys: xs.map((t) => val(w.hmax?.at(t) ?? NaN)), color: P.contrast, width: 0.7, opacity: 0.35, label: "Highest wave", fmt },
              { ys: xs.map((t) => val(w.hs?.at(t) ?? NaN)), color: measured, width: 1.6, label: "Significant height", fmt },
              { ys: xs.map((t) => w.tp?.at(t) ?? NaN), color: P.contrast, label: "Dominant period", hidden: true, fmt: (v: number) => `${v.toFixed(1)} s` },
            ]
          : []),
        ...(hasModel ? [{ ys: model, color: P.line, width: 1.2, dash: "5 3", label: "NWS wave model (NWPS)", fmt }] : []),
        ...(hasNecofs
          ? [
              { ys: necofs, color: P.gfs, width: 1.2, dash: "2 3", label: "NECOFS wave model", fmt },
              { ys: necofsWavesSeries(d.meta.id, xs, "tp"), color: P.gfs, label: "NECOFS mean period", hidden: true, fmt: (v: number) => `${v.toFixed(1)} s` },
            ]
          : []),
      ];
      // Earlier NWPS runs, faint and fainter with age (as the HRRR runs in the next-48-hours plot).
      const nruns = hasModel ? nwpsRuns(d.meta.id, x0, x1) : [];
      const older = nruns.slice(0, -1).reverse();
      lines.unshift(...older.map((r, i) => ({
        ys: xs.map((t) => val(nwpsRunAt(r, d.meta.id, t))),
        color: P.line,
        width: 0.8,
        opacity: 0.32 - (0.24 * i) / Math.max(1, older.length - 1),
        label: nwpsLabel(r),
        tip: false,
      })));
      // With Revisions on (its run slider reaches NECOFS too), NECOFS's earlier runs in the same fine pen, as GFS's on
      // the wind plot.
      const necOlder = revisionsOn() && hasNecofs ? necofsWavesRuns(d.meta.id, x0, x1).slice(0, -1) : [];
      lines.unshift(...necOlder.map((r) => ({
        ys: xs.map((t) => val(nwpsRunAt(r, d.meta.id, t))),
        color: P.gfs,
        width: 0.8,
        opacity: 0.3,
        label: necofsWavesLabel(r),
        tip: false,
      })));
      const noRun = isAsOf() && NWPS && !archiveLoading() && !runHeld(NWPS.runs.filter((r) => r.points[d.meta.id]), asOfNow()) ? noRunNote("NWPS", asOfNow()) : "";
      // The run whose line is nearest the pointer at the hovered hour (the slider follows it).
      const pick = (i: number, yv: number) => {
        const vals = nruns.map((r) => ({ r, y: val(nwpsRunAt(r, d.meta.id, xs[i])) })).filter((x) => Number.isFinite(x.y));
        return vals.length ? nwpsLabel(vals.reduce((a, b) => (Math.abs(b.y - yv) < Math.abs(a.y - yv) ? b : a)).r) : null;
      };
      return {
        opts: { xs, lines, unit: ` ${u.label}`, zero: true, hoverDigits: u.digits, pick: hasModel ? pick : undefined, marker: hasModel || hasNecofs || isAsOf() ? { x: asOfNow(), label: isAsOf() ? "as of" : "now" } : undefined, empty: `No wave readings in this window. ${wavesText(d.meta.id)} Full record shows what we hold.` },
        // At a past time: say where no NWPS run issued in the day before it is held.
        ...(noRun ? { note: noRun } : {}),
        legend: [
          ...(noRun ? ([["", "transparent", 0, noRun]] as [string, string, number, string][]) : []),
          ["Significant height", measured, 1, "Height"],
          ["Highest wave", P.contrast, 0.35],
          ...(hasModel ? [["NWS wave model (NWPS)", P.line, 0.7, "NWPS model"] as [string, string, number, string]] : []),
          ...(hasNecofs ? [["NECOFS wave model", P.gfs, 0.7, "NECOFS model"] as [string, string, number, string]] : []),
        ],
      };
    },
  },
  pressure: {
    title: "Pressure tendency",
    sub: "change over 3 h",
    varies: false,
    in: (k) => k === "wind",
    depthTabs: false,
    seasonal: false,
    available: (d) => !!d.met?.pressure && Number.isFinite(d.met.pressure.lastValid()),
    // Around the time bar's time where it is past (the forecast as it stood then), else around the latest reading.
    window: (d) => {
      const t = isAsOf() ? Math.floor(asOfNow() / HOUR) * HOUR : d.now;
      return [t - 10 * DAY, t + 2 * DAY];
    },
    maxSpan: 100 * DAY,
    start: (d) => d.met?.pressure?.t0 ?? d.now,
    build: (d, _depth, x0, x1) => {
      if (!FCST) void loadForecast();
      const xs = grid(x0, x1).map((t) => Math.round(t / HOUR) * HOUR);
      const p = d.met?.pressure;
      const now = asOfNow(); // the time bar's time where it is past: the forecast as it stood then
      const mb = (v: number) => `${signed(v)} mb`;
      // Measured to the real now: at a past time the readings run on beside the forecast as it stood then.
      const obs = xs.map((t) => (p && t <= Date.now() / 1000 ? p.at(t) - p.at(t - 3 * HOUR) : NaN));
      const fc = xs.map((t) => {
        if (t <= now) return NaN;
        const a = forecastAt(d.meta.id, t), b = forecastAt(d.meta.id, t - 3 * HOUR);
        return a && b && Number.isFinite(a.pres) && Number.isFinite(b.pres) ? a.pres - b.pres : NaN;
      });
      const hh = hrrrHist(d.meta.id, xs[0], xs[xs.length - 1], (t) => p?.at(t) ?? NaN)?.pressure;
      const past = xs.map((t, i) => (hh && t <= now && !Number.isFinite(obs[i]) ? hh.at(t) - hh.at(t - 3 * HOUR) : NaN));
      const lines: Line[] = [
        ...(hh ? [{ ys: past, color: P.line, width: 1, opacity: 0.7, dash: "4 3", label: HRRR_HIST_LABEL, fmt: mb }] : []),
        { ys: obs, color: P.line, width: 1.5, label: "Change over 3 h", fmt: mb },
        { ys: fc, color: P.line, width: 1.5, dash: "6 3", label: "HRRR forecast", fmt: mb },
        { ys: xs.map((t) => p?.at(t) ?? NaN), color: P.line, label: "Pressure", hidden: true, fmt: (v) => `${v.toFixed(1)} mb` },
      ];
      // The shipping forecast's tendency terms (mb in 3 hours): slowly under 1.6, quickly 3.6 to 6, very rapidly over 6.
      const bands = [
        { y0: -1.6, y1: 1.6, fill: P.bands[0] },
        { y0: -6, y1: -3.6, fill: P.bands[1] },
        { y0: 3.6, y1: 6, fill: P.bands[1] },
      ];
      return {
        opts: { xs, lines, bands, unit: " mb", zero: true, floor: -4, hoverDigits: 1, marker: { x: now, label: isAsOf() ? "as of" : "now" }, empty: "No pressure readings in this window." },
        legend: [["Change over 3 h", P.line, 1, "Measured"], ...(hh ? [[HRRR_HIST_LABEL, P.line, 0.7, "HRRR in gaps"] as [string, string, number, string]] : []), [`HRRR forecast${(() => { const a = hrrrAsOf(d.meta.id, xs); return a ? `, ${a}` : ""; })()}`, P.line, 0.7, "HRRR forecast"]],
        note: "shaded: steady to falling slowly (under 1.6 mb in 3 h), and falling or rising quickly (3.6 to 6); beyond 6 is very rapid",
      };
    },
  },
  flow: {
    title: "Flow against normal",
    sub: "against the usual range for the date",
    varies: false,
    in: (k) => k === "rivers",
    depthTabs: false,
    seasonal: false,
    available: (d) => d.kind === "river",
    window: LEFT,
    maxSpan: Infinity,
    start: (d) => dailyFlow(d)?.t0 ?? d.now,
    build: (d, _depth, x0, x1) => {
      const xs = grid(x0, x1);
      const r = d.river!;
      const id = d.gauge!.id;
      // On a log axis (the values drawn are log10 of the flow), so a dry spell is as legible as a flood; the record's
      // percentiles for each date are contours through the year, each named at its end.
      const log = (v: number) => (v > 0 ? Math.log10(v) : NaN);
      const band = (p: "p10" | "p25" | "p50" | "p75" | "p90") => xs.map((t) => log(pct(r, id, p, t)));
      const fmt = (v: number) => `${cfs(10 ** v)} cfs`;
      const g = r.gauges.find((x) => x.id === id);
      const contour = (p: "p10" | "p25" | "p50" | "p75" | "p90", name: string, opacity: number, width = 0.8): Line =>
        ({ ys: band(p), color: P.contrast, width, opacity, label: `${name} percentile for the date`, end: name, fmt });
      const lines: Line[] = [
        contour("p10", "10th", 0.3),
        contour("p90", "90th", 0.3),
        contour("p25", "25th", 0.45),
        contour("p75", "75th", 0.45),
        { ...contour("p50", "median", 0.7, 1.1), label: "Median for the date" },
        { ys: xs.map((t) => log(riverFlow(r, id, t))), color: P.depth.SFC, width: 1.8, label: `${g?.river ?? id} flow`, fmt },
      ];
      // Rules at 1, 2 and 5 of each power of ten ("500 cfs", "2k cfs").
      const at = [0, 1, 2, 3, 4, 5, 6].flatMap((e) => [1, 2, 5].map((m) => Math.log10(m * 10 ** e)));
      const tick = (v: number) => {
        const q = Math.round(10 ** v);
        return `${q >= 1000 ? `${q / 1000}k` : q} cfs`;
      };
      return {
        opts: { xs, lines, unit: " cfs", hoverDigits: 0, marker: { x: d.now, label: "now" }, yTicks: { at, label: tick }, minPad: 0.04, empty: "No flow readings in this window." },
        legend: [[`${g?.river ?? id} flow`, P.depth.SFC, 1], ["Median for the date", P.contrast, 0.7, "Median"]],
        note: `log scale; the grey contours are percentiles of daily flow for each date (10th, 25th, median, 75th, 90th), from ${r.normals[id]?.sample_count ?? "--"} years of approved record (USGS)`,
      };
    },
  },
  share: {
    title: "All rivers against normal",
    sub: "percentile for the date",
    varies: false,
    in: (k) => k === "rivers",
    wide: true,
    depthTabs: false,
    seasonal: false,
    available: (d) => d.kind === "rivers",
    window: LEFT,
    maxSpan: 2 * 366 * DAY,
    start: (d) => Math.min(...Object.values(d.river?.daily ?? {}).map((s) => s?.t0 ?? Infinity)),
    build: (d, _id, x0, x1) => {
      const xs = grid(x0, x1);
      const r = d.river!;
      const colors = willowRamp(r.gauges.length); // largest basin strongest
      const fmt = (v: number) => (v <= 2.5 ? "under the 5th percentile" : v >= 97.5 ? "over the 95th percentile" : `${ordinal(v)} percentile`);
      const lines: Line[] = r.gauges.map((g, i) => ({
        ys: xs.map((t) => percentileOf(r, g.id, t, riverFlow(r, g.id, t))),
        color: colors[i % colors.length],
        width: g.id === "CONN" ? 2 : 1.1,
        opacity: g.id === "CONN" ? 1 : 0.8,
        label: g.river,
        fmt,
      }));
      return {
        opts: {
          xs, lines, unit: "", hoverDigits: 0, floor: 0, empty: "No flow readings in this window.",
          bands: [
            { y0: 10, y1: 90, fill: P.bands[0] },
            { y0: 25, y1: 75, fill: P.bands[1] },
          ],
        },
        legend: r.gauges.map((g, i) => [g.river, colors[i % colors.length], g.id === "CONN" ? 1 : 0.8] as [string, string, number]),
        note: "inner band: normal (25th to 75th percentile for the date); outer band: 10th to 90th. A storm shows as the rivers rising together",
      };
    },
  },
  rturb: {
    title: "Turbidity",
    label: (d) => (d.kind === "turbidity" ? "River input" : "Turbidity"),
    sub: "",
    varies: false,
    in: (k) => k === "rivers" || k === "turbidity",
    depthTabs: false,
    seasonal: false,
    // In the section of the gauge with a turbidity sensor, and in the Turbidity view as the river input.
    available: (d) => (d.kind === "turbidity" || (d.kind === "river" && !!d.gauge?.turbidity)) && !!d.river?.turb && Number.isFinite(d.river.turb.lastValid()),
    window: RIGHT,
    maxSpan: 100 * DAY,
    start: (d) => d.river?.turb?.t0 ?? d.now,
    build: (d, _id, x0, x1) => {
      const xs = grid(x0, x1);
      const label = d.kind === "turbidity" ? (d.river?.gauges.find((g) => g.turbidity)?.name ?? "River input") : "Turbidity";
      const lines: Line[] = [{ ys: xs.map((t) => d.river?.turb?.at(t) ?? NaN), color: P.line, width: 1.5, label }];
      return {
        opts: { xs, lines, unit: " FNU", hoverDigits: 1, zero: true, empty: "No turbidity readings in this window." },
        legend: [[label, P.line, 1]],
        note: d.kind === "turbidity" ? "the river input: a USGS sensor, serviced and reviewed, in FNU" : "a USGS sensor, serviced and reviewed; muddy runoff raises it within hours of a storm",
      };
    },
  },
  ryoy: {
    title: "This year against earlier years",
    sub: "runoff added up over the same dates each year",
    varies: false,
    in: (k) => k === "rivers",
    depthTabs: false,
    seasonal: true,
    available: (d) => d.kind === "river" && !!dailyFlow(d),
    window: LEFT,
    maxSpan: 366 * DAY,
    start: (d) => dailyFlow(d)?.t0 ?? d.now,
    build: (d, _depth, x0, x1, full) =>
      full
        ? timelineBuilt(d, dailyFlow(d), "SFC", grid(x0, x1), { marker: { x: d.now, label: "now" }, zero: true, empty: "No flow in this window." })
        : runoffBuilt(d, grid(x0, x1)),
  },
  bturb: {
    title: "Turbidity at the buoys",
    sub: "hourly median at 1 m",
    varies: false,
    in: (k) => k === "turbidity",
    wide: true,
    depthTabs: false,
    seasonal: false,
    available: (d) => d.kind === "turbidity",
    window: LEFT,
    maxSpan: Infinity,
    start: (d) => Math.min(...Object.values(d.turb?.ntu ?? {}).map((s) => s?.t0 ?? Infinity)),
    build: (d, _depth, x0, x1) => {
      const xs = grid(x0, x1);
      const t = d.turb!;
      const colors = willowRamp(t.buoys.length); // west to east
      const fmt = (v: number) => `${v.toFixed(1)} NTU`;
      const lines: Line[] = [];
      const cleanVals: number[] = [];
      t.buoys.forEach((b, i) => {
        const ntu = t.ntu[b.id];
        const sus = t.suspect[b.id];
        const clean = xs.map((x) => (sus?.at(x) === 0 ? (ntu?.at(x) ?? NaN) : NaN));
        const flagged = xs.map((x) => (sus?.at(x) === 1 ? (ntu?.at(x) ?? NaN) : NaN));
        clean.forEach((v) => Number.isFinite(v) && cleanVals.push(v));
        const color = colors[i % colors.length];
        lines.push({ ys: flagged, color, width: 0.9, opacity: 0.28, label: `${b.name}, likely fouled`, fmt });
        lines.push({ ys: clean, color, width: 1.5, label: b.name, fmt });
      });
      // The axis follows the bulk of the clean readings (twice their 90th percentile, at least 10 NTU), so a stray
      // unflagged spike does not flatten them; anything above runs along the top edge, with its true value on hover.
      cleanVals.sort((a, b) => a - b);
      const p90 = cleanVals.length ? cleanVals[Math.floor(0.9 * (cleanVals.length - 1))] : 5;
      const cap = Math.max(10, Math.ceil(p90 * 2));
      return {
        opts: { xs, lines, unit: " NTU", hoverDigits: 1, zero: true, ceil: cap, empty: "No turbidity readings in this window." },
        legend: t.buoys.map((b, i) => [b.name, colors[i % colors.length], 1] as [string, string, number]),
        note: `faint: likely fouled; the axis stops at ${cap} NTU and readings above it run along the top edge (hover for the value)`,
      };
    },
  },
  rpct: {
    title: "Percentile for the date",
    sub: "",
    varies: false,
    in: (k) => k === "rivers",
    depthTabs: false,
    seasonal: false,
    available: (d) => d.kind === "river",
    window: RIGHT,
    maxSpan: 2 * 366 * DAY,
    start: (d) => dailyFlow(d)?.t0 ?? d.now,
    build: (d, _depth, x0, x1) => {
      const xs = grid(x0, x1);
      const r = d.river!;
      const id = d.gauge!.id;
      const fmt = (v: number) => (v <= 2.5 ? "under the 5th percentile" : v >= 97.5 ? "over the 95th percentile" : `${ordinal(v)} percentile`);
      return {
        opts: {
          xs, lines: [{ ys: xs.map((t) => percentileOf(r, id, t, riverFlow(r, id, t))), color: P.depth.SFC, width: 1.6, label: "Percentile", fmt }],
          unit: "", hoverDigits: 0, floor: 0, empty: "No flow readings in this window.",
          bands: [
            { y0: 10, y1: 90, fill: P.bands[0] },
            { y0: 25, y1: 75, fill: P.bands[1] },
          ],
        },
        legend: [["Percentile", P.depth.SFC, 1]],
        note: "inner band: normal (25th to 75th); outer band: 10th to 90th",
      };
    },
  },
};

/** Figure order in a section, left column then right, row by row. */
const ORDER: Kind[] = ["yoy", "chg", "col", "sb", "next48", "vwaves", "vcur", "vsst", "hilo", "dep", "lvl", "mflow", "mfan", "mbins", "pflow", "wind", "tide", "waves", "pressure", "share", "bturb", "flow", "rpct", "ryoy", "rturb", "air"];

/** A figure's name with the variable it shows, for the zoom title and screen readers. */
const figName = (f: Fig) => (f.varies && VK !== "temp" ? `${V().label}: ${f.title.charAt(0).toLowerCase()}${f.title.slice(1)}` : f.title);

/** Whether a station shows a figure: shore stations measure temperature only, so under salinity or oxygen
 * their variable charts are left out rather than drawn empty, as they are for a gauge with no water sensor. */
const shows = (d: StationData, k: Kind) =>
  (!EMBED || k === EMBED) && FIGS[k].in(VK) && FIGS[k].available(d) && !(FIGS[k].varies && d.kind === "shore" && (VK !== "temp" || noWaterSensor(d)));

/** A thin wind line under surface minus bottom (same time axis), so a blow lines up with the mixing it causes. */
const hasWind = (d: StationData) => !!d.met?.wind && Number.isFinite(d.met.wind.lastValid());
const windStripHtml = (id: string) =>
  `<div class="strip-cap">Wind, smoothed: the blow behind a mixing event <button class="fig-info" type="button" data-about="wind" aria-label="About this plot: wind" title="About this plot">i</button></div><div class="plot strip" id="${id}-sb-wind" data-station="${id}" data-fig="wind" title="Wind: click to expand"><svg role="img" aria-label="Wind, smoothed"></svg><div class="plot-labels" aria-hidden="true"></div></div>`;

/** Under the current plot, the tide at the nearest shore station with a water level: observed (gold) and NOAA's
 * prediction (faint), so the current's flood and ebb can be read against high and low water, and a wind's setup
 * against the prediction. */
const tideGauge = (d: StationData) => {
  const km = (s: StationData) => Math.hypot((s.meta.lon - d.meta.lon) * Math.cos((d.meta.lat * Math.PI) / 180), s.meta.lat - d.meta.lat) * 111.2;
  const near = STATIONS.filter((s) => s.kind === "shore" && !!s.level).sort((a, b) => km(a) - km(b))[0];
  return near ? { s: near, km: km(near) } : null;
};
const tideStripHtml = (d: StationData) => {
  const g = tideGauge(d);
  return g
    ? `<div class="strip-cap">Tide at ${g.s.meta.name} (${g.s.meta.operator ?? "NOAA"}), ${g.km.toFixed(0)} km away: observed and predicted</div><div class="plot strip" id="${d.meta.id}-vcur-tide" data-station="${g.s.meta.id}" data-fig="tide" title="Tide: click to expand"><svg role="img" aria-label="Tide at ${g.s.meta.name}"></svg><div class="plot-labels" aria-hidden="true"></div></div>`
    : "";
};
function drawTideStrip(d: StationData, x0: number, x1: number): void {
  const strip = document.getElementById(`${d.meta.id}-vcur-tide`);
  const g = tideGauge(d);
  if (!strip || !g) return;
  if (!TIDES) void loadTides();
  const xs = grid(x0, x1).map((t) => Math.round(t / HOUR) * HOUR);
  const ft = (v: number) => `${v.toFixed(1)} ft`;
  const lines: Line[] = [
    { ys: xs.map((t) => (TIDES ? predictedHour(g.s.meta.id, t) : NaN)), color: P.contrast, width: 1, opacity: 0.45, label: "Predicted", fmt: ft },
    { ys: xs.map((t) => g.s.level!.at(t) ?? NaN), color: P.now, width: 1.5, label: "Observed", fmt: ft },
  ];
  renderLines(strip, { xs, lines, unit: " ft", marker: { x: Date.now() / 1000, label: "" }, minPad: 0.2, empty: "No water level in this window." });
}

function drawWindStrip(d: StationData, x0: number, x1: number): void {
  const strip = document.getElementById(`${d.meta.id}-sb-wind`);
  if (!strip) return;
  const b = FIGS.wind.build(d, "", x0, x1, false);
  renderLines(strip, { ...b.opts, lines: b.opts.lines.filter((l) => l.label.startsWith("Wind, smoothed")), empty: "No wind readings in this window." });
}




/** Outline on the map the zones in force at the page's time (the record loads when the cursor goes back). */
async function syncZones(): Promise<void> {
  if (EMBED) return; // no map in an embed
  const t = AT ?? Date.now() / 1000;
  if (!ADV && t < Date.now() / 1000 - HOUR) void loadAdvisories();
  try {
    (await import("../map")).setAdvisoryZones(zonesInForce(t, CFG.zones));
  } catch {
    /* map not loaded */
  }
}



/** Where a current meter's page puts its map, a locator inset over the plan: the harbour, the towns either side and
 * the river's mouth on the Sound; centred a little south of the meter, toward the Sound
 * (METER_MAP_SOUTH degrees of latitude, about 2 km), so the mouth is in view. Null on any other page. */
const METER_MAP_ZOOM = 9;
const METER_MAP_SOUTH = 0.018;
function meterPlace(): { lon: number; lat: number; zoom: number } | null {
  const m = STATION_ID ? (A.METERS ?? []).find((x) => x.id === STATION_ID) : undefined;
  return m ? { lon: m.lon, lat: m.lat - METER_MAP_SOUTH, zoom: METER_MAP_ZOOM } : null;
}

/** How far back the time bar reaches, in hours: as far as the view's data. Two weeks in the Wind view (its strip spans
 * them), on a current meter's page (its plan steps back through the meter's record) and in the Tides view (within the
 * current-phase file's 15 days, so the strip under the bar spans a spring-neap cycle beside the moon's phases); a day
 * elsewhere. */
const METER_HOURS_BACK = 14 * 24;
// The Waves view reaches back as far as the Wind view: the models' past days (the tile store's day files) stand in for
// the buoys' often missing wave readings.
const hoursBack = () => (VK === "wind" || VK === "waves" || VK === "comfort" ? WS_BACK / HOUR : meterPlace() || VK === "tides" ? METER_HOURS_BACK : 24);

/** Whether the page is a tide gauge's, in its Tides view, with a 3D tab (station-3d.ts) in the map's place. */
const levelHero = (): boolean => VK === "tides" && !EMBED && isLevel3d(STATION_ID);

/** Where the map goes as the locator of a hero in its place: beside a meter's plan, or a tide gauge's 3D tab. */
function heroPlace(): { lon: number; lat: number; zoom?: number } | null {
  const m = meterPlace();
  if (m || !levelHero() || station3dView(STATION_ID) !== "3d") return m;
  const d = STATIONS.find((s) => s.meta.id === STATION_ID)?.meta;
  return d ? { lon: d.lon, lat: d.lat, zoom: METER_MAP_ZOOM } : null;
}

/** The Tides view's diagram is the Sound's gauges; a current meter's page, and a tide gauge's 3D tab, show the map in
 * its place. */
function syncDiagram(): void {
  if (heroPlace()) document.querySelector("#map .schematic")?.remove();
  syncMeterHero(); // first: the diagram is drawn to the map's box, which the hero resizes
  if (!heroPlace()) PARTS.diagram?.sync();
}

/** A current meter's page leads with its plan, large, in the map's place: the map shrinks to a locator inset over the
 * plan's corner (the east bank, land in the plan), and the empty status column folds away. Other pages are as they
 * were; leaving the meter's page puts the map back. */
function syncMeterHero(): void {
  const overview = document.querySelector<HTMLElement>(".overview");
  const col = document.querySelector<HTMLElement>(".map-col");
  if (!overview || !col) return;
  const level = levelHero();
  const place = EMBED ? null : heroPlace();
  const on = !!place;
  if (overview.classList.contains("meter-page") !== on) {
    overview.classList.toggle("meter-page", on);
    // The map's box has just changed size: fit it, and centre it again on the meter (or leave it where it was).
    void import("../map").then((m) => {
      m.refitMap();
      if (place && !mapLink) void m.focusOn(place, true); // a view the reader chose or a link named stays
    });
  }
  let hero = document.getElementById("meter-hero");
  if (hero && (!(on || level) || hero.dataset.station !== STATION_ID)) {
    hero.remove();
    hero = null;
  }
  if (!on && !level) {
    overview.classList.remove("meter-3d");
    syncStation3d(null, null, null, AT); // frees the pane
    return;
  }
  if (!hero) {
    hero = document.createElement("div");
    hero.id = "meter-hero";
    hero.className = level ? "meter-hero level-hero" : "meter-hero";
    hero.dataset.station = STATION_ID ?? "";
    // A station with a 3D tab (station-3d.ts) gets a Plan / 3D switch; the 3D pane brings its own legend and (i).
    hero.innerHTML =
      `<div class="meter-hero-cap">${station3dTabs(STATION_ID)}<span class="cap-label" id="meter-hero-label">Seen from above</span>` +
      `<span class="cap-sub" id="meter-hero-sub">north up, every bin at the page's time</span>` +
      `<button class="fig-info" type="button" data-about="mfan" aria-label="About this plan" title="About this plan">i</button></div>` +
      `<div class="plot" id="meter-hero-plot" data-fig="mfan"></div><div class="legend" id="meter-hero-legend"></div>` +
      `<div class="s3d-box" id="meter-hero-3d" hidden></div><div class="s3d-tablebox" id="meter-hero-3d-table" hidden></div>`;
    col.insertBefore(hero, col.firstChild);
    wireStation3dTabs(STATION_ID, hero, syncDiagram);
  }
  const three = station3dView(STATION_ID) === "3d";
  const was3d = overview.classList.contains("meter-3d");
  overview.classList.toggle("meter-3d", three);
  const byId = (id: string) => document.getElementById(id);
  // A tide gauge's other tab is the page's map, as it was: the hero is then its caption alone.
  byId("meter-hero-label")!.textContent = level ? (three ? "Water level in 3D" : "") : three ? "Currents in 3D" : "Seen from above";
  byId("meter-hero-sub")!.textContent = level
    ? (three ? "the gauge and its prediction on the surveyed shore, with the NECOFS model's currents, at the page's time" : "")
    : three ? "the NECOFS model and the meter's bins at the page's time" : "north up, every bin at the page's time";
  hero.querySelector<HTMLElement>(".fig-info")!.style.display = three || level ? "none" : "";
  for (const id of ["meter-hero-plot", "meter-hero-legend"]) byId(id)!.hidden = three || level;
  for (const id of ["meter-hero-3d", "meter-hero-3d-table"]) byId(id)!.hidden = !three;
  if (was3d !== three) void import("../map").then((m) => m.refitMap()); // the locator map moves and resizes with the tab
  syncStation3d(STATION_ID, three ? byId("meter-hero-3d") : null, byId("meter-hero-3d-table"), AT, STATIONS.find((s) => s.meta.id === STATION_ID));
  const d = STATIONS.find((s) => s.meta.id === STATION_ID && s.kind === "meter");
  if (d && !three) drawMeterFan(d);
}

/** The table row whose station the outlook shows, marked. */
function markOutlookRow(): void {
  const on = OUTLOOK.peek ?? OUTLOOK.pin;
  document.querySelectorAll<HTMLTableRowElement>("#status tbody tr").forEach((tr) => {
    const id = tr.querySelector<HTMLAnchorElement>('th a[href^="#"]')?.getAttribute("href")?.slice(1);
    const shown = VK === "tides" && !STATIONS.some((d) => d.meta.id === on && d.kind === "shore") ? CFG.defaults.tideStation : on;
    tr.classList.toggle("ol-on", (VK === "wind" || VK === "tides") && id === shown);
  });
  syncDiagram();
}

/* ---------- Overview: map and status grid ---------- */


/** The overview table and the map pins show the page's time (waterway/cursor.ts): values at a past time are
 * observations from the hourly record; a time after the latest reading shows the forecast where there is one. */
let STATIONS: StationData[] = [];



/** Which table the overview shows: buoys or shore stations (remembered in this browser only). */
type Group = StationData["kind"];
let SG: Group = "buoy";
try {
  if (localStorage.getItem("lhzn-blue-status-tab") === "shore") SG = "shore";
} catch {
  /* private mode: buoys */
}


/** The Turbidity view's overview: each buoy's latest reading and its check, then the river input. */
function turbTable(): string {
  const d = A.TURB_SECTION;
  if (!d?.turb) return `<p class="note">Turbidity data could not load.</p>`;
  const t = d.turb;
  const rows = t.buoys.map((b) => {
    const at = AT != null ? t.ntu[b.id]?.at(AT) ?? NaN : NaN;
    const o = AT == null ? t.last[b.id] : Number.isFinite(at) ? { time: new Date(AT * 1000).toISOString(), turb_ntu: at } : null;
    const state = AT != null ? (o ? "asof" : "offline") : o ? obsState({ time: o.time } as LastObs) : "offline";
    const sus = t.suspect[b.id];
    const end = AT ?? (sus ? sus.lastValid() : NaN);
    const fouled = Number.isFinite(end) && sus?.at(end) === 1;
    const share = t.share30[b.id];
    const spark = t.ntu[b.id] ? sparklineOf(t.ntu[b.id]!, fouled ? P.delayed : P.depth.SFC, "NTU") : "";
    const value =
      o?.turb_ntu != null && state !== "offline"
        ? `<td class="${fouled ? "delayed" : state}" title="${o.turb_ntu.toFixed(2)} NTU, ${ago(o.time)}">${spark}<b>${o.turb_ntu.toFixed(1)}<small class="g"> NTU</small></b><small>${AT != null ? "observed" : ago(o.time).replace(" ago", "")}</small></td>`
        : `<td class="offline">${spark}<b>--</b><small>${AT != null ? (atFuture() ? "no forecast" : "no reading") : "no current reading"}</small></td>`;
    return `<tr><th scope="row"><a href="#TURB"><i class="dot ${state}"></i>${b.name}</a></th>${value}
      <td><b>${state === "offline" ? "--" : fouled ? "likely fouled" : "clean"}</b><small>by the check, ${AT != null ? "that day" : "today"}</small></td>
      <td><b>${share != null ? Math.round(share * 100) + "%" : "--"}</b><small>of hours flagged</small></td></tr>`;
  });
  const r = d.river;
  // The river input: the gauge with a turbidity sensor, named as it is ("Connecticut River at Thompsonville").
  const tg = r?.gauges.find((g) => g.turbidity);
  const at = tg?.name.split(/ (?:at|near) /).pop() ?? "";
  const connAt = AT != null ? r?.turb?.at(AT) ?? NaN : NaN;
  const conn = AT == null ? (r && tg ? r.last[tg.id] : undefined) : Number.isFinite(connAt) ? { time: new Date(AT * 1000).toISOString(), turb_fnu: connAt, flow_cfs: null } : null;
  const river = conn?.turb_fnu != null
    ? `<tr class="total"><th scope="row">${tg?.river} River</th><td title="USGS, ${at}, ${ago(conn.time)}"><b>${conn.turb_fnu.toFixed(1)}<small class="g"> FNU</small></b><small>${AT != null ? "observed" : ago(conn.time).replace(" ago", "")}</small></td><td colspan="2"><small>the river input at ${at}; a serviced USGS sensor</small></td></tr>`
    : `<tr class="total"><th scope="row">${tg?.river} River</th><td class="offline"><b>--</b><small>${AT != null ? (atFuture() ? "no forecast" : "no reading") : "no current reading"}</small></td><td colspan="2"><small>the river input at ${at}; a serviced USGS sensor</small></td></tr>`;
  return `<table class="status-grid" id="status-panel">
    <caption>${AT != null ? `Turbidity at ${atLabel(AT)}` : "Latest turbidity"}, buoys west to east, then the river input</caption>
    <thead><tr><th></th><th scope="col">Turbidity</th><th scope="col">Sensor check</th><th scope="col">Last 30 days</th></tr></thead>
    <tbody>${rows.join("")}${river}</tbody>
  </table>
  <p class="status-key">Point observations at 1 m. The check flags a day as likely sensor fouling when its quietest readings sit above 5 NTU; flagged readings are kept and drawn faintly. See the note below the table.</p>`;
}

/** The status column at the cursor's time, for the view on screen. `survey` leaves out the wind across the waterway (by
 * far the costliest part to draw; its height is held from the column as drawn). */
function statusHtml(all: StationData[], survey = false): string {
  if (VIRTUAL) return virtualSources(); // a virtual buoy has no row in the tables: where its values come from instead
  if (VK === "bottom") return FLEET?.statusHtml() ?? ""; // the Bottom view: its sources, from waterway/fleet-view.ts
  if (VK === "meters") return METERS?.statusHtml() ?? ""; // the Current meters view: waterway/meters-view.ts
  if (MAP_VIEWS.includes(VK)) return ""; // the Currents, Waves and Comfort views are the map alone
  const stations = all.filter(onStation);
  if (VK === "turbidity") return turbTable() + PARTS.shoreTable() + outlookHtml(STATIONS);
  if (VK === "rivers") return riverTable(riverSecs()[0]) + outlookHtml(STATIONS);
  // On the waterway's page a station's name opens its own page (the sections are there, not here).
  const href = soundWide() ? (d: StationData) => (CFG.stationPages?.views[d.kind]?.length ? placeUrl(d.meta.id) : `#${d.meta.id}`) : undefined;
  if (VK === "tides") return STATION_ID && (stations[0]?.kind === "meter" || stations[0]?.kind === "prediction") ? "" : tidesTable(stations, href) + highestAheadHtml(stations, CFG.defaults.tideStation);
  const group = STATION_ID ? (stations[0]?.kind === "shore" ? "shore" : "buoy") : SG;
  // An airport is in neither table: its page leads with the outlook. The shore gauges' own table is the overview's.
  const table = STATION_ID && stations[0]?.kind === "airport" ? "" : stationTables(stations, group, href);
  // The wind across the whole waterway is the overview's: a station's page keeps to the station, with its wind roses.
  const across = STATION_ID ? windRoseHtml(stations[0], VK) : survey ? "" : windAcrossHtml(all, CFG.called);
  return `${table}${stationPhoto()}${isWater(VK) && !STATION_ID ? PARTS.shoreTable() : ""}${outlookHtml(all)}${across}`;
}

/** The times the room in the status column is surveyed at: now and the page's time, then one of each kind across the
 * time bar's reach (the forecast near and far, the last day, the last week and month; a fresh column is drawn at these
 * before it paints), then the whole reach (90 days back, 72 hours ahead), closer together near now. */
function roomTimes(): (number | null)[] {
  const now = Math.round(Date.now() / 3.6e6);
  const hours = [3, -24, 48, -3, -7 * 24, -30 * 24, 1, 2];
  for (let h = 6; h <= 72; h += 3) hours.push(h, -h);
  for (let h = 84; h <= 336; h += 12) hours.push(-h);
  for (let h = 384; h <= 90 * 24; h += 48) hours.push(-h);
  return [null, AT, ...hours.map((h) => (now + h) * 3600)];
}

/** Draw the status column; `timeOnly` when only the time moved (the room it holds stays as surveyed). When only the
 * time moved, the wind across the waterway is kept as drawn and only its cursor moves: nothing else on it depends on
 * the page's time, and it is by far the costliest part to draw. */
function statusGrid(all: StationData[], timeOnly = false): void {
  if (VK === "tides" && !TIDES) void loadTides();
  if (!all.filter(onStation).some((d) => d.kind === "shore")) SG = "buoy";
  const box = $("status");
  const strip = timeOnly && !STATION_ID ? box.querySelector<HTMLElement>("section.ws") : null;
  const keep = strip && moveStripCursor(strip) ? strip : null;
  box.innerHTML = statusHtml(all, !!keep);
  if (keep) box.append(keep);
  else fitStripDates(box);
  if (VK !== "turbidity" && VK !== "rivers") markOutlookRow();
  if (!EMBED) holdRoom(box, `${VK}|${STATION_ID}|${SG}|${box.clientWidth}`, !timeOnly, () => statusHtml(all, true), roomTimes);
}

/** The Bottom view on or off: its panel in the sections, its sources in the status column and its dots on the map. */
async function syncFleet(): Promise<void> {
  if (!PARTS.bottom || (VK !== "bottom" && !FLEET)) return;
  FLEET ??= await PARTS.bottom();
  await FLEET.show(VK === "bottom", document.getElementById("fleet-view"), { syncUrl: () => syncUrl(true), redrawStatus: () => statusGrid(STATIONS) });
}

/** The Current meters view on or off, as the Bottom view. */
async function syncMeters(): Promise<void> {
  document.body.classList.toggle("view-meters", VK === "meters"); // the time bar hides: the meters' plots have their own window
  if (!PARTS.meters || (VK !== "meters" && !METERS)) return;
  METERS ??= await PARTS.meters();
  await METERS.show(VK === "meters", document.getElementById("meters-view"), { syncUrl: () => syncUrl(true), redrawStatus: () => statusGrid(STATIONS), station: markMeterStation, places: drawPlaces, meterBase: PAGES?.base, months: LINK.get("months"), meter: METER_PATH || LINK.get("meter"), full: METER_PATH ? "1" : LINK.get("full"), window: LINK.get("window"), span: LINK.get("span") });
}

/** Tab clicks and arrow keys on the overview table (wired once; the table itself is redrawn often). */
function wireStatusTabs(stations: StationData[]): void {
  const box = $("status");
  const rowId = (e: Event) =>
    (e.target as HTMLElement).closest("tbody tr")?.querySelector<HTMLAnchorElement>('th a[href^="#"]')?.getAttribute("href")?.slice(1) ?? null;
  const redrawOutlook = () => {
    const el = box.querySelector(".outlook");
    if (el) el.outerHTML = outlookHtml(stations);
    const hi = box.querySelector(".hi-ahead");
    if (hi) hi.outerHTML = highestAheadHtml(stations, CFG.defaults.tideStation);
    markOutlookRow();
  };
  box.addEventListener("mouseover", (e) => {
    const id = VK === "wind" || VK === "tides" ? rowId(e) : null;
    if (id && id !== (OUTLOOK.peek ?? OUTLOOK.pin)) {
      OUTLOOK.peek = id;
      redrawOutlook();
    }
  });
  box.addEventListener("mouseleave", () => {
    if (OUTLOOK.peek) {
      OUTLOOK.peek = null;
      redrawOutlook();
    }
  });
  box.addEventListener("focusin", (e) => {
    const id = VK === "wind" || VK === "tides" ? rowId(e) : null;
    if (id) {
      OUTLOOK.peek = id;
      redrawOutlook();
    }
  });
  box.addEventListener("click", (e) => {
    if ((VK !== "wind" && VK !== "tides") || (e.target as HTMLElement).closest("a, button")) return;
    const id = rowId(e);
    if (id) {
      OUTLOOK.pin = id;
      OUTLOOK.peek = null;
      redrawOutlook();
    }
  });
  const pick = (g: Group) => {
    SG = g;
    try {
      localStorage.setItem("lhzn-blue-status-tab", g);
    } catch {
      /* private mode: the choice lasts for this page only */
    }
    statusGrid(stations);
    box.querySelector<HTMLButtonElement>(`#stab-${g}`)?.focus();
  };
  box.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>(".stab");
    if (b) pick(b.dataset.group as Group);
    // The (i) in the table's corner shows or hides the key to its dots and lines (kept open as the table redraws).
    if ((e.target as HTMLElement).closest(".key-info")) box.classList.toggle("key-open");
    // The outlook's (i): its source and verification, and how to pick its station.
    if ((e.target as HTMLElement).closest(".ol-info")) box.classList.toggle("ol-open");
  });
  // A click moves the page's time. Two clicks close together in time and place also open that station's wind chart
  // at that hour (the station's Wind plot, the next 48 hours). Counted here, not with dblclick: the
  // strip can be redrawn between the clicks (in a new hour, or as data arrives), and the second would land on a new
  // element, where the browser fires no dblclick.
  let last = { at: -Infinity, x: 0, y: 0 };
  box.addEventListener("click", (e) => {
    const p = wsPoint(e);
    if (!p || !timelineModule) return;
    timelineModule.setOffset(Math.round((p.t - Date.now() / 1000) / HOUR));
    const double = e.timeStamp - last.at < 450 && Math.abs(e.clientX - last.x) < 8 && Math.abs(e.clientY - last.y) < 8;
    last = double ? { at: -Infinity, x: 0, y: 0 } : { at: e.timeStamp, x: e.clientX, y: e.clientY };
    if (!double || !p.row) return;
    hideWsTip();
    const sid = p.row.d.meta.id;
    if (!document.getElementById(`${sid}-next48`)) return;
    navigateTo(`${sid}-next48`);
  });
  // The strip's own tooltip: the station's wind at the hour under the pointer.
  box.addEventListener("pointermove", (e) => {
    const p = e.pointerType === "mouse" ? wsPoint(e) : null;
    if (p?.row) showWsTip(p.svg, e, p.row.d, p.t);
    else hideWsTip();
  });
  box.addEventListener("pointerleave", hideWsTip);
  box.addEventListener("keydown", (e) => {
    if (!(e.target as HTMLElement).closest(".stab") || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
    pick(SG === "buoy" ? "shore" : "buoy");
  });
}

/** The strip under the time bar (Tides, hours scale), shown or hidden as the view and scale change: a tide gauge's page
 * has its own water level (level-strip.ts); the Sound's pages, the current at a reference point (phase.ts, loaded
 * once). The moon's phases are on the time bar's dates in every view. */
let phaseLoad: Promise<import("../phase").PhaseFile | null> | null = null;
let levelStrip = false; // whether the gauge's strip has been loaded
async function syncPhase(hours: boolean): Promise<void> {
  // A plot page keeps its height for the plot; a current meter's page has the same comparison, measured, in its plots.
  const gauge = () => STATIONS.find((d) => d.meta.id === STATION_ID && d.kind === "shore" && !!d.level);
  const own = VK === "tides" && hours && !PLOT_PAGE && !!gauge();
  if (own || levelStrip) {
    levelStrip = true;
    (await import("./level-strip")).setLevelStrip(own ? gauge : null);
  }
  const show = VK === "tides" && hours && !PLOT_PAGE && !own && !meterPlace() && STATIONS.some((d) => d.kind === "meter" && d.meter?.phase !== false);
  const ph = await import("../phase");
  if (show) phaseLoad ??= getJson<import("../phase").PhaseFile>(`${DATA}/current-phase.json`).catch(() => null);
  const u = WIND_UNITS[WU];
  ph.setPhase(show ? await phaseLoad : null, show, { label: u.label, perKt: u.factor, digits: 1 });
}

/** The time bar across the top of the page moves the map, the table and a rule on every chart (wired once). */
let timelineWired = false;
async function wireTimeline(box: HTMLElement): Promise<void> {
  if (timelineWired) return;
  timelineWired = true;
  const [tl, chart] = await Promise.all([import("../timeline"), import("@lhzn-io/timecharts/chart")]);
  tl.mountTimeline(document.getElementById("timebar") ?? document.getElementById("map-foot") ?? box);
  if (PLOT_PAGE) placePageTime();
  const root = tl.timelineRoot();
  if (root && !EMBED) pinTimeline(root); // in reach while the page scrolls
  if (PLOT_PAGE) tl.showWeekday(true); // a plot page states its time once, here
  timelineModule = tl;
  tl.onAsOf((t) => {
    if (t != null && t * 1000 > Date.now()) void loadForecast();
    syncUrl(true);
    chart.markAsOf(t);
    void showAt(t);
    setRevisionTime(t); // the next 48 hours plot's Revisions follow the page's time
    if (PLOT_PAGE) plotReading();
    import("../fields").then((f) => f.setFieldTime(t)).catch(() => undefined);
  });
  tl.setHoursBack(hoursBack()); // the view's reach first, or a linked time is clamped to a day
  if (waterPlotPage()) tl.setScale("days"); // a water plot spans months: its time moves by days
  if (PLOT_PAGE && EMBED === "next48") {
    // The next 48 hours plot page's time reaches as far as its plot: 7 days ahead with "7 days" on.
    tl.setHoursAhead(longRange() ? 168 : 72);
    onLongRange((on) => tl.setHoursAhead(on ? 168 : 72));
  }
  applyPendingOffset(tl.position().scale); // after the listener, so a linked time reaches the charts, the table and the pins
  void syncPhase(tl.position().scale === "hours");
}


/** The masthead advisory's click on this page: switch to the Wind view, as its tab does, without scrolling (the
 * banner stays in sight; the advisories run along "Wind across the Sound" under the table). */
function openWindStrip(): void {
  if (VK !== "wind") document.querySelector<HTMLButtonElement>('.tab[data-var="wind"]')?.click();
}

/** The overview table and the map pins at the cursor's time (or the latest readings at now). */
let asOfHour = 0; // the hour the forecast plots last stood at
async function showAt(t: number | null): Promise<void> {
  setAt(t);
  // The forecast plots stand at a past time on the time bar (the forecast as it stood then): redrawn when that hour
  // changes, with the archived runs that can reach it.
  const h = Math.floor(asOfNow() / HOUR);
  if (h !== asOfHour) {
    const was = asOfHour;
    asOfHour = h;
    if (isAsOf()) {
      void loadArchivedRuns(asOfNow());
      void loadArchivedWaves(asOfNow());
    }
    if (was || isAsOf()) requestRedraw(); // also a page opened at a past time: plots drawn before it was set
  }
  const rowsBox = document.getElementById("sound-rows-box");
  if (rowsBox && VK === "tides") rowsBox.innerHTML = departureRowsSvg(STATIONS);
  if (VK === "tides") for (const d of STATIONS.filter((s) => s.kind === "shore")) { const [a, b] = FIGS.hilo.window(d); drawLadder(d, a, b); }
  if (VK === "tides") STATIONS.filter((s) => s.kind === "meter").forEach(drawMeterFan);
  if (STATIONS.length) statusGrid(STATIONS, true);
  void syncZones();
  if (EMBED) return;
  try {
    (await import("../map")).updatePins([...STATIONS.map(stationPin), ...virtualPins(), ...(VK === "rivers" ? gaugePins(riverSecs()) : [])]);
  } catch {
    /* map not loaded */
  }
}

async function overviewMap(stations: StationData[]): Promise<void> {
  const box = $("map");
  void wireTimeline(box);
  try {
    const { configureMap, drawMap, isobaths, marineNames, onReaderMove } = await import("../map");
    if (CFG.map) configureMap(CFG.map);
    if (CFG.isobaths) isobaths(CFG.isobaths);
    if (CFG.names) marineNames(CFG.names);
    onReaderMove((v) => {
      mapLink = v;
      syncUrl(true);
    });
    drawMap(
      box,
      [...stations.map(stationPin), ...virtualPins()],
      // With station pages a pin opens its station's page; without them it goes to the station's section.
      (id) => (PAGES ? void (id !== STATION_ID && hasPage(id) && goToPlace?.(id, true)) : navigateTo(id)),
      currentTheme(),
      heroPlace() ?? (VIRTUAL ?? STATIONS.find((d) => d.meta.id === STATION_ID))?.meta,
      mapLink,
    );
    void syncMap();
  } catch {
    box.innerHTML = `<p class="note">The map could not load.</p>`;
  }
}

/** A virtual buoy's pin: its point, as a hollow ring named HERE (no readings, so no state of its own). */
function virtualPins(): import("../map").Pin[] {
  return VIRTUAL ? [{ id: VIRTUAL_ID, name: `${VIRTUAL.meta.name} (virtual buoy)`, lat: VIRTUAL.meta.lat, lon: VIRTUAL.meta.lon, state: "virtual", kind: "buoy", code: "HERE", label: "Virtual buoy: model values only" }] : [];
}

/* ---------- Station sections ---------- */

/** A water plot page's views, in its caption beside the depth tabs (the top bar has no room for them on a phone): the
 * station's views the plot is drawn in, where there are two or more. Each works the view switch's own button. */
function plotViewTabs(d: StationData): string {
  const views = (CFG.stationPages?.views[d.kind] ?? []).filter((v) => PLOT?.views.includes(v));
  if (!waterPlotPage() || views.length < 2) return "";
  const label = (v: string) => document.querySelector(`.var-switch [data-var="${v}"]`)?.textContent ?? v;
  return `<span class="tabs plot-views" role="group" aria-label="View">${views
    .map((v) => `<button class="tab" type="button" data-plot-view="${v}" aria-pressed="${v === VK}">${escHtml(label(v))}</button>`)
    .join("")}</span>`;
}

function depthTabsHtml(d: StationData, key: string, active: string): string {
  return `<span class="tabs" role="group" aria-label="${d.kind === "rivers" ? "River" : "Depth"}">${d.meta.series
    .map((s) => `<button class="tab" type="button" data-fig="${key}" data-depth="${s.depth}" aria-pressed="${s.depth === active}">${s.label}</button>`)
    .join("")}</span>`;
}

/** The heading's record line: per depth for the water views; the wave record (or the weather window) for wind. */
function recordLine(d: StationData, perDepth: string): string {
  if (d.kind === "meter") return meterRecord(d);
  if (d.kind === "prediction") return predictionRecord(d);
  if (VK === "tides")
    return d.tides.length ? "Water level, hourly, the last 100 days; predictions and flood levels from NOAA" : `Water level, hourly, the last ${Math.round((d.level?.v.length ?? 0) / 24)} days`;
  if (d.kind === "rivers") return "Daily flow from 1990; recent flow hourly";
  if (d.kind === "turbidity") {
    const first = Math.min(...Object.values(d.turb?.ntu ?? {}).map((s) => s?.t0 ?? Infinity));
    return Number.isFinite(first) ? `Hourly from ${new Date(first * 1000).getUTCFullYear()}` : "Hourly, last 100 days";
  }
  if (d.kind === "river") return `Daily flow from ${d.gauge?.record_start?.slice(0, 4) ?? "--"}; recent flow hourly`;
  if (isWater(VK) && noWaterSensor(d)) return "Water level only; no water temperature sensor";
  if (isWater(VK)) return `${VK === "temp" ? "Record" : `${V().label} record`}: ${perDepth}`;
  const id = d.meta.id;
  if (!wavesOf(id)?.sensor) return "Weather: the last 100 days";
  const start = A.WAVE_META?.[id]?.record_start;
  const last = lastWave(id);
  return start ? `Waves record: ${fmtDate.format(new Date(start))} to ${last ? fmtDate.format(new Date(last.time)) : "--"}` : "Waves record: loading";
}

/** A plot's book link to its docs entry (the entry its (i) opens: a virtual buoy's own where it has one). */
function figDocs(d: StationData, key: string): string {
  const mk = d.kind === "virtual" && METHODS[`virtual-${key}`] ? `virtual-${key}` : key;
  const href = docsHref(mk);
  return href ? docsLink(href, METHODS[mk].title) : "";
}

function sectionHtml(d: StationData): string {
  const st = d.meta;
  const id = st.id;
  const startOf = (s: MetaSeries) => (VK === "temp" ? s.record_start : s.vars?.[VK]?.record_start);
  const rec = st.series.map((s) => `${s.label.toLowerCase()} from ${startOf(s)?.slice(0, 4) ?? "--"}`).join(", ");
  const kinds = ORDER.filter((k) => shows(d, k));
  const fig = (key: Kind) => {
    const f = FIGS[key];
    return `
    <figure${f.wide ? ' class="wide"' : ""}>
      <figcaption><span class="cap-label">${STATION_ID ? "" : `<span class="cap-code">${id}</span>: `}${f.label?.(d) ?? f.title}</span>${f.sub ? `<span class="cap-sub">${f.sub}</span>` : ""}${PLOT_PAGE && key === EMBED ? plotViewTabs(d) : ""}${f.depthTabs && d.depths.length > 1 ? depthTabsHtml(d, key, ((PLOT_PAGE && key === EMBED) || LINKED_PLOT === `${id}-${key}`) && d.depths.includes(PLOT_DEPTH) ? PLOT_DEPTH : d.depths[0]) : ""}
        <span class="fig-actions"><button class="collect-btn" type="button" data-collect="${id}-${key}" data-title="${figName(f)}: ${st.name}" data-kind="plot" aria-pressed="false">+</button>${chainButton(`${id}-${key}`, `this plot: ${figName(f)}, ${st.name}`)}${PLOT_PAGE ? fullScreenButton() : ""}${figDocs(d, key)}<button class="fig-info" type="button" data-about="${key}" aria-label="About this plot: ${figName(f)}" title="About this plot">i</button>${key === "next48" || key === "mfan" || key === "vcur" || d.kind === "virtual" ? "" : `<button class="expand" type="button" data-station="${id}" data-fig="${key}" data-full="1" aria-label="Full record: ${figName(f)}, ${st.name}">Full record</button>`}${key === "mfan" ? "" : `<button class="expand" type="button" data-station="${id}" data-fig="${key}" aria-label="Expand: ${figName(f)}, ${st.name}">Expand</button>`}</span></figcaption>
      <div class="plot" id="${id}-${key}" data-station="${id}" data-fig="${key}"${PLOT_PAGE || key === "mfan" ? "" : ' title="Click to expand"'}><svg role="img" aria-label="${figName(f)}"></svg><div class="plot-labels" aria-hidden="true"></div></div>${key === "sb" && hasWind(d) ? windStripHtml(id) : ""}${key === "vcur" ? tideStripHtml(d) : ""}
      <div class="legend" id="${id}-${key}-legend"></div>
    </figure>`;
  };
  // Under the heading only a one-line status, and only for a gap in the data (a quiet station, a dataset the server
  // no longer publishes, a discontinued gauge); the explanations are in the section's About (the (i) by its name).
  const notes = statusLines(d);
  if (d.kind === "virtual") {
    const v = virtualIntro(d);
    return `
    <section class="station virtual" id="${id}" aria-labelledby="${id}-title">
      <div class="station-head">
        <h2 id="${id}-title"><i class="dot virtual"></i>${st.name}</h2>
        <span class="sid">${v.sid}</span>
      </div>
      <p class="station-links">${v.links}</p>
      <p class="station-note">${v.note}</p>
      <div class="band" id="${id}-readouts"></div>
      <div class="figs">${kinds.map(fig).join("")}</div>
    </section>`;
  }
  return `
    <section class="station" id="${id}" aria-labelledby="${id}-title">
      <div class="station-head">
        <h2 id="${id}-title"><i class="dot ${overallState(d)}"></i>${st.name}</h2><button class="fig-info head-info" type="button" data-about="station" aria-label="About ${st.name}" title="About ${aboutNoun(d)}">i</button>
        <span class="sid">${d.kind === "turbidity" ? `${CFG.operator} buoys, optical sensors at 1 m` : d.kind === "rivers" ? "USGS stream gauges" : d.kind === "river" ? `USGS ${d.gauge!.usgs_id} &middot; ${st.lat.toFixed(2)}&deg;N ${Math.abs(st.lon).toFixed(2)}&deg;W` : `${id} &middot; ${st.lat.toFixed(2)}&deg;N ${Math.abs(st.lon).toFixed(2)}&deg;W`}</span>
        <span class="rec">${recordLine(d, rec)}</span>
      </div>
      <p class="station-links"><span>${d.kind === "turbidity" ? "Buoys:" : d.kind === "rivers" || d.kind === "river" ? "At USGS:" : d.kind === "shore" ? (d.meta.operator === "USGS" ? "At USGS:" : !d.meta.operator || /NOAA/.test(d.meta.operator) ? "At NOAA:" : "Data:") : d.kind === "meter" || d.kind === "prediction" ? "At NOAA:" : d.kind === "airport" ? "At IEM:" : `At ${CFG.operator}:`}</span>${[
        ...(d.kind === "rivers" ? (d.river?.gauges ?? []).map((g) => `<a href="#${g.id}">${g.river}</a>`) : []),
        ...(d.kind === "turbidity" ? (d.turb?.buoys ?? []).map((b) => `<a href="${A.infoUrl?.(b.id) ?? "#"}">${b.name}</a>`) : []),
        st.info_url ? `<a href="${st.info_url}">${d.kind === "river" ? "Gauge page" : d.kind === "shore" || d.kind === "airport" || d.kind === "meter" || d.kind === "prediction" ? "Station page" : "About this buoy"}</a>` : "",
        panelsOf(id).weather ? `<a href="${panelsOf(id).weather}">Weather panel</a>` : "",
        panelsOf(id).water_quality ? `<a href="${panelsOf(id).water_quality}">Water quality panel</a>` : "",
        panelsOf(id).waves ? `<a href="${panelsOf(id).waves}">Wave panel</a>` : "",
      ]
        .filter(Boolean)
        .join("")}</p>
      ${notes.length ? `<p class="station-note">${notes.join(" ")}</p>` : ""}
      <div class="band" id="${id}-readouts"></div>
      <div class="figs">${kinds.map(fig).join("")}</div>
    </section>`;
}

/** An embed's body: the station's section (only its one figure shows) and a credit line back to the site. A plot
 * page's: the section, the reading at the page's time, and the way to the station's own page. */
function embedHtml(d: StationData | undefined): string {
  if (!d) return `<p class="embed-credit">No station ${escHtml(EMBED_STATION)} on this page.</p>`;
  // A gauge's plots are in the Rivers view of the overview, under its name (at the page's time).
  const riverUrl = () => {
    const q = new URLSearchParams(location.search);
    q.set("view", "rivers");
    q.delete("depth");
    return `${PAGES?.base ?? ""}?${q}#${d.meta.id}`;
  };
  const every = `<a href="${isGauge(d.meta.id) ? riverUrl() : placeUrl(d.meta.id)}">${escHtml(d.meta.name)}: every plot</a>`;
  if (PLOT && !shows(d, EMBED!)) return `<p class="embed-credit">${escHtml(d.meta.name)} has no ${escHtml(PLOT.name.toLowerCase())} plot. ${every}</p>`;
  if (PLOT_PAGE)
    return `<p class="plot-reading" id="plot-reading" aria-live="polite"></p>` + sectionHtml(d) +
      `<p class="embed-credit">${every} &middot; tap or drag the plot to move the time &middot; provisional, not for navigation</p>`;
  // An embed links to the plot's own page, or for an embed by name, to the plot on the waterway's page.
  const link = PLOT
    ? `https://longhorizon.blue${location.pathname}?view=${VK}`
    : `https://longhorizon.blue/${CFG.id}/?view=${EMBED === "next48" ? "wind" : "temp"}#${d.meta.id}-${EMBED}`;
  return sectionHtml(d) +
    `<p class="embed-credit"><a href="${link}" target="_blank" rel="noopener">${escHtml(d.meta.name)} on longhorizon.blue</a> &middot; live, updated hourly &middot; provisional, not for navigation</p>`;
}

function readouts(d: StationData): void {
  if (d.kind === "virtual") {
    $(`${d.meta.id}-readouts`).innerHTML = virtualReadouts(AT ?? Date.now() / 1000);
    $(`${d.meta.id}-readouts`).classList.add("readouts-row");
    const status = document.getElementById("status"); // the column beside the map (not on a plot page)
    if (status) status.innerHTML = virtualSources(); // where each value comes from
    const note = document.querySelector(`#${d.meta.id} .station-note`);
    if (note) note.innerHTML = virtualIntro(d).note; // its shore and land words wait for the models
    return;
  }
  if (d.kind === "turbidity") {
    const t = d.turb!;
    $(`${d.meta.id}-readouts`).innerHTML = t.buoys
      .map((b) => {
        const o = t.last[b.id];
        const state = o ? obsState({ time: o.time } as LastObs) : "offline";
        const sus = t.suspect[b.id];
        const end = sus ? sus.lastValid() : NaN;
        const fouled = Number.isFinite(end) && sus!.at(end) === 1;
        const share = t.share30[b.id];
        const sub = [
          state === "offline" ? "no current reading" : fouled ? "likely fouled today" : "clean by the check",
          share != null ? `${Math.round(share * 100)}% of the last 30 days flagged` : "",
        ].filter(Boolean).join(" &middot; ");
        return `<div class="readout"><div class="num${fouled ? " faint" : ""}">${o?.turb_ntu != null && state !== "offline" ? o.turb_ntu.toFixed(1) : "--"}<small>NTU</small></div><span class="lab">${b.name}</span><span class="sub ${fouled ? "delayed" : state}">${sub}</span></div>`;
      })
      .join("");
    return;
  }
  const river = riverReadoutsHtml(d);
  if (river != null) {
    $(`${d.meta.id}-readouts`).innerHTML = river;
    return;
  }
  $(`${d.meta.id}-readouts`).innerHTML =
    stationReadouts(d).join("") +
    `<span class="band-actions"><button class="collect-btn" type="button" data-collect="${d.meta.id}-readouts" data-title="Readouts: ${d.meta.name}" data-kind="readout row" aria-pressed="false">+</button>` +
    `<button class="fig-info band-info" type="button" data-about="trends" aria-label="About the readouts' trends and %iles" title="About the trends and %iles">i</button></span>`;
  $(`${d.meta.id}-readouts`).classList.add("readouts-row");
}

const activeDepth = (d: StationData, key: Kind): string =>
  document.querySelector<HTMLButtonElement>(`#${d.meta.id} .tab[data-fig="${key}"][aria-pressed="true"]`)?.dataset.depth ?? d.depths[0];

/** Each plot's note from its last drawing ("<station>-<plot>"), shown at the top of the plot's (i). */
const PLOT_NOTES = new Map<string, string>();
/** A plot page's plot as last drawn: its window (each plot's holds the time bar's reach), and what it drew, for the
 * reading line. */
let PLOT_DRAWN: { x0: number; x1: number; b: Built } | null = null;

function drawInline(d: StationData, key: Kind): void {
  if (!shows(d, key)) return;
  let [x0, x1] = key === EMBED && inDeck() ? FIGS.next48.window(d) : FIGS[key].window(d);
  // A water plot page's time reaches 90 days back: its plot does too (the 7-day change and surface minus bottom show 60).
  if (key === EMBED && waterPlotPage()) x0 = Math.min(x0, d.now - 90 * DAY);
  const b = FIGS[key].build(d, activeDepth(d, key), x0, x1, false);
  if (PLOT_PAGE && key === EMBED) PLOT_DRAWN = { x0, x1, b };
  if (key === "sb") drawWindStrip(d, x0, x1);
  if (key === "vcur") drawTideStrip(d, x0, x1);
  if (key === "mfan") return drawMeterFan(d);
  if (key === "hilo") {
    drawLadder(d, x0, x1);
    // The flood levels and MHHW are labelled on the ladder itself; the legend keeps the marks that are not.
    $(`${d.meta.id}-${key}-legend`).innerHTML =
      `<span class="lg"><svg width="10" height="10" viewBox="-5 -5 10 10" aria-hidden="true"><circle r="3" fill="var(--bg)" stroke="var(--ink-mute)"/></svg>predicted</span>` +
      `<span class="lg"><svg width="10" height="10" viewBox="-5 -5 10 10" aria-hidden="true"><circle r="3.2" fill="var(--wp-gold)"/></svg>observed</span>` +
      `<span class="lg" title="More than 0.5 ft beyond the prediction"><svg width="18" height="6" aria-hidden="true"><line x1="0" x2="18" y1="3" y2="3" stroke="var(--wp-amber)" stroke-width="2"/></svg>0.5 ft or more off</span>`;
    return;
  }
  renderLines($(`${d.meta.id}-${key}`), tempOpts(b.opts, key === "chg" || key === "sb")); // in °C with m/s
  $(`${d.meta.id}-${key}-legend`).innerHTML = legendHtml(b);
  PLOT_NOTES.set(`${d.meta.id}-${key}`, b.note ?? "");
  if (key === "next48" && d.kind !== "virtual") {
    if (revisionsOn()) mountVintage(d, $(`${d.meta.id}-${key}`), x0, x1);
    else unmountRunSlider($(`${d.meta.id}-${key}`));
    mountRevisions(d, $(`${d.meta.id}-${key}`), x0, x1);
  }
  if (key === "next48") mountLongRange($(`${d.meta.id}-${key}`)); // a virtual buoy's runs are pieces of one file: no run slider
  if (key === "waves") {
    // As on the wind plot: the run slider (and its emphasized run) only while Revisions is on.
    if (revisionsOn()) mountNwpsVintage(d, $(`${d.meta.id}-${key}`), x0, x1);
    else unmountRunSlider($(`${d.meta.id}-${key}`));
    mountRevisions(d, $(`${d.meta.id}-${key}`), x0, x1, "waves");
    mountLongRange($(`${d.meta.id}-${key}`));
  }
}



/* ---------- Plots drawn as they near the screen ---------- */

/** Sections within about a screen of view (their plots draw at once), and the plots waiting in the others: a section's
 * waiting plots draw as it scrolls near. A page draws a few sections' plots at load rather than every one of them, and
 * again each time more data arrives. */
const NEAR = new Set<string>();
const WAITING = new Map<string, Set<Kind>>();
let sectionWatch: IntersectionObserver | null = null;
let sectionOf: (id: string) => StationData | undefined = () => undefined;

function drawWhenNear(d: StationData, key: Kind): void {
  if (EMBED || !sectionWatch || NEAR.has(d.meta.id)) return drawInline(d, key);
  let waiting = WAITING.get(d.meta.id);
  if (!waiting) WAITING.set(d.meta.id, (waiting = new Set()));
  waiting.add(key);
}

/** Watch the sections just written into the page (their plots wait until each comes near). */
function watchSections(byId: (id: string) => StationData | undefined): void {
  if (typeof IntersectionObserver === "undefined") return;
  sectionOf = byId;
  sectionWatch ??= new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const id = (e.target as HTMLElement).id;
        if (!e.isIntersecting) {
          NEAR.delete(id);
          continue;
        }
        NEAR.add(id);
        const waiting = WAITING.get(id);
        const d = waiting && sectionOf(id);
        WAITING.delete(id);
        if (d) waiting.forEach((k) => drawInline(d, k));
      }
    },
    { rootMargin: "800px 0px" },
  );
  sectionWatch.disconnect();
  NEAR.clear();
  WAITING.clear();
  document.querySelectorAll<HTMLElement>("#stations section.station[id]").forEach((s) => sectionWatch!.observe(s));
}

const isRiver = (d: StationData) => d.kind === "rivers" || d.kind === "river";


const aboutNoun = (d: StationData) =>
  d.kind === "rivers" ? "these gauges" : d.kind === "river" ? "this gauge" : d.kind === "turbidity" ? "these sensors" : d.kind === "buoy" ? "this buoy" : d.kind === "meter" ? "this current meter" : d.kind === "prediction" ? "this prediction point" : "this station";

/** A quiet station needs a last reading to date its status from. */
const isQuiet = (d: StationData) => (d.kind === "buoy" || d.kind === "shore") && stationState(d) === "offline" && Number.isFinite(A.lastSeen(d));

/** The one-line statuses shown under a section's heading: gaps in the data only. */
function statusLines(d: StationData): string[] {
  const g = d.gauge;
  return [
    g?.discontinued ? `No flow published since ${fmtDate.format(new Date(`${g.discontinued}T12:00:00Z`))}.` : "",
    isQuiet(d) ? `No reading since ${fmtDate.format(new Date(A.lastSeen(d) * 1000))}.` : "",
    !isRiver(d) && !d.live && d.meta.outage_note ? "Not published on the data server; the record shown is our saved copy." : "",
    d.kind === "shore" && isWater(VK) && VK !== "temp" ? `Water temperature only; ${V().label.toLowerCase()} comes from the buoys.` : "",
  ].filter(Boolean);
}





function about(meta: Meta): void {
  $("about-method").innerHTML =
    `Below are the datasets behind each series and the quality checks applied to them. For how the page works and ` +
    `where its data come from, see the <a href="/about/">About</a> page; for the science behind it, the ` +
    `<a href="/docs/references/">references</a> page.`;
  const src = meta.stations
    .flatMap((st) =>
      st.series.map((s: MetaSeries) => {
        const parts = s.sources.map((x) =>
          x.kind === "archive"
            ? `<code>${x.dataset}</code> ${x.first_obs?.slice(0, 10)} to ${x.last_obs?.slice(0, 10)} (${x.note ?? "kept from our own saved download"})`
            : x.published === false
              ? `<code>${x.dataset}</code> (not published on the server now; checked hourly)`
              : `<code>${x.dataset}</code> from ${x.first_obs?.slice(0, 10) ?? "--"}`,
        );
        return `${st.name} ${s.label.toLowerCase()} (sensor depth ${s.depth_m.join(" and ")} m): ${parts.join("; then ")}.`;
      }),
    )
    .join(" ");
  $("about-sources").innerHTML = `Sources: ${src}`;
}


/* ---------- Main ---------- */

/** Units (kt, mph, m/s; waves in ft and temperature in °F, or m and °C with m/s): knots by default; the choice is remembered in this browser only. */
function wireUnits(redraw: () => void): void {
  const buttons = document.querySelectorAll<HTMLButtonElement>(".unit-switch [data-unit]");
  const mark = () => buttons.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.unit === WU)));
  mark();
  buttons.forEach((b) =>
    b.addEventListener("click", () => {
      setUnit(b.dataset.unit);
      mark();
      redraw();
      void syncField(); // the currents key follows the unit
    }),
  );
}

/**
 * Keep the reader's place across a re-render of the station sections. Sections change height when the
 * variable changes (shore stations drop their salinity and oxygen charts, notes come and go), so without this
 * the page would slide under the reader. The anchor is what the reader is looking at: a station heading in the
 * top third of the screen (they have just gone to that station), otherwise the chart nearest the middle. It
 * ends up exactly where it was; if a chart is gone after the change, its station's heading is used instead.
 *
 * The place is taken once and kept until the reader scrolls, so switching back and forth (temperature to
 * oxygen and back) always returns to the same spot, even when the first switch removed the chart.
 */
let place: { id: string; y: number }[] | null = null;
let placedAt = NaN; // scroll position after our own correction, to tell it from the reader's scrolling

function takePlace(): { id: string; y: number }[] | null {
  const h = window.innerHeight;
  // A reader at the overview (the map and table fill the top half of the screen) stays put: anchoring to a chart
  // peeking in at the bottom would scroll the masthead away when the map changes height between views.
  const overview = document.querySelector<HTMLElement>(".overview");
  if (overview && overview.getBoundingClientRect().bottom > h / 2) return null;
  const heads = [...document.querySelectorAll<HTMLElement>("#stations .station")].filter((el) => {
    const t = el.getBoundingClientRect().top;
    return t >= 0 && t < h / 3;
  });
  const plots = [...document.querySelectorAll<HTMLElement>("#stations .plot")].filter((el) => {
    const b = el.getBoundingClientRect();
    return b.bottom > 0 && b.top < h;
  });
  if (!heads.length && !plots.length) return null; // the stations are off screen: nothing above the reader moves
  const dist = (el: HTMLElement) => {
    const b = el.getBoundingClientRect();
    return Math.abs((b.top + b.bottom) / 2 - h / 2);
  };
  const anchor = heads[0] ?? plots.reduce((a, b) => (dist(b) < dist(a) ? b : a));
  return [anchor, anchor.closest<HTMLElement>(".station")]
    .filter((el): el is HTMLElement => !!el?.id)
    .map((el) => ({ id: el.id, y: el.getBoundingClientRect().top }));
}

function keepPlace(render: () => void): void {
  if (!place || Math.abs(window.scrollY - placedAt) > 2) place = takePlace();
  render();
  if (!place) return;
  for (const m of place) {
    const el = document.getElementById(m.id);
    if (el) {
      window.scrollBy(0, el.getBoundingClientRect().top - m.y);
      break;
    }
  }
  placedAt = window.scrollY;
}

/** Gauge pins for the Rivers view's map. */

/** The map follows the view: basins and gauges in Rivers, the Sound otherwise; and the view's surface field. */
async function syncMap(): Promise<void> {
  if (EMBED) return; // an embed draws no map
  syncDiagram();
  try {
    (await import("../map")).setRiverMode(VK === "rivers", VK === "rivers" ? gaugePins(riverSecs()) : []);
  } catch {
    /* map not loaded */
  }
  void syncField();
}

/* ---------- Surface fields on the map ---------- */

const FIELD_CHOICES: { kind: FieldKind | "none"; label: string }[] = [
  { kind: "none", label: "No layer" },
  { kind: "comfort", label: "Comfort index" },
  { kind: "sst", label: "Sea surface temperature" },
  { kind: "chl", label: "Chlorophyll-a" },
  { kind: "kd490", label: "Water clarity (Kd490)" },
  { kind: "currents", label: "Surface currents (model)" },
  { kind: "radar", label: "Surface currents (HF radar, measured)" },
  { kind: "wind", label: "Wind (HRRR)" },
  { kind: "waves", label: "Waves (model)" },
];
/** Whether the waterway publishes a layer ("none" always), and a view's default layer: its own where published, else
 * the first it offers that is. */
const published = (k: FieldKind | "none"): boolean => k === "none" || CFG.fields.layers.includes(k);
const viewDef = (k: VarKey): FieldKind | "none" =>
  published(VIEW_LAYERS[k].def) ? VIEW_LAYERS[k].def : VIEW_LAYERS[k].offer.find(published) ?? "none";
/** The views that are the map alone: no status column or station list. */
const MAP_VIEWS: VarKey[] = ["currents", "waves", "comfort"];
/** The map layers each view offers, and the one it opens with; the others sit under "More layers". */
const VIEW_LAYERS: Record<VarKey, { offer: FieldKind[]; def: FieldKind | "none"; overlay?: boolean }> = {
  temp: { offer: ["sst"], def: "sst" },
  salinity: { offer: ["chl"], def: "none" },
  oxygen: { offer: ["chl"], def: "chl" },
  turbidity: { offer: ["kd490", "chl"], def: "kd490" },
  wind: { offer: ["waves", "wind", "currents", "radar"], def: "waves", overlay: true }, // wave crests under wind lines; the wind-against-tide overlay
  currents: { offer: ["currents", "radar"], def: "currents", overlay: true }, // the map is the view; wind against tide on offer
  waves: { offer: ["waves", "wind", "currents"], def: "waves", overlay: true }, // the map is the view, as Currents
  comfort: { offer: ["comfort"], def: "comfort", overlay: true }, // the map is the view, with both overlays on offer
  tides: { offer: [], def: "none" },
  rivers: { offer: [], def: "none" },
  bottom: { offer: [], def: "none" }, // the Bottom view draws its own dots (waterway/fleet-view.ts)
  meters: { offer: [], def: "none" }, // the Current meters view draws its own dots (waterway/meters-view.ts)
};
// A linked layer wins on load; otherwise the view's default. A layer picked by hand lasts until the view changes.
let fieldPick: FieldKind | "none" = "none";
/** Overlays on the map's field (Wind & waves only), on by link ("ov=wat,haz") or picked in the layer menu: wind
 * against tide, and the discomfort zones (comfort index 3 and up) for the reader's boat. */
const LINK_OV = (LINK.get("ov") ?? "").split(",");
let overlayWat = LINK_OV.includes("wat") || LINK.get("layer") === "wat";
let overlayHaz = LINK_OV.includes("dz");
/** A linked time, as epoch seconds: an hour in UTC ("20260914T1400Z", what the page writes), or from an older link,
 * hours or days from now ("-6h", "+12h", "-30d"), applied once the time bar has the scale it belongs to (an hour in
 * UTC: either). A time older than the time bar's reach opens a date window around it. */
let pendingOffset: { at: number; scale: "hours" | "days" | "any" } | null = (() => {
  const v = (LINK.get("t") ?? "").replace(/^ /, "+"); // a "+" in a query string reads as a space
  const m = /^([+-]?\d+)([hd])$/.exec(v);
  if (m) return { at: Math.round(Date.now() / 3.6e6) * 3600 + Number(m[1]) * (m[2] === "d" ? 24 : 1) * 3600, scale: m[2] === "d" ? "days" : "hours" };
  const a = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)?Z$/.exec(v);
  if (!a) return null;
  const at = Date.UTC(+a[1], +a[2] - 1, +a[3], +a[4], +(a[5] ?? 0)) / 1000;
  return Number.isFinite(at) ? { at, scale: "any" } : null;
})();

/** How the currents and waves layers draw, as fields.ts last announced it (lhzn-flow): "flow=arrows" or "anim=0",
 * and for waves "wshade=height" and "wl=0" (no wind lines); "lines=smooth"; "raw=1" for readouts
 * at the model's nearest hour; "cells=1" for the cells' edges. */
let flowLink: [string, string][] = [
  ...(LINK.get("flow") === "arrows" ? [["flow", "arrows"]] : LINK.get("anim") === "0" ? [["anim", "0"]] : []),
  ...(LINK.get("wshade") === "height" ? [["wshade", "height"]] : []),
  ...(LINK.get("wl") === "0" ? [["wl", "0"]] : []),
  ...(LINK.get("lines") === "smooth" ? [["lines", "smooth"]] : []),
  ...(LINK.get("raw") === "1" ? [["raw", "1"]] : []),
  ...(LINK.get("cells") === "1" ? [["cells", "1"]] : []),
] as [string, string][];
/** The waves layer's model: NWPS, or NECOFS on its mesh nodes; the waterway's first unless a link names one ("wm"). */
let waveModel: "nwps" | "necofs" = LINK.get("wm") === "necofs" ? "necofs" : "nwps";
document.addEventListener("lhzn-flow", (e) => {
  flowLink = (e as CustomEvent<[string, string][]>).detail;
  syncUrl(true);
});

/** An email to the page's address asking for a day a source does not hold (a map layer's, or a model's runs). */
function requestMail(day: string, what: string): string {
  const subject = `Request: ${what}, ${CFG.name}, ${day}`;
  const body = `Please archive ${what} for ${day} on the ${CFG.name} page, if its source still holds it.\n\n${linkUrl()}\n`;
  return `mailto:${CFG.collect.mailTo}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}
setRunRequest(requestMail);

/** The Current meters view's part of the link before its module has loaded: the link's own, and the meter its path
 * names. */
function linkedMeters(): [string, string][] {
  const out = ["months", "meter", "full", "window", "span"].flatMap((k): [string, string][] => (LINK.get(k) ? [[k, LINK.get(k)!]] : []));
  if (!METER_PATH) return out;
  return [...out.filter(([k]) => k !== "meter" && k !== "full"), ["meter", METER_PATH], ["full", "1"]];
}

/** The page's address for what is on screen: view, map layer, time, and optionally a plot ("WLIS-col"). */
function linkUrl(plot?: string): string {
  const p = new URLSearchParams();
  p.set("view", VK); // always: a visitor's remembered view would otherwise win
  if (fieldPick !== "none" && !EMBED) p.set("layer", fieldPick); // a plot page or an embed has no map
  const ovs = VIEW_LAYERS[VK].overlay ? [overlayWat && "wat", overlayHaz && "dz"].filter(Boolean) : [];
  if (ovs.length && !EMBED) p.set("ov", ovs.join(","));
  if (mapLink && !EMBED && !PLOT_PAGE) p.set("map", formatMapView(mapLink));
  if ((fieldPick === "currents" || fieldPick === "radar" || fieldPick === "waves" || fieldPick === "wind") && !EMBED) for (const [k, v] of flowLink) p.set(k, v);
  if (fieldPick === "waves" && waveModel !== CFG.fields.waves.models[0] && !EMBED) p.set("wm", waveModel);
  const lt = timelineModule?.linkTime(); // the hour in UTC, so the link does not drift with the clock
  if (lt) p.set("t", lt);
  if (PLOT_PAGE && PLOT_DEPTH) p.set("depth", PLOT_DEPTH.toLowerCase()); // a plot page's depth tab
  if (VK === "bottom") for (const [k, v] of FLEET?.linkParams() ?? []) p.set(k, v); // the Bottom view's mode and window
  // The coverage strip's months and the open station; the link's own until the view's module has read them.
  if (VK === "meters")
    for (const [k, v] of METERS ? METERS.linkParams() : linkedMeters()) p.set(k, v);
  // A meter in the full station view has its own address (<base>meters/<id>/), which names the view; any other state
  // of the page is at the page's own.
  let path = location.pathname;
  if (PAGES && VK === "meters" && p.get("full") === "1" && p.get("meter")) {
    path = `${PAGES.base}meters/${p.get("meter")!.toLowerCase()}/`;
    for (const k of ["view", "meter", "full"]) p.delete(k);
  } else if (PAGES && METER_PATH !== null) path = PAGES.base;
  // A link to one plot ("WLIS-yoy") keeps the depth its tabs show, where that is not the first.
  const [, pid, pkey] = /^([A-Z0-9]+)-([a-z0-9]+)$/.exec(plot ?? "") ?? [];
  const pd = !PLOT_PAGE && pid && FIGS[pkey as Kind]?.depthTabs ? STATIONS.find((s) => s.meta.id === pid) : undefined;
  if (pd && activeDepth(pd, pkey as Kind) !== pd.depths[0]) p.set("depth", activeDepth(pd, pkey as Kind).toLowerCase());
  // A plot page or an embed: the run a reader fixed (its UTC hour, "2026102811"), and that it is an embed.
  const run = EMBED ? chosenRun(EMBED_STATION) : null;
  if (run != null) p.set("run", new Date(run * 1000).toISOString().slice(0, 13).replace(/\D/g, ""));
  if (EMBED && LINK.get("embed")) p.set("embed", LINK.get("embed")!);
  const q = p.toString().replace(/%2C/g, ","); // commas read better in a link
  return `${location.origin}${path}${q ? `?${q}` : ""}${plot ? `#${plot}` : ""}`;
}

/** Keep the address bar current (no history entries), so it can be shared as it stands. A plot anchor is dropped
 * once the view changes under it. */
function syncUrl(keepHash = false): void {
  const hash = keepHash ? location.hash.slice(1) : "";
  history.replaceState(null, "", linkUrl(hash || undefined));
}

let timelineModule: typeof import("../timeline") | null = null;

/** Apply a linked time once the time bar is on the scale the link was made in. */
function applyPendingOffset(scale: "hours" | "days"): void {
  if (!pendingOffset || !timelineModule || (pendingOffset.scale !== "any" && pendingOffset.scale !== scale)) return;
  timelineModule.goTo(pendingOffset.at);
  pendingOffset = null;
}

/** A click on a row of the status table goes to its station, except in Wind and Tides, where a row picks the station
 * for the outlook under the table (its name still goes to the station). */
function statusRowAnchor(e: MouseEvent): string | null {
  if (VK === "wind" || VK === "tides") return null;
  const a = (e.target as HTMLElement).closest(".status-grid tbody tr")?.querySelector<HTMLAnchorElement>('th a[href^="#"]');
  return a ? decodeURIComponent(a.getAttribute("href")!.slice(1)) : null;
}
let mapWide = false;
try {
  mapWide = localStorage.getItem("lhzn-blue-map-wide") === "1";
} catch {
  /* private mode: the normal map */
}
const FRAME_SPAN: Record<FieldKind | "none", [number, number]> = { none: [0, 0], comfort: [0, 1], currents: [0, 2], radar: [0, 1], wind: [0, 1], waves: [0, 1], wat: [0, 2], sst: [24, 0], chl: [7 * 24, 0], kd490: [7 * 24, 0] };
const fieldCache = new Map<FieldKind, Promise<FieldData>>();

/** Comfort on the map: the models it reads (the NECOFS current only for kayaks), each from its own cache, as one
 * payload object per set so a redraw for the same set keeps the open readout. */
const comfortCache = new Map<string, Promise<FieldData>>();

/** HRRR's 2 m air temperature (F) at the forecast stations, for the kayak's 120 rule in the comfort index; undefined if
 * the forecast does not load (the rule then falls back to the water alone). */
async function airSource(): Promise<import("../fields").PointSources["air"]> {
  if (!FCST) await loadForecast().catch(() => undefined);
  if (!FCST) return undefined;
  const places = STATIONS.filter((d) => FCST!.runs[d.meta.id]?.length).map((d) => ({ id: d.meta.id, lat: d.meta.lat, lon: d.meta.lon }));
  return places.length ? { places, at: (id, t) => forecastAt(id, t)?.air ?? NaN } : undefined;
}

function comfortData(): Promise<FieldData> {
  const key = BOAT === "kayak" ? "kayak" : "boat";
  if (!comfortCache.has(key)) {
    const ok = <T,>(r: PromiseSettledResult<T>) => (r.status === "fulfilled" ? r.value : undefined);
    comfortCache.set(
      key,
      Promise.allSettled([fieldData("wind"), fieldData("waves"), fieldData("wat"), fieldData("sst"), key === "kayak" ? fieldData("currents") : Promise.resolve({} as FieldData)]).then(async ([w, v, t, s, c]) => {
        const cur = ok(c);
        if (!ok(w)?.wind || !ok(v)?.wind) {
          comfortCache.delete(key); // try again next time
          throw new Error("comfort: wind or waves did not load");
        }
        return { comfort: { wind: ok(w)?.wind, waves: ok(v)?.wind, wat: ok(t)?.wat, sst: ok(s)?.raster, currents: cur?.mesh && cur.currents ? { mesh: cur.mesh, currents: cur.currents } : undefined, air: key === "kayak" ? await airSource() : undefined } };
      }),
    );
  }
  return comfortCache.get(key)!;
}

function fieldData(kind: FieldKind): Promise<FieldData> {
  if (kind === "comfort") return comfortData();
  // A layer the waterway does not publish (wind against tide without an NWPS grid, SST on the shelf) is never asked
  // for; comfort and the click readout go without it.
  if (!CFG.fields.layers.includes(kind)) return Promise.reject(new Error(`no ${kind} layer`));
  if (!fieldCache.has(kind)) {
    const load: Promise<FieldData> =
      CFG.fields.source === "shelf" && (kind === "currents" || kind === "wind" || kind === "waves" || kind === "sst")
        ? shelfFieldData(kind)
        : kind === "wat"
        ? getJson<FieldData["wat"]>(`${DATA}/fields/wind-against-tide.json`).then((wat) => ({ wat }))
        : kind === "radar"
        ? getJson<FieldData["radar"]>(`${DATA}/fields/hfradar.json`).then((radar) => ({ radar }))
        : kind === "currents"
        ? Promise.all([getJson<FieldData["mesh"]>(`${DATA}/fields/currents-mesh.json`), import("../fields").then((f) => f.loadCurrents(`${DATA}/fields/`))]).then(([mesh, currents]) => ({ mesh, currents }))
        : kind === "waves" && !CFG.fields.waves.models.includes("nwps")
          ? necofsWavesData()
        : kind === "wind" || kind === "waves"
          ? nearThenWhole(kind)
          : getJson<FieldData["raster"]>(`${DATA}/fields/${kind}.json`).then((raster) => ({ raster }));
    fieldCache.set(kind, load.catch((err) => {
      fieldCache.delete(kind); // try again next time
      throw err;
    }));
  }
  return fieldCache.get(kind)!;
}

/** The Northeast Shelf's currents, wind and waves, from the shelf tile store on each model's own cells
 * (waterway/shelf-fields.ts). */
async function shelfFieldData(kind: "currents" | "wind" | "waves" | "sst"): Promise<FieldData> {
  const [s, f] = await Promise.all([import("./shelf-fields"), import("../fields")]);
  if (kind === "currents") return s.shelfCurrents();
  if (kind === "sst") return { raster: await s.shelfSst() };
  const w = await (kind === "waves" ? s.shelfWaves() : s.shelfWind());
  return { wind: f.decodedWindField(w.mesh, w.frames, w.meta, kind === "waves" ? "gfswave" : "gfs") };
}

/** Wind and waves hold every forecast hour (over 0.7 MB each on the wire). The small file of the hours around now
 * draws the first view; the whole file loads alongside it, then replaces it and the map redraws with every hour. The
 * small file is passed over when it does not reach the current hour (a job that has not run), or fails to load. */
function nearThenWhole(kind: "wind" | "waves"): Promise<FieldData> {
  const name = kind === "wind" ? "hrrr-wind" : "nwps-waves";
  const whole = getJson<FieldData["wind"]>(`${DATA}/fields/${name}.json`).then((wind): FieldData => ({ wind }));
  const now = Date.now() / 1000;
  const covers = (w: FieldData["wind"]) => !!w?.frames.some((f) => Math.abs(Date.parse(f.valid_time) / 1000 - now) <= 3600);
  let drewNear = false;
  const near = getJson<FieldData["wind"]>(`${DATA}/fields/${name}-near.json`)
    .then((wind): FieldData | Promise<FieldData> => {
      if (!covers(wind)) return whole;
      drewNear = true;
      return { wind };
    })
    .catch(() => whole);
  void whole.then(
    (d) => {
      if (!drewNear) return;
      fieldCache.set(kind, Promise.resolve(d));
      comfortCache.clear();
      void syncField();
    },
    () => undefined,
  );
  return Promise.race([near, whole]);
}

/** The map layer the page opens on, asked for before the map is drawn (alongside the shore and airport files). */
function prefetchField(): void {
  if (EMBED) return;
  if (overlayWat && VIEW_LAYERS[VK].overlay) void fieldData("wat").catch(() => undefined);
  if (fieldPick !== "none") void fieldData(fieldPick).catch(() => undefined);
}

/** One UTC day of NWPS or NECOFS waves from the tile store (the jobs' waves_days.py). */
const TILES = import.meta.env.DEV ? "/tiles/" : "https://tiles.lhzn.blue/";
function waveDayData(day: string, model: "nwps" | "necofs"): Promise<import("../fields").WaveDay> {
  return fetch(`${TILES}waves/${model}/${day.replace(/-/g, "")}.json`).then(async (r) => {
    if (!r.ok) throw new Error(`waves day ${day}: HTTP ${r.status}`);
    const doc = await r.json();
    if (model !== "necofs") return doc as import("../fields").WaveDay;
    const f = await import("../fields");
    return { ...doc, frames: f.necofsWaveFrames(doc.frames, doc.encoding) } as import("../fields").WaveDay;
  });
}

/** NECOFS's waves for the map, from the models page's file (v1/fields/wave-grids.json: every 3 hours of its newest
 * run, on its mesh nodes), drawn when the key's NWPS | NECOFS switch says so. */
let necofsWavesLoad: Promise<FieldData> | null = null;
function necofsWavesData(): Promise<FieldData> {
  necofsWavesLoad ??= Promise.all([getJson<import("../fields").NecofsWavesDoc>(`${DATA}/fields/${CFG.fields.waves.necofsFile}`), import("../fields")]).then(
    ([doc, f]) => ({ wind: f.necofsWavesFromDoc(doc) }),
  );
  necofsWavesLoad.catch(() => {
    necofsWavesLoad = null; // try again next time
  });
  return necofsWavesLoad;
}

/** One UTC day of HRRR wind before hrrr-wind.json, from the tile store (the jobs' hrrr_grid.publish_days). */
function windDayData(day: string): Promise<import("../fields").WindHistory> {
  return fetch(`${TILES}hrrr-wind/${CFG.id}/${day.replace(/-/g, "")}.json`).then((r) =>
    r.ok ? (r.json() as Promise<import("../fields").WindHistory>) : Promise.reject(new Error(`wind day ${day}: HTTP ${r.status}`)),
  );
}

/** The 90-day history behind a satellite layer, loaded after the layer shows (null when it is not published). */
const historyCache = new Map<FieldKind, Promise<RasterHistory | null>>();
function historyData(kind: FieldKind): Promise<RasterHistory | null> {
  if (CFG.fields.source === "shelf" && kind !== "sst") return Promise.resolve(null);
  if (CFG.fields.source === "shelf" && !historyCache.has(kind)) {
    historyCache.set(
      kind,
      import("./shelf-fields")
        .then((s) => s.shelfSstHistory())
        .catch((err) => {
          console.error(err);
          historyCache.delete(kind);
          return null;
        }),
    );
  }
  if (!historyCache.has(kind)) {
    historyCache.set(
      kind,
      fetch(`${DATA}/fields/${kind}-90d.bin`)
        .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`${kind} history: HTTP ${r.status}`))))
        .then(async (buf) => (await import("../fields")).decodeHistory(buf))
        .catch((err) => {
          console.error(err);
          historyCache.delete(kind); // try again next time
          return null;
        }),
    );
  }
  return historyCache.get(kind)!;
}

function applyWide(): void {
  document.documentElement.dataset.view = VK; // styles by view (site.css: the Bottom view's buoys)
  document.querySelector(".overview")?.classList.toggle("map-wide", mapWide);
  // The Currents and Waves views are the map: no status column or station list, the map as tall as the window allows.
  // The box changes height, so the map is fitted to the waterway again (a station's page keeps its own place).
  const main = document.querySelector("main");
  const only = MAP_VIEWS.includes(VK);
  if (main && main.classList.contains("map-only") !== only) {
    main.classList.toggle("map-only", only);
    if (!STATION_ID && !VIRTUAL) void import("../map").then(async (m) => {
      m.refitMap();
      if (!mapLink) await m.focusOn(null, true); // a view the reader chose or a link named stays
    });
  }
}

async function syncField(): Promise<void> {
  if (EMBED) return;
  applyWide();
  // Wind against tide: over the chosen field, or on its own when no field is chosen.
  let ov: FieldData["wat"];
  if (overlayWat && VIEW_LAYERS[VK].overlay) {
    try {
      ov = (await fieldData("wat")).wat;
    } catch (err) {
      console.error(err);
    }
  }
  const kind: FieldKind | "none" = fieldPick === "none" && ov ? "wat" : fieldPick;
  let hz: FieldData["comfort"];
  if (overlayHaz && VIEW_LAYERS[VK].overlay && kind !== "wat" && kind !== "none") {
    try {
      hz = (await fieldData("comfort")).comfort;
    } catch (err) {
      console.error(err);
    }
  }
  let payload: FieldData = {};
  if (kind !== "none") {
    try {
      const base = kind === "waves" && waveModel === "necofs"
        ? necofsWavesData().catch((err) => {
            console.error(err); // NWPS in its place
            return fieldData(kind);
          })
        : kind === "wat" ? null : fieldData(kind);
      payload = kind === "wat" ? { wat: ov } : { ...(await base), overlay: ov, hazard: hz };
    } catch (err) {
      console.error(err);
    }
  }
  const shown = kind !== "none" && (payload.raster || payload.currents || payload.radar || payload.wind || payload.wat || payload.comfort) ? kind : null;
  // The time bar: days for a satellite layer once its history is in, hours otherwise.
  const tl = await import("../timeline");
  tl.setHoursBack(hoursBack());
  if (shown !== "sst" && shown !== "chl" && shown !== "kd490") tl.setScale("hours");
  // The span each frame covers, shaded on the time bar: a 2h model step, a day of SST, a 7-day composite.
  tl.setFrame(...FRAME_SPAN[shown ?? "none"]);
  void syncPhase(tl.position().scale === "hours");
  try {
    const fields = await import("../fields");
    void fields.showField(shown, payload, fieldControls());
    if (shown === "sst" || shown === "chl" || shown === "kd490") {
      const history = await historyData(shown);
      if (history && fieldPick === shown) {
        tl.setScale("days");
        applyPendingOffset("days");
        void fields.showField(shown, { ...payload, history }, fieldControls());
      }
    }
  } catch (err) {
    console.error(err);
  }
}

function fieldControls(): import("../fields").FieldControls {
  return {
    choices: (() => {
      const offer = VIEW_LAYERS[VK].offer.filter(published);
      const ordered = [FIELD_CHOICES[0], ...offer.map((k) => FIELD_CHOICES.find((c) => c.kind === k)!)];
      const named = (c: (typeof FIELD_CHOICES)[number]) => (c.kind !== "none" && CFG.fields.labels?.[c.kind] ? { ...c, label: CFG.fields.labels[c.kind]! } : c);
      return [...ordered.map(named), ...FIELD_CHOICES.filter((c) => !ordered.includes(c) && published(c.kind)).map((c) => ({ ...named(c), more: true }))];
    })(),
    chosen: fieldPick,
    boat: published("comfort") ? BOAT : undefined, // the comfort line in a click's readout, where the waterway publishes comfort
    pointPage: PAGES && CFG.virtual ? (lng, lat) => virtualPath(PAGES!.base, lat, lng) : undefined,
    // Wind & waves: a click reads wind, waves and wind against tide at its point, whatever layer shows.
    point: VIEW_LAYERS[VK].overlay
      ? async () => {
          const [w, v, c, t, s, z] = await Promise.allSettled([fieldData("wind"), fieldData("waves"), fieldData("currents"), fieldData("wat"), fieldData("sst"), CFG.zonesUrl ? getJson<NonNullable<import("../fields").PointSources["zones"]>>(CFG.zonesUrl) : Promise.reject(new Error("no zones file"))]);
          const ok = <T,>(r: PromiseSettledResult<T>) => (r.status === "fulfilled" ? r.value : undefined);
          const cur = ok(c);
          return { wind: ok(w)?.wind, waves: ok(v)?.wind, currents: cur?.mesh && cur.currents ? { mesh: cur.mesh, currents: cur.currents } : undefined, wat: ok(t)?.wat, sst: ok(s)?.raster, zones: ok(z), air: await airSource() };
        }
      : undefined,
    windDay: VIEW_LAYERS[VK].overlay && CFG.fields.windDays ? windDayData : undefined,
    waveDay: VIEW_LAYERS[VK].overlay ? waveDayData : undefined,
    requestDay: requestMail,
    setWaveModel: VIEW_LAYERS[VK].overlay && CFG.fields.waves.models.length > 1
      ? (m) => {
          waveModel = m;
          void syncField();
          syncUrl(true);
        }
      : undefined,
    // The wave buoys' measurements for the gold rings on the waves layer, and each buoy's Waves plot.
    measuredWaves: () =>
      STATIONS.filter((d) => d.kind === "buoy" && d.waves?.hs).map((d) => ({
        id: d.meta.id, name: d.meta.name, lon: d.meta.lon, lat: d.meta.lat, hs: d.waves!.hs, tp: d.waves!.tp,
        last: lastWave(d.meta.id), href: PAGES ? `${placePath(d.meta.id)}?view=wind#${d.meta.id}-waves` : `#${d.meta.id}-waves`,
      })),
    // HRRR wind for the light streamlines over the wave crests, loaded when they are turned on.
    windField: async () => (await fieldData("wind").catch(() => ({}) as import("../fields").FieldData)).wind,
    overlays: VIEW_LAYERS[VK].overlay
      ? [
          {
            key: "wat",
            label: "Wind against tide",
            on: overlayWat,
            onToggle: (on: boolean) => {
              overlayWat = on;
              void syncField();
              syncUrl(true);
            },
          },
          {
            key: "dz",
            label: "Discomfort zones",
            on: overlayHaz,
            onToggle: (on: boolean) => {
              overlayHaz = on;
              void syncField();
              syncUrl(true);
            },
          },
        ].filter((o) => published(o.key === "wat" ? "wat" : "comfort")) // offered where the waterway publishes them
      : undefined,
    onPick: (k) => {
      fieldPick = k;
      void syncField();
      syncUrl(true);
    },
    wide: mapWide,
    speed: currentSpeed(),
    onWide: (w) => {
      mapWide = w;
      try {
        localStorage.setItem("lhzn-blue-map-wide", w ? "1" : "0");
      } catch {
        /* private mode */
      }
      void syncField();
    },
  };
}

/** Pointing at a river in the table (mouse or keyboard) highlights its basin on the map (the map does not move). */


/** The Water switch (temperature, salinity, oxygen): temperature by default; remembered in this browser only.
 * A variable's history loads on first use; the button dims while it loads and the page keeps working. */
function wireWater(live: Live, stations: StationData[], rebuild: () => void): void {
  const buttons = document.querySelectorAll<HTMLButtonElement>(".var-switch [data-var]");
  // On a phone the switch is a drop-down under one button that names the current view.
  const menu = $("view-menu");
  const setOpen = dropDown(menu, $("var-switch"));
  const mark = () => {
    buttons.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.var === VK)));
    menu.querySelector(".vm-current")!.textContent = [...buttons].find((b) => b.dataset.var === VK)?.textContent ?? "";
  };
  mark();
  buttons.forEach((b) => b.addEventListener("click", () => setOpen(false)));
  buttons.forEach((b) =>
    b.addEventListener("click", async () => {
      const k = b.dataset.var as VarKey;
      if (k === VK) return;
      b.classList.add("loading");
      try {
        await A.ensureVar(k, live, stations, addSources);
      } catch (err) {
        console.error(err);
        b.title = "Could not load this variable; please try again shortly.";
        return;
      } finally {
        b.classList.remove("loading");
      }
      VK = k;
      fieldPick = viewDef(VK); // a new view opens with its own layer
      try {
        localStorage.setItem("lhzn-blue-water-var", VK);
      } catch {
        /* private mode: the choice lasts for this page only */
      }
      mark();
      rebuild();
      if (PLOT_PAGE) plotReading();
      syncUrl();
    }),
  );
}




function wireTheme(redraw: () => void): void {
  const btn = $("theme-toggle");
  // A moon in the light theme (switch to night), a sun in the dark one (switch to day).
  const MOON = `<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path d="M13.5 10.2A6 6 0 0 1 5.8 2.5a6 6 0 1 0 7.7 7.7z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>`;
  const SUN = `<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><circle cx="8" cy="8" r="3" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M8 1.2v1.6M8 13.2v1.6M1.2 8h1.6M13.2 8h1.6M3.2 3.2l1.1 1.1M11.7 11.7l1.1 1.1M3.2 12.8l1.1-1.1M11.7 4.3l1.1-1.1" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>`;
  const label = () => {
    const light = currentTheme() === "light";
    btn.innerHTML = light ? MOON : SUN;
    btn.title = light ? "Dark theme" : "Light theme";
    document.querySelector<HTMLElement>('[data-more="theme"]')!.textContent = light ? "Dark theme" : "Light theme";
    btn.setAttribute("aria-pressed", String(light));
    btn.setAttribute("aria-label", light ? "Switch to the dark theme" : "Switch to the light theme");
  };
  label();
  btn.addEventListener("click", async () => {
    const next: Theme = currentTheme() === "light" ? "dark" : "light";
    if (next === "light") document.documentElement.dataset.theme = "light";
    else delete document.documentElement.dataset.theme;
    try {
      localStorage.setItem("lhzn-blue-theme", next);
    } catch {
      /* private mode: the choice lasts for this page only */
    }
    P = PALETTES[next];
    label();
    redraw();
    try {
      (await import("../map")).setMapTheme(next);
    } catch {
      /* map not loaded */
    }
  });
}

/** The USGS tidal gauges (usgs-tidal.json): level in ft above MLLW, water quality, our fitted predictions. */


/** A variable's sources, as the adapter loads it, join the notes under About. */
const addSources = (html: string) => $("about-sources").insertAdjacentHTML("beforeend", html);

/** The engine's cells, readouts and figures (waterway/) read the page's view, colours and models through these. */

async function main(): Promise<void> {
  P = PALETTES[currentTheme()];
  const extras = A.startExtras?.(); // the stations that join after the buoys, loading alongside them
  if (isWater(VK)) A.wantShoreHistory?.(); // a water view opens with the shore stations' records loading from the start
  // The files the first draw waits for (the view's own, or for Tides the predictions) load alongside the buoys' files.
  A.prefetchVar?.(VK);
  if (VK === "tides") void loadTides();
  try {
    const { meta, live, stations } = await A.load();
    STATIONS = stations;
    let lateViews: (() => void) | null = null; // a USGS gauge's page: its views, once the gauge has loaded
    // A station's page: only its views (the first is its default), and the outlook on it.
    if (VIRTUAL) {
      // A virtual buoy: the Wind and waves view only, with the HRRR wind layer unless the link names another.
      VK = "wind";
      if (!LINK.get("layer")) fieldPick = "wind";
      showViews(["wind"]);
      OUTLOOK.pin = VIRTUAL_ID;
      loadVirtual();
    } else if (STATION_ID) {
      const kind = stations.find((d) => d.meta.id === STATION_ID)?.kind ?? ((A.SHORE ?? []).some((s) => s.id === STATION_ID) ? "shore" : (A.METERS ?? []).some((m) => m.id === STATION_ID) ? "meter" : "airport");
      // Only the views the station has something in (a level gauge without weather sensors: Tides alone).
      const st = stations.find((d) => d.meta.id === STATION_ID);
      const views: VarKey[] = isGauge(STATION_ID) ? ["rivers"] : (CFG.stationPages?.views[kind] ?? []).filter((v) => CFG.views.includes(v) && (!st || hasView(st, v)));
      const asked = VK, id = STATION_ID;
      if (!views.includes(VK)) {
        VK = views[0] ?? VK;
        if (!LINK.get("layer")) fieldPick = viewDef(VK);
      }
      showViews(views);
      OUTLOOK.pin = STATION_ID;
      // The USGS gauges are in no registry the page carries, so until they load one is taken for an airport.
      if (!st && kind === "airport") lateViews = () => {
        const d = stations.find((x) => x.meta.id === id);
        if (!d) return;
        lateViews = null;
        if (d.kind === "airport" || STATION_ID !== id) return;
        const own = (CFG.stationPages?.views[d.kind] ?? []).filter((v) => CFG.views.includes(v) && hasView(d, v));
        VK = own.includes(asked) ? asked : (own[0] ?? VK);
        if (!LINK.get("layer")) fieldPick = viewDef(VK);
        if (VK === "tides") void loadTides();
        if (isWater(VK)) A.wantShoreHistory?.();
        showViews(own);
      };
    }
    const byId = (id: string) => [...(VIRTUAL ? [VIRTUAL] : []), ...stations, ...riverSecs(), ...(A.TURB_SECTION ? [A.TURB_SECTION] : [])].find((d) => d.meta.id === id)!;
    // A remembered salinity or oxygen choice loads its history first; if that fails, show temperature.
    if (VK !== "temp") await A.ensureVar(VK, live, stations, addSources).catch(() => (VK = "temp"));
    /** The stations on screen: the rivers section in the Rivers view, the buoys and shore stations otherwise. */
    const shown = () => (VIRTUAL ? [VIRTUAL] : EMBED ? [...stations, ...riverSecs()].filter((d) => d.meta.id === EMBED_STATION) : soundWide() ? [] : VK === "rivers" ? riverSecs() : VK === "turbidity" ? (A.TURB_SECTION ? [A.TURB_SECTION] : []) : VK === "tides" ? stations.filter((d) => d.kind === "shore" || d.kind === "meter" || d.kind === "prediction") : stations.filter((d) => (d.kind !== "airport" || VK === "wind") && d.kind !== "meter" && d.kind !== "prediction" && hasView(d, VK))).filter(onStation);
    const drawAll = () => {
      for (const d of shown()) {
        readouts(d);
        (Object.keys(FIGS) as Kind[]).forEach((k) => drawWhenNear(d, k));
      }
      redrawZoom();
      if (PLOT_PAGE) plotReading();
      if (meterPlace() || levelHero()) syncMeterHero();
    };
    /** Station sections for the selected variable (captions and record lines name it), buoys then shore. */
    const renderSections = () => {
      if (isWater(VK)) A.wantShoreHistory?.(); // the shore stations' water records, for the views that show them
      stations.forEach((d) => A.useVar(d, VK));
      const group = (kind: StationData["kind"], title: string) => {
        const list = stations.filter((d) => d.kind === kind && hasView(d, VK));
        const grouped = stations.some((d) => d.kind === "shore");
        return list.length ? (grouped ? `<h2 class="station-group">${title}</h2>` : "") + list.map(sectionHtml).join("") : "";
      };
      if (STATION_ID && !EMBED) $("stations").innerHTML = shown().map(sectionHtml).join("");
      else if (soundWide()) $("stations").innerHTML = stationIndexHtml(stations);
      else $("stations").innerHTML = EMBED
        ? embedHtml([...(VIRTUAL ? [VIRTUAL] : []), ...stations, ...riverSecs()].find((d) => d.meta.id === EMBED_STATION))
        : VK === "tides"
          ? `<h2 class="station-group">${CFG.groups.shore}</h2>${stations.filter((d) => d.kind === "shore").map(sectionHtml).join("")}` +
            (CFG.groups.meter && stations.some((d) => d.kind === "meter") ? `<h2 class="station-group">${CFG.groups.meter}</h2>${stations.filter((d) => d.kind === "meter").map(sectionHtml).join("")}` : "") +
            (CFG.groups.prediction && stations.some((d) => d.kind === "prediction") ? `<h2 class="station-group">${CFG.groups.prediction}</h2>${stations.filter((d) => d.kind === "prediction").map(sectionHtml).join("")}` : "")
          : VK === "bottom"
          ? `<section class="fleet" id="fleet-view"></section>`
          : VK === "meters"
          ? `<section class="fleet" id="meters-view"></section>`
          : VK === "rivers"
          ? `<h2 class="station-group">${CFG.groups.rivers}</h2>${riverSecs().map(sectionHtml).join("")}`
          : VK === "turbidity"
            ? `<h2 class="station-group">${CFG.groups.turbidity}</h2>${A.TURB_SECTION ? sectionHtml(A.TURB_SECTION) : ""}`
            : group("buoy", CFG.groups.buoy) + group("shore", CFG.groups.shore) +
              (VK === "wind" ? group("airport", CFG.groups.airport) : "");
      void syncFleet();
      void syncMeters();
      // A plot page's plot sets the page's time on a tap or a drag (chart.ts).
      if (PLOT_PAGE) document.querySelectorAll<HTMLElement>("#stations .plot").forEach((p) => (p.dataset.timePick = "1"));
      watchSections((id) => [...stations, ...riverSecs(), ...(A.TURB_SECTION ? [A.TURB_SECTION] : [])].find((d) => d.meta.id === id));
      drawAll();
      for (const d of shown()) {
        for (const k of Object.keys(FIGS) as Kind[]) {
          const legend = document.getElementById(`${d.meta.id}-${k}-legend`);
          if (legend) wireLegend(legend, $(`${d.meta.id}-${k}`));
        }
      }
      drawPlaces();
    };
    renderSections();
    RENDER_SECTIONS = () => {
      keepPlace(renderSections);
      syncDeck();
    };
    STATIONS = stations;
    statusGrid(stations);
    wireStatusTabs(stations);
    // Once the page has drawn: the map's code and its layer, and the forecast, while the other stations load (the map
    // itself waits for them, so every pin is placed once).
    if (!EMBED) void import("../map").catch(() => undefined);
    prefetchField();
    void loadForecast();
    // The stations that join after the buoys, as their files arrive; the map waits for them so every pin is placed once.
    await A.joinExtras?.(stations, extras, {
      changed: (table) => {
        lateViews?.();
        renderSections();
        if (table) statusGrid(stations);
      },
      sources: addSources,
      usgs: (u) => PARTS.shoreData(u),
      history: () => keepPlace(renderSections),
    });
    markStationPage();
    if (!EMBED) void overviewMap(stations); // an embed draws no map
    else if (PLOT_PAGE) void wireTimeline($("timebar")); // a plot page has no map, but the time bar
    wireWater(live, stations, () => {
      ($("zoom") as HTMLDialogElement).close();
      keepPlace(() => {
        renderSections();
        statusGrid(stations);
      });
      void syncMap();
    });
    // Between stations within the page: all is loaded, so only what shows changes. A station without the view on screen
    // opens on its first one (loaded first, if it has not been).
    goToPlace = async (id, push) => {
      if (id === STATION_ID) return;
      if (VIRTUAL) return location.assign(placeUrl(id)); // a virtual buoy's page holds no other place's data
      const d = id ? stations.find((s) => s.meta.id === id) : undefined;
      if (id && !d) return;
      const views = d ? (CFG.stationPages?.views[d.kind] ?? []).filter((v) => hasView(d, v)) : null;
      if (views && !views.includes(VK)) {
        const k = views[0];
        try {
          await A.ensureVar(k, live, stations, addSources);
        } catch {
          return; // the view could not load: stay where we are
        }
        VK = k;
        fieldPick = viewDef(VK);
      }
      STATION_ID = id;
      mapLink = null; // a place opens on its own view
      if (push) history.pushState(null, "", placeUrl(id));
      OUTLOOK.pin = id ?? CFG.defaults.outlookStation;
      showViews(views);
      markStationPage();
      ($("zoom") as HTMLDialogElement).close();
      renderSections();
      statusGrid(stations);
      syncUrl();
      void syncMap();
      void import("../map").then((m) => m.focusOn(heroPlace() ?? (d ? { lon: d.meta.lon, lat: d.meta.lat } : null), true));
    };
    // A link from before station pages (#EXRX, or ?view=wind#EXRX-wind, on the overview) opens that station's page,
    // keeping a plot's anchor so the page still scrolls to it.
    const old = PAGES && !STATION_ID && !EMBED ? decodeURIComponent(location.hash.slice(1)) : "";
    const oldId = old.split("-")[0];
    if (oldId && hasPage(oldId)) {
      await goToPlace(oldId, false);
      if (STATION_ID === oldId) history.replaceState(null, "", `${placeUrl(oldId)}${old === oldId ? "" : `#${old}`}`);
    }
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && mapWide && !document.querySelector("dialog[open]")) {
        mapWide = false;
        try {
          localStorage.setItem("lhzn-blue-map-wide", "0");
        } catch {
          /* private mode */
        }
        void syncField();
      }
    });
    wireRiverHover();

    // Depth tabs, expand buttons, and a click on any inline chart opens the zoom view.
    $("stations").addEventListener("click", (e) => {
      const target = e.target as HTMLElement;
      if (target.closest(".legend") || target.closest("a")) return;
      const info = target.closest<HTMLElement>("[data-about]");
      if (info) {
        const section = info.closest<HTMLElement>(".station");
        openAbout(info.dataset.about!, section ? byId(section.id) : null);
        return;
      }
      const view = target.closest<HTMLElement>("[data-plot-view]");
      if (view) {
        document.querySelector<HTMLButtonElement>(`.var-switch [data-var="${view.dataset.plotView}"]`)?.click();
        return;
      }
      const tab = target.closest<HTMLButtonElement>(".tab");
      if (tab) {
        const section = tab.closest<HTMLElement>(".station")!;
        const key = tab.dataset.fig as Kind;
        section.querySelectorAll(`.tab[data-fig="${key}"]`).forEach((b) => b.setAttribute("aria-pressed", String(b === tab)));
        drawInline(byId(section.id), key);
        if (PLOT_PAGE && key === EMBED) {
          PLOT_DEPTH = tab.dataset.depth ?? "";
          plotReading();
          syncUrl(true);
        }
        return;
      }
      const opener = target.closest<HTMLElement>(".expand, .plot");
      if (!opener?.dataset.station || PLOT_PAGE || opener.dataset.fig === "mfan") return; // the plan has no expanded view // a plot page's plot sets the time instead
      // On a phone, a plot with a page of its own opens it (Back returns); elsewhere, the expanded view, which links to it.
      const page = plotPageUrl(opener.dataset.station, opener.dataset.fig!);
      if (page && opener.dataset.full !== "1" && window.matchMedia("(max-width: 560px), (max-height: 500px)").matches) {
        location.assign(page);
        return;
      }
      openZoom(byId(opener.dataset.station), opener.dataset.fig!, opener.dataset.full === "1");
    });
    wireZoom({
      fig: (k) => FIGS[k as Kind],
      name: figName,
      varLabel: () => V().label,
      depth: (d, k) => activeDepth(d, k as Kind),
      depthTabs: depthTabsHtml,
      pageUrl: (d, k) => plotPageUrl(d.meta.id, k),
      afterDraw: (plot, d, k, x0, x1) => {
        if (k === "next48") {
          if (d.kind !== "virtual") { // a virtual buoy's runs are pieces of one file: no Revisions, as on its page
            if (revisionsOn()) mountVintage(d, plot, x0, x1);
            else unmountRunSlider(plot);
            mountRevisions(d, plot, x0, x1);
          }
          mountLongRange(plot);
        }
        else if (k === "waves") {
          if (revisionsOn()) mountNwpsVintage(d, plot, x0, x1);
          else unmountRunSlider(plot);
          mountRevisions(d, plot, x0, x1, "waves");
          mountLongRange(plot);
        }
        else plot.querySelector(".vintage")?.remove();
      },
    });
    wireAbout({
      station: (d) => ({
        title: d.kind === "rivers" ? "The river gauges" : d.kind === "turbidity" ? "Buoy turbidity sensors" : d.meta.name,
        html: isRiver(d) ? PARTS.gaugeAbout(d) : PARTS.stationAbout(d, { recordLine, isQuiet }),
      }),
      // A plot on a station can be linked to: the page as it stands, scrolled to that plot.
      link: (key, d) => (d && key in FIGS ? linkUrl(`${d.meta.id}-${key}`) : ""),
      method: (d) => ({
        variable: isWater(VK) ? V().label.toLowerCase() : "the reading",
        varKey: VK,
        station: d?.meta.name ?? "the station",
        stationId: d?.meta.id ?? "",
        kind: d?.kind ?? "",
      }),
      // The comfort index's thresholds, as a table with the reader's boat marked.
      extend: (key, body, d) => {
        if (key === "comfort") body.querySelector(".about-list")?.insertAdjacentHTML("afterend", comfortTableHtml(BOAT, WU === "ms"));
        // The plot's own note (what its shading or a colour means, years left out), from its last drawing.
        const note = d ? PLOT_NOTES.get(`${d.meta.id}-${key}`) : undefined;
        if (note) body.insertAdjacentHTML("afterbegin", `<p class="about-plot-note">${note}</p>`);
      },
    });
    window.setTimeout(() => revealLinked(), 300); // after the sections draw
    wireLinks(linkUrl, statusRowAnchor);
    // Back and Forward between the page's own entries (a jump from the wind strip, a station link): the browser
    // restores the scroll; the time comes back from the address.
    window.addEventListener("popstate", () => {
      if (PAGES && goToPlace) void goToPlace(placeFromPath(), false);
      const lt = timelineModule?.parseLinkTime(new URLSearchParams(location.search).get("t"));
      timelineModule?.goTo(Date.now() / 1000 + (lt ? lt.hours * 3600 : 0)); // no time: now, on the row ending at now
    });
    updatedStrip(meta, live, CFG.outage);
    about(meta);
    wireCollect(meta, live, stations, {
      template: PARTS.promptTemplate,
      variable: () => (isWater(VK) ? V().label.toLowerCase() : "the reading"),
      isFig: (k) => k in FIGS,
      layer: () => fieldPick,
      layerLabel: () => FIELD_CHOICES.find((c) => c.kind === fieldPick)?.label ?? fieldPick,
      link: linkUrl,
      ...CFG.collect,
    });
    const redraw = () => {
      drawAll();
      statusGrid(stations);
    };
    onModelData(() => {
      drawAll();
      void showAt(AT);
      statusGrid(stations);
    });
    onTides(() => {
      DEPARTURE.clear();
      drawAll();
      void showAt(AT);
      statusGrid(stations);
      if (levelStrip) void import("./level-strip").then((m) => m.redrawLevelStrip());
    });
    if (CFG.defaults.tideStation) void loadTides(); // a waterway without tide stations publishes no predictions
    void loadForecast();
    const mast = document.querySelector(".mast");
    if (mast) {
      const load = A.alertsNow ? () => A.alertsNow!() : undefined;
      const href = `${PAGES?.base ?? `/${CFG.id}/`}?view=wind`;
      const refresh = () => mountAdvisories(mast, openWindStrip, { load, href, office: CFG.advisories.office }).then(() => {
        syncZones();
        requestRedraw(); // the next 48 hours marks the hours an advisory is in force
      });
      void refresh();
      window.setInterval(() => void refresh(), 10 * 60_000);
    }
    wireTheme(redraw);
    wireOutageIcon();
    wireLocate(CFG.called);
    wireBoat(() => void syncField(), published("comfort")); // the boat in the byline only where a comfort layer uses it
    wireUnits(redraw);
    wireMore();
    // Keep "now" and the ages current on a page left open, and refit axis labels on resize.
    window.setInterval(() => {
      drawAll();
      statusGrid(stations);
    }, 10 * 60_000);
    let pending = 0;
    window.addEventListener("resize", () => {
      window.clearTimeout(pending);
      pending = window.setTimeout(drawAll, 200);
    });
  } catch (err) {
    console.error(err); // the full error for anyone debugging; the strip shows a short message
    $("updated").innerHTML = `<b>Unavailable</b>could not load the data (${String(err)}). Please try again shortly.`;
  }
}

/* ---------- Station pages ---------- */

/** A station has a page where its kind has views there. */
const hasPage = (id: string) => {
  const d = STATIONS.find((s) => s.meta.id === id);
  return !!d && !!CFG.stationPages?.views[d.kind]?.length;
};

/** A place's path: a station's (/<waterway>/<station>/), or the virtual buoy's point (/<waterway>/at/<lat>,<lon>/). */
const placePath = (id: string) =>
  id === VIRTUAL_ID && VIRTUAL ? virtualPath(PAGES!.base, VIRTUAL.meta.lat, VIRTUAL.meta.lon) : `${PAGES!.base}${id.toLowerCase()}/`;
/** The page's query without its map view: another place opens on its own view, and a plot page has no map. */
const searchSansMap = () => {
  const q = new URLSearchParams(location.search);
  q.delete("map");
  const s = q.toString().replace(/%2C/g, ",");
  return s ? `?${s}` : "";
};
/** A station's page (or the overview, for null), keeping the page's time and view. */
const placeUrl = (id: string | null) => `${id ? placePath(id) : PAGES!.base}${searchSansMap()}`;
/** A station's plot page (/<waterway>/<station>/<plot>/), keeping the page's time, view and units; not the map's layer,
 * which a plot page does not draw. */
const plotUrl = (id: string, slug: string, depth = "") => {
  const q = new URLSearchParams(location.search);
  q.delete("layer");
  q.delete("ov");
  q.delete("map");
  if (depth) q.set("depth", depth.toLowerCase());
  else q.delete("depth");
  const s = q.toString();
  return `${placePath(id)}${slug}/${s ? `?${s}` : ""}`;
};
/** A plot page's full-screen button, on a touch browser that allows it (Android Chrome; iPhone Safari does not): it
 * hides the browser's bars and the phone's, and the plot, whose height follows the screen (100svh), grows into the
 * room. The button again, or Back, leaves. Full screen ends when the browser changes page, so it is offered here, on
 * the page the Expand button opens on a phone, rather than on Expand itself. */
const fullScreenButton = () =>
  canFullScreen()
    ? `<button class="fig-full" type="button" aria-label="Full screen" title="Full screen" aria-pressed="${!!document.fullscreenElement}">${FULL_SCREEN_ICON}</button>`
    : "";
function wirePlotFullScreen(): void {
  wireFullScreen(".fig-full", () => {
    RENDER_SECTIONS?.(); // in or out of the deck's shared window
    syncDeck(true); // after the render, which rebuilds the caption
  });
  wireDeck();
}

/** The deck: in full screen on a plot page in the Wind view, a swipe up or down moves to the station's next or previous
 * plot (wind, then waves, pressure and air, those the station has), all on the next 48 hours' time window so they
 * line up in time; a sideways drag still moves the time, and a swipe keeps the time it started at. The plot is swapped in place, since a new page would end full screen, and the address follows (replaced,
 * not added), so a shared link or a reload lands on the plot shown. A column of dots in the margin right of the plot
 * marks the plot shown; each is a button. Picking another station keeps full screen too (deckPlace). */
const DECK_ORDER = ["wind", "waves", "pressure", "air-water"];
const deckName = (slug: string) => PLOT_PAGES[slug]?.name ?? slug;
const DECK_SWIPE_PX = 56; // the least vertical travel for a swipe, at least twice the sideways
const DECK_SWIPE_MS = 800;
let RENDER_SECTIONS: (() => void) | null = null;
const deckSlug = () => location.pathname.split("/").filter(Boolean).pop() ?? "";
function deckSlugs(): string[] {
  const d = STATIONS.find((s) => s.meta.id === STATION_ID) ?? (STATION_ID === VIRTUAL_ID ? VIRTUAL : undefined);
  if (!d || VK !== "wind") return [];
  return DECK_ORDER.filter((s) => {
    const f = PLOT_PAGES[s] && FIGS[PLOT_PAGES[s].fig as Kind];
    return !!f && PLOT_PAGES[s].views.includes(VK) && f.in(VK) && f.available(d) && (d.kind !== "virtual" || VIRTUAL_PLOTS.has(s));
  });
}
const inDeck = () => PLOT_PAGE && !!document.fullscreenElement && deckSlugs().includes(deckSlug());

/** The dots, a column in the margin right of the plot, level with its middle (rebuilt on each change); `hint` says
 * "swipe up or down" for a moment in the top bar's open stretch, on entering full screen. */
function syncDeck(hint = false): void {
  document.getElementById("deck-dots")?.remove();
  document.getElementById("deck-hint")?.remove();
  const here = deckSlug();
  const plot = document.querySelector<HTMLElement>("#stations .plot:not(.strip)");
  const fig = plot?.closest("figure");
  if (!inDeck() || !plot || !fig) return;
  const nav = document.createElement("span");
  nav.id = "deck-dots";
  nav.className = `deck-dots${hint ? " deck-hinting" : ""}`; // not "hint", a site-wide popover style
  nav.setAttribute("role", "group");
  nav.setAttribute("aria-label", "Plots: swipe up or down");
  nav.innerHTML = deckSlugs()
    .map((s) => `<button type="button" data-deck="${s}" aria-label="${escHtml(deckName(s))}" title="${escHtml(deckName(s))}"${s === here ? ' aria-current="true"' : ""}></button>`)
    .join("");
  nav.style.top = `${plot.offsetTop + plot.offsetHeight / 2}px`; // the figure is the column's frame
  fig.append(nav);
  const bar = document.querySelector(".topbar .fresh");
  if (hint && bar) {
    const h = document.createElement("span");
    h.id = "deck-hint";
    h.className = "deck-hint deck-hinting"; // not "hint", a site-wide popover style
    h.setAttribute("aria-hidden", "true");
    h.textContent = "swipe up or down";
    bar.append(h);
    window.setTimeout(() => h.classList.remove("deck-hinting"), 2600);
    window.setTimeout(() => h.remove(), 3200);
  }
}

/** A plot page's time ("Fri 1 AM +40h", and "now" to go back) in the top bar, beside the data's age, where the bar
 * has the room: the one time a reader looks for. The plot shows the values at that time (on a touch screen) or under
 * the pointer, so the page has no reading line of its own. A narrow bar keeps it in the time bar. */
function placePageTime(): void {
  const lab = document.querySelector<HTMLElement>(".timeline .tl-label");
  const now = document.querySelector<HTMLElement>(".timeline .tl-now");
  const slot = lab?.parentElement;
  const fresh = document.querySelector(".topbar .fresh");
  if (!lab || !now || !slot || !fresh) return;
  const top = document.createElement("span");
  top.className = "tl-top";
  fresh.after(top);
  const wide = window.matchMedia("(min-width: 700px)");
  const place = () => (wide.matches ? top.append(lab, now) : slot.append(lab, now));
  wide.addEventListener("change", place);
  place();
}

/** Another station's same plot, in place, in full screen (a new page would end it): the station's data is on the
 * page already, as the place menu's other stations are. The address, the top bar, the title and the dots follow. */
function deckPlace(id: string): void {
  if (!EMBED) return;
  STATION_ID = id;
  EMBED_STATION = id;
  history.replaceState(history.state, "", plotUrl(id, deckSlug()));
  markStationPage();
  drawPlaces();
  RENDER_SECTIONS?.();
  syncDeck();
}

/** Show the deck's plot `slug` in place, keeping the time offset `keep` (hours from now) where given. */
function deckShow(slug: string, dir: 1 | -1, keep: number | null): void {
  const p = PLOT_PAGES[slug];
  if (!p || !STATION_ID) return;
  PLOT = p;
  EMBED = p.fig as Kind;
  history.replaceState(history.state, "", plotUrl(STATION_ID, slug));
  const name = document.querySelector("#plot-pick .vm-current");
  if (name) name.textContent = p.name;
  const d = STATIONS.find((s) => s.meta.id === STATION_ID);
  if (d) document.title = document.title.replace(/^[^|]*\|/, `${d.meta.name}, ${FIGS[EMBED].title.toLowerCase()} |`);
  RENDER_SECTIONS?.();
  if (keep != null) timelineModule?.setOffset(keep);
  const box = document.getElementById("stations");
  if (box) {
    box.classList.remove("deck-up", "deck-down");
    void box.offsetWidth; // restart the slide
    box.classList.add(dir > 0 ? "deck-up" : "deck-down");
  }
  syncDeck();
}

function wireDeck(): void {
  let start: { x: number; y: number; t: number; keep: number | null } | null = null;
  document.addEventListener("touchstart", (e) => {
    start = null;
    if (!inDeck() || e.touches.length !== 1 || !(e.target as Element).closest?.("#stations .plot")) return;
    const t = e.touches[0];
    start = { x: t.clientX, y: t.clientY, t: performance.now(), keep: timelineModule?.position().offset ?? null };
  }, { passive: true });
  document.addEventListener("touchend", (e) => {
    const s = start;
    start = null;
    const t = e.changedTouches[0];
    if (!s || !t) return;
    const dx = t.clientX - s.x, dy = t.clientY - s.y;
    if (Math.abs(dy) < DECK_SWIPE_PX || Math.abs(dy) < 2 * Math.abs(dx) || performance.now() - s.t > DECK_SWIPE_MS) return;
    const slugs = deckSlugs();
    const i = slugs.indexOf(deckSlug());
    const dir = dy < 0 ? 1 : -1; // up: the next plot, as a page scrolls on
    const next = slugs[i + dir];
    if (i < 0) return;
    if (next) deckShow(next, dir, s.keep);
    else if (s.keep != null) timelineModule?.setOffset(s.keep); // the last plot: the time stays put
  }, { passive: true });
  document.addEventListener("click", (e) => {
    const b = (e.target as Element).closest?.<HTMLButtonElement>("#deck-dots [data-deck]");
    if (!b) return;
    const slugs = deckSlugs();
    const to = b.dataset.deck!;
    if (to !== deckSlug()) deckShow(to, slugs.indexOf(to) > slugs.indexOf(deckSlug()) ? 1 : -1, null);
  });
  // Turning the phone moves the plot's middle.
  window.addEventListener("resize", () => { if (document.getElementById("deck-dots")) syncDeck(); });
}

/** A figure's own page at a station, where both have one, at the depth its tabs show (if not the first). */
const plotPageUrl = (id: string, fig: string): string | null => {
  const slug = plotSlug(fig);
  const d = STATIONS.find((s) => s.meta.id === id);
  const depth = d && FIGS[fig as Kind]?.depthTabs ? activeDepth(d, fig as Kind) : "";
  const point = id === VIRTUAL_ID && !!VIRTUAL && VIRTUAL_PLOTS.has(slug ?? "");
  return slug && PAGES && (hasPage(id) || isGauge(id) || point) ? plotUrl(id, slug, d && depth !== d.depths[0] ? depth : "") : null;
};

/** The plot page's chooser: the station's plots, by view, in the order of the view tabs. Each view leads with the
 * station's page in that view ("All plots"), then its plots there, at the page's time and units; the plot shown is
 * marked. A plot in two views (air and water) is listed under each, as it differs between them. A gauge has no page
 * of its own: its river plots, led by the overview's Rivers view. */
function plotMenu(): string {
  if (!STATION_ID || !PAGES) return "";
  const id = STATION_ID;
  const base = PAGES.base;
  const gauge = isGauge(id);
  const d = id === VIRTUAL_ID && VIRTUAL ? VIRTUAL : [...STATIONS, ...(gauge ? riverSecs() : [])].find((s) => s.meta.id === id);
  const point = d?.kind === "virtual";
  const views: VarKey[] = gauge ? ["rivers"] : point ? ["wind"] : ((d && CFG.stationPages?.views[d.kind]) ?? []);
  const here = location.pathname.split("/").filter(Boolean).pop();
  const label = (v: string) => document.querySelector(`.var-switch [data-var="${v}"]`)?.textContent?.trim() || v;
  const withView = (url: string, v: VarKey) => {
    const u = new URL(url, location.origin);
    u.searchParams.set("view", v);
    return `${u.pathname}${u.search}${u.hash}`;
  };
  const viewUrl = (v: VarKey) => {
    const q = new URLSearchParams(location.search);
    q.delete("depth");
    q.delete("run");
    q.delete("map");
    return withView(gauge ? `${base}?${q}#${id}` : `${placePath(id)}?${q}`, v);
  };
  const fits = (fig: Kind, v: VarKey) =>
    !!FIGS[fig] && (!d || (FIGS[fig].available(d) && (gauge || (FIGS[fig].in(v) && !(FIGS[fig].varies && d.kind === "shore" && (v !== "temp" || noWaterSensor(d)))))));
  return views
    .map((v) => {
      const plots = Object.entries(PLOT_PAGES)
        .filter(([, p]) => !p.alias && (gauge ? !!p.river || p.views.includes("rivers") : p.views.includes(v)))
        .filter(([slug, p]) => fits(((gauge && p.river) || p.fig) as Kind, v) && (!point || VIRTUAL_PLOTS.has(slug)));
      if (!plots.length) return "";
      const current = (slug: string) => (slug === here && (gauge || v === VK) ? ' aria-current="page"' : "");
      return (
        `<p class="place-group">${escHtml(label(v))}</p><a class="plot-all" href="${escHtml(viewUrl(v))}">All plots</a>` +
        plots.map(([slug, p]) => `<a href="${escHtml(withView(plotUrl(id, slug), v))}"${current(slug)}>${escHtml(p.name)}</a>`).join("")
      );
    })
    .join("");
}

/** A plot page: the top bar names the plot beside the place; a tap or drag on the plot moves the page's time; the
 * run slider's choice goes into the address. The reading follows each. */
function wirePlotPage(): void {
  // The plot's name opens the station's other plots and views (plotMenu), filled each time it opens.
  document.getElementById("place-panel")?.insertAdjacentHTML(
    "afterend",
    `<button class="plot-name drop-btn" id="plot-pick" type="button" aria-expanded="false" aria-controls="plot-panel" title="Other plots and views"><span class="vm-current">${escHtml(PLOT?.name ?? "")}</span><span class="vm-caret" aria-hidden="true"></span></button><div class="place-panel plot-panel" id="plot-panel" aria-label="Plots and views"></div>`,
  );
  const plotPick = document.getElementById("plot-pick");
  const plotPanel = document.getElementById("plot-panel");
  if (plotPick && plotPanel) {
    plotPick.addEventListener("click", () => {
      if (plotPanel.classList.contains("open")) return;
      plotPanel.innerHTML = plotMenu(); // before dropDown opens it
      // The plot shown in view once open: on a phone the list runs past the screen.
      requestAnimationFrame(() => plotPanel.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" }));
    }, true);
    dropDown(plotPick, plotPanel);
  }
  // The way back: to the overview when the reader came from it, else to the station's page (a gauge's plots are in the
  // overview's Rivers view), at the page's time and view when followed.
  const fromOverview = (() => {
    try {
      const r = new URL(document.referrer);
      return r.origin === location.origin && r.pathname === PAGES?.base;
    } catch {
      return false;
    }
  })();
  const gauge = !!STATION_ID && isGauge(STATION_ID);
  const back = document.createElement("a");
  back.className = "plot-back";
  back.textContent = "\u2039";
  const name = () =>
    fromOverview || gauge ? "the overview" : (STATIONS.find((s) => s.meta.id === STATION_ID)?.meta.name ?? VIRTUAL?.meta.name ?? "the station's page");
  const backUrl = () => {
    back.title = `Back to ${name()}`;
    back.setAttribute("aria-label", back.title);
    if (!gauge) return placeUrl(fromOverview ? null : STATION_ID);
    const q = new URLSearchParams(location.search);
    q.set("view", "rivers");
    q.delete("depth");
    return `${PAGES?.base ?? ""}?${q}#${STATION_ID}`;
  };
  back.href = backUrl();
  for (const type of ["click", "pointerenter", "focus"]) back.addEventListener(type, () => (back.href = backUrl()), true);
  document.getElementById("place-pick")?.before(back);
  const pick = (t: number) => timelineModule?.setOffset(Math.round(t / HOUR - Math.round(Date.now() / 1000 / HOUR)));
  document.addEventListener("timepick", (e) => pick((e as CustomEvent<number>).detail));
  // The tide ladder is drawn apart from the charts: a tap or drag on it sets the time the same way.
  const ladder = (e: PointerEvent) => {
    const svg = (e.target as Element).closest<SVGSVGElement>('.plot[data-fig="hilo"] svg');
    if (!svg || !PLOT_DRAWN || (e.type === "pointermove" && !e.buttons && e.pointerType === "mouse")) return;
    const box = svg.getBoundingClientRect();
    pick(PLOT_DRAWN.x0 + ((e.clientX - box.left) / Math.max(1, box.width)) * (PLOT_DRAWN.x1 - PLOT_DRAWN.x0));
  };
  document.addEventListener("pointerdown", ladder);
  document.addEventListener("pointermove", ladder);
  document.addEventListener("input", (e) => {
    if (!(e.target as HTMLElement).closest(".vg-range")) return;
    plotReading();
    syncUrl(true);
  });
}

/** A plot page's reading at the page's time (which the time bar states, with its weekday): slots of equal, fixed width
 * on one line, each always there ("--" where there is no value), so none moves as the time does; the full statement
 * of each is its hover text. */
function plotReading(): void {
  const el = document.getElementById("plot-reading");
  const d = [...STATIONS, ...riverSecs()].find((s) => s.meta.id === EMBED_STATION);
  if (!el || !d || !EMBED) return;
  const slots = EMBED === "next48" || EMBED === "wind" ? windReading(d) : EMBED === "hilo" ? hiloReading(d) : lineReading(d, EMBED);
  el.style.setProperty("--pr-n", String(Math.max(2, slots.length)));
  el.innerHTML = slots.join("");
}

/** A reading slot: its key in small capitals, the value, and the full statement as hover text. On a phone "Measured"
 * reads "Obs". */
const prSlot = (key: string, body: string, title: string) =>
  `<span class="pr-slot" title="${escHtml(title)}"><span class="pr-k">${key === "Measured" ? '<span class="wide-only">Measured</span><span class="narrow-only">Obs</span>' : key}</span> ${body}</span>`;
const PR_NONE = `<span class="pr-none">--</span>`;
/** A value's number and its unit ("1028.4", " mb"; a salinity "27.20" has none); text that does not start with a
 * number is all number. */
const splitUnit = (s: string): [string, string] => {
  const m = /^([+\-\u2212]?[\d.,]*\d)(\D.*)?$/.exec(s);
  return m ? [m[1], m[2] ?? ""] : [s, ""];
};
/** A value with its number held at a width of `w` characters (the line is monospaced), right-aligned, so what follows
 * it in the slot stays put as its digits change; the unit after it, left out on a phone (the axis has it). */
const prVal = (text: string, w: number, split = true) => {
  const [num, u] = split ? splitUnit(text) : [text, ""];
  return `<b style="--w:${w}">${num}</b>${u ? `<span class="pr-u wide-only">${u}</span>` : ""}`;
};
/** A length to one decimal, with a true minus sign (and none on a zero); its number at most "\u221210.2". */
const ft1 = (v: number) => `${(Math.abs(v) < 0.05 ? 0 : v).toFixed(1).replace(/^-/, "\u2212")} ft`;
const FT1_W = 5;

/** What a plot page reads from its plot's own lines: per slot, the lines that can fill it, in order (a label's start);
 * the first with a value at the time fills it, marked with its source when that is a model. */
const READING: Partial<Record<Kind, (b: Built) => [string, string[]][]>> = {
  pressure: () => [["Pressure", ["Pressure"]], ["3 h", ["Change over 3 h", HRRR_HIST_LABEL, "HRRR forecast"]]],
  waves: () => [["Height", ["Significant height", "NWS wave model"]], ["Highest", ["Highest wave"]], ["Period", ["Dominant period"]]],
  air: (b) => [["Air", ["Air"]], ...(b.legend[0][0] !== "Air" ? [["Water", [b.legend[0][0]]] as [string, string[]]] : [])],
  dep: () => [["Departure", ["Observed minus predicted"]]],
  // The water column: each depth's hourly reading, else its 36-hour mean ("Mid-depth" keyed "Mid").
  col: (b) => b.legend.map(([l]) => [l.split("-")[0], [`${l} hourly`, `${l} 36h`]] as [string, string[]]),
  sb: () => [["Hourly", ["hourly"]], ["36 h mean", ["36h mean"]]],
};

/** The plot's point for the page's time: its index on the plot's grid (or -1 outside it), and how many points back a
 * value may stand for it. On a water or river plot page, whose lines end with the last reading (an hour or more before
 * now), a value up to 12 hours before the time stands for it (3 days for a river's daily means, which come a day or two
 * behind), its hover naming its time. */
function readAt(xs: number[], t: number, hours = 12): { i: number; back: number } {
  const step = xs.length > 1 ? xs[1] - xs[0] : HOUR;
  const i = Math.round((t - xs[0]) / step);
  const inside = i >= 0 && i < xs.length && Math.abs(xs[i] - t) <= step / 2;
  return { i: inside ? i : -1, back: waterPlotPage() ? Math.ceil((hours * HOUR) / step) : 0 };
}
/** A line's value at index i, or the latest within `back` points before it: its index, or -1. */
const lastAt = (ys: number[], i: number, back: number): number => {
  for (let j = i; j >= 0 && j >= i - back; j--) if (Number.isFinite(ys[j])) return j;
  return -1;
};
const fmtAtHour = zoned(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric" }));

function lineReading(d: StationData, key: Kind): string[] {
  const drawn = PLOT_DRAWN;
  if (!drawn) return [];
  if (key === "yoy" || key === "chg" || key === "ryoy") return yearReading(key);
  if (key === "flow" || key === "rpct") return flowReading(d);
  const { xs, lines, unit = "", hoverDigits = 1 } = drawn.b.opts;
  const t = AT ?? Math.floor(Date.now() / 1000 / HOUR) * HOUR;
  const { i, back } = readAt(xs, t);
  const spec = READING[key]?.(drawn.b) ?? drawn.b.legend.filter(([l]) => l).map(([l, , , shown]) => [shown ?? l, [l]] as [string, string[]]);
  const fmt = (l: (typeof lines)[number], v: number) => (l.fmt ? l.fmt(v) : `${v.toFixed(hoverDigits).replace(/^-/, "\u2212")}${unit}`);
  const slots = spec.map(([k, starts]) => {
    const can = lines.filter((l) => starts.some((s) => l.label.startsWith(s)));
    // The slot's width: the longest number any of its lines takes in the plot's window.
    let w = 2;
    for (const l of can) for (const v of l.ys) if (Number.isFinite(v)) w = Math.max(w, splitUnit(fmt(l, v))[0].length);
    const line = i < 0 ? undefined : can.find((l) => lastAt(l.ys, i, back) >= 0);
    if (!line) return prSlot(k, PR_NONE, `${k}: no value at this hour`);
    const j = lastAt(line.ys, i, back);
    const text = fmt(line, line.ys[j]);
    const model = /HRRR|NWPS|model/.test(line.label) ? `<small class="pr-src">${/NECOFS/.test(line.label) ? "NECOFS" : /NWPS|wave model/.test(line.label) ? "NWPS" : "HRRR"}</small>` : "";
    return prSlot(k, `${prVal(text, w)}${model}`, `${line.label}: ${text}${j < i ? `, at ${fmtAtHour.format(new Date(xs[j] * 1000))}` : ""}`);
  });
  // The departure page also states the water's level at the hour.
  if (key === "dep") {
    const lv = d.level?.at(t) ?? NaN;
    slots.unshift(prSlot("Level", Number.isFinite(lv) ? prVal(ft1(lv), FT1_W) : PR_NONE, Number.isFinite(lv) ? `Measured water level: ${ft1(lv)} above ${datumOf(d)}` : "No level reading at this hour"));
  }
  return slots;
}

/** A river's flow and percentile pages: the flow at the time, the median for the date, and where the flow stands among
 * the record's flows for the date (its percentile), read from the gauge's records on the plot's own grid. */
function flowReading(d: StationData): string[] {
  const { xs } = PLOT_DRAWN!.b.opts;
  const t = AT ?? Math.floor(Date.now() / 1000 / HOUR) * HOUR;
  const { i, back } = readAt(xs, t);
  const r = d.river!;
  const id = d.gauge!.id;
  const flows = xs.map((x) => riverFlow(r, id, x));
  const medians = xs.map((x) => pct(r, id, "p50", x));
  const w = Math.max(2, cfs(Math.max(...[...flows, ...medians].filter(Number.isFinite))).length); // the highest is widest
  const j = i >= 0 ? lastAt(flows, i, back) : -1;
  const q = j >= 0 ? flows[j] : NaN;
  const m = i >= 0 ? medians[i] : NaN;
  const p = Number.isFinite(q) ? percentileOf(r, id, xs[j], q) : NaN;
  const pText = (v: number) => (v <= 2.5 ? "<5th" : v >= 97.5 ? ">95th" : ordinal(v));
  return [
    Number.isFinite(q) ? prSlot("Flow", prVal(`${cfs(q)} cfs`, w), `${d.gauge!.river} flow: ${cfs(q)} cfs${j < i ? `, at ${fmtAtHour.format(new Date(xs[j] * 1000))}` : ""}`) : prSlot("Flow", PR_NONE, "No flow reading at this time"),
    Number.isFinite(m) ? prSlot("Median", prVal(`${cfs(m)} cfs`, w), `Median flow for the date: ${cfs(m)} cfs`) : prSlot("Median", PR_NONE, "No median for this date"),
    Number.isFinite(p) ? prSlot("Pctile", prVal(escHtml(pText(p)), 5, false), `The flow is at the ${pText(p)} percentile of the record's flows for the date`) : prSlot("Pctile", PR_NONE, "No percentile at this time"),
  ];
}

/** The year pages (this year, 7-day change, a river's this year): this year's value at the time, the mean of the
 * earlier years drawn on the same date, and (this year) how far the one is from the other; for a river's runoff, the
 * earlier years' median and this year's rank among them. */
function yearReading(key: "yoy" | "chg" | "ryoy"): string[] {
  const { xs, lines, unit = "", hoverDigits = 1 } = PLOT_DRAWN!.b.opts;
  const t = AT ?? Math.floor(Date.now() / 1000 / HOUR) * HOUR;
  const { i, back } = readAt(xs, t, key === "ryoy" ? 72 : 12);
  const year = Math.max(...lines.map((l) => Number(l.label)).filter(Number.isFinite));
  const cur = lines.find((l) => Number(l.label) === year);
  const earlier = lines.filter((l) => l !== cur && Number.isFinite(Number(l.label))); // the years, not a median line
  // Grouped thousands for a river's flow ("12,400 cfs").
  const nf = new Intl.NumberFormat("en-US", { minimumFractionDigits: hoverDigits, maximumFractionDigits: hoverDigits });
  const num = (v: number, sign = false) => `${sign && v > 0 ? "+" : ""}${nf.format(Math.abs(v) < 0.5 * 10 ** -hoverDigits ? 0 : v).replace(/^-/, "\u2212")}${unit}`;
  // Each value's width: the widest it takes in the plot's window, its lowest or highest (this year's line, and the
  // earlier years' mean on each date; a difference can take a sign more).
  const width = (ys: number[]) => {
    let [lo, hi] = [Infinity, -Infinity];
    for (const v of ys) if (Number.isFinite(v)) [lo, hi] = [Math.min(lo, v), Math.max(hi, v)];
    return Math.max(2, ...[lo, hi].filter(Number.isFinite).map((v) => splitUnit(num(v, key === "chg"))[0].length));
  };
  const meanAt = (k: number) => {
    const vs = earlier.map((l) => l.ys[k]).filter(Number.isFinite);
    return vs.length ? vs.reduce((a, b) => a + b, 0) / vs.length : NaN;
  };
  const w = width(cur?.ys ?? []);
  const wMean = width(xs.map((_, k) => meanAt(k)));
  const j = cur && i >= 0 ? lastAt(cur.ys, i, back) : -1;
  const now = j >= 0 ? cur!.ys[j] : NaN;
  const at = j >= 0 ? j : i; // the earlier years on the same date as this year's reading
  const others = at >= 0 ? earlier.map((l) => l.ys[at]).filter(Number.isFinite) : [];
  const mean = others.length ? others.reduce((a, b) => a + b, 0) / others.length : NaN;
  const what = key === "ryoy" ? "runoff to this date" : key === "yoy" ? V().label.toLowerCase() : `7-day change in ${V().label.toLowerCase()}`;
  const first = prSlot(String(year), Number.isFinite(now) ? prVal(num(now, key === "chg"), w) : PR_NONE, Number.isFinite(now) ? `${year}, ${what}: ${num(now, key === "chg")}${j < i ? `, at ${fmtAtHour.format(new Date(xs[j] * 1000))}` : ""}` : `${year}: no value on this date`);
  // A river's runoff: the earlier years' median (the dashed line) and this year's place among them, lowest first.
  if (key === "ryoy") {
    const sorted = [...others].sort((a, b) => a - b);
    const med = sorted.length >= 3 ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2) : NaN;
    const rank = 1 + others.filter((v) => v < now).length;
    const n = others.length + 1;
    return [
      first,
      prSlot("Median", Number.isFinite(med) ? prVal(num(med), wMean) : PR_NONE, Number.isFinite(med) ? `Median of ${others.length} earlier years to this date: ${num(med)}` : "Too few earlier years for a median"),
      prSlot("Rank", Number.isFinite(now) && others.length ? prVal(`${rank}/${n}`, 5, false) : PR_NONE, Number.isFinite(now) && others.length ? `${year} is the ${ordinal(rank)} lowest of ${n} years to this date (1: the driest)` : "No ranking on this date"),
    ];
  }
  const slots = [
    first,
    Number.isFinite(mean)
      ? prSlot("Earlier", prVal(num(mean, key === "chg"), wMean), `Mean of ${others.length} earlier years on this date: ${num(mean, key === "chg")} (${num(Math.min(...others))} to ${num(Math.max(...others))})`)
      : prSlot("Earlier", PR_NONE, "No earlier year on this date"),
  ];
  if (key === "yoy") {
    const diff = now - mean;
    slots.push(Number.isFinite(diff) ? prSlot("Diff", prVal(num(diff, true), Math.max(w, wMean) + 1), `${year} against the earlier years' mean: ${num(diff, true)}`) : prSlot("Diff", PR_NONE, "No comparison on this date"));
  }
  return slots;
}

/** The highs and lows page: the predicted tide before the time and the one after, each with what the water did. */
function hiloReading(d: StationData): string[] {
  const t = AT ?? Date.now() / 1000;
  const { before, after } = hiloAround(d, t);
  const one = (key: string, e: typeof before) => {
    if (!e) return prSlot(key, PR_NONE, `${key}: no prediction`);
    const kind = e.type === "H" ? "High" : "Low";
    const when = fmtWhenMin.format(new Date(e.t * 1000));
    const obs = Number.isFinite(e.o) ? `, observed ${ft1(e.o)}` : "";
    return prSlot(key, `${e.type} ${prVal(ft1(e.ft), FT1_W)} <small class="pr-t">${fmtClock.format(new Date(e.t * 1000)).replace(/ ([AP])M$/, (_m, p: string) => p.toLowerCase())}</small>`, `${kind} ${when}: predicted ${ft1(e.ft)}${obs}`);
  };
  return [one("Before", before), one("After", after)];
}

/** The wind pages' reading: what was measured and what HRRR said, wind, gust and direction, in the reader's unit;
 * HRRR from the run the reader fixed, else the newest run that reaches the hour. */
function windReading(d: StationData): string[] {
  const u = WIND_UNITS[WU].label;
  // As a mariner says it: the direction, then the wind to its gusts ("NE 6–10"); the unit is the axis's and the
  // menu's, and in full in the hover text.
  type W = [number | null | undefined, number | null | undefined, number | null | undefined];
  const ok = (v: number | null | undefined): v is number => v != null && Number.isFinite(v);
  // The direction and the speeds each held at their widest ("NNE", "11–17"), so nothing in the slot moves.
  const wind = ([dir, spd, gust]: W) =>
    `<span class="pr-dir">${ok(dir) ? `${windArrow(dir)}${compass(dir)}` : ""}</span> ${prVal(`${windFmt(spd ?? NaN)}${ok(gust) && windFmt(gust) !== windFmt(spd ?? NaN) ? `&ndash;${windFmt(gust)}` : ""}`, 5, false)}`;
  const words = ([dir, spd, gust]: W) =>
    `${ok(dir) ? `from ${compass(dir)}, ` : ""}${windFmt(spd ?? NaN)} ${u}${ok(gust) ? `, gusts ${windFmt(gust)} ${u}` : ""}`;
  const slot = prSlot, none = PR_NONE;
  const m = d.met;
  const nowH = Math.floor(Date.now() / 1000 / HOUR) * HOUR;
  // Measured: the latest reading at now (with its age), the hour's reading at a past time, nothing ahead.
  const last: W | null = AT == null && m?.last?.wind_kt != null ? [m.last.dir_deg, m.last.wind_kt, m.last.gust_kt] : null;
  const atHour: W | null = AT != null && Number.isFinite(m?.wind?.at(AT) ?? NaN) ? [m!.dir?.at(AT), m!.wind!.at(AT), m!.gust?.at(AT)] : null;
  const measured = last
    ? slot("Measured", `${wind(last)} <small class="pr-t">${ago(m!.last!.time).replace(" ago", "")}</small>`, `Measured ${ago(m!.last!.time)}: ${words(last)}`)
    : atHour
      ? slot("Measured", wind(atHour), `Measured at this hour: ${words(atHour)}`)
      : slot("Measured", none, (AT ?? nowH) > nowH ? "Ahead of now: not yet measured" : "No reading at this hour");
  const t = AT ?? nowH;
  const run = chosenRun(d.meta.id);
  const fixed = run != null ? runForecastAt(d.meta.id, run, t) : null;
  const f = fixed ?? forecastAt(d.meta.id, t);
  // The fixed run may end before the hour (most runs reach 18 h): then the newest run that reaches it, marked "*".
  const short = run != null && !fixed && f;
  const runName = (issue: number) => fmtRun.format(new Date(issue * 1000));
  const forecast = f
    ? slot("HRRR", `${wind([f.dir, f.spd, f.gust])} <small class="pr-t">${runName(f.issue).replace(/^\w+, /, "")}${short ? "*" : ""}</small>`,
        `HRRR, the ${runName(f.issue)} run: ${words([f.dir, f.spd, f.gust])}${short ? `; the ${runName(run!)} run you fixed ends before this hour` : ""}`)
    : (() => {
        const gf = t >= nowH ? gfsAt(d.meta.id, t) : null;
        return gf
          ? slot("GFS", `${wind([gf.dir, gf.spd, gf.gust])} <small class="pr-t">${runName(gf.issue).replace(/^\w+, /, "")}</small>`, `GFS, the ${runName(gf.issue)} run: ${words([gf.dir, gf.spd, gf.gust])}`)
          : slot("HRRR", none, "No HRRR run reaches this hour");
      })();
  return [measured, forecast];
}

/** The waterway's own page (/long-island-sound/) keeps to the waterway as a whole: the map, the tables, the outlook and
 * the wind across it. Each station's plots are on its own page, listed below the map; the Rivers, Turbidity, Bottom and
 * Current meters views are already the whole waterway's and keep their sections. A waterway without station pages
 * shows every section. */
const soundWide = () => !!PAGES && !!CFG.stationPages && !STATION_ID && !EMBED && !VIRTUAL && VK !== "rivers" && VK !== "turbidity" &&
  VK !== "bottom" && VK !== "meters";

/** The station pages of the view on screen, by group, as links in place of the sections. */
function stationIndexHtml(stations: StationData[]): string {
  const sp = CFG.stationPages!;
  const kinds: StationData["kind"][] = VK === "tides" ? ["shore", "meter", "prediction"] : VK === "wind" ? ["buoy", "shore", "airport"] : ["buoy", "shore"];
  const titles = CFG.groups as unknown as Record<string, string | undefined>;
  const groups = kinds
    .map((k) => {
      const list = stations.filter((d) => d.kind === k && hasView(d, VK) && sp.views[d.kind]?.length);
      return list.length
        ? `<p class="si-group">${escHtml(titles[k] ?? k)}</p><p class="si-list">${list.map((d) => `<a href="${placeUrl(d.meta.id)}" data-place="${d.meta.id}">${escHtml(d.meta.name)}</a>`).join("")}</p>`
        : "";
    })
    .join("");
  return groups ? `<h2 class="station-group">Station pages</h2><p class="si-note">Each station's readings and plots are on its own page.</p>${groups}` : "";
}

/** The places row: the waterway, the stations shown as their own links, and a menu of the rest, in groups; the current one
 * marked. Drawn as stations join. */
function drawPlaces(): void {
  const box = document.getElementById("places");
  const sp = CFG.stationPages;
  if (!box || !PAGES || !sp) return;
  const here = (id: string | null) => (id === STATION_ID ? ' aria-current="page"' : "");
  const link = (id: string | null, label: string) => `<a class="tab place" href="${placeUrl(id)}" data-place="${id ?? ""}"${here(id)}>${escHtml(label)}</a>`;
  const withPage = STATIONS.filter((d) => sp.views[d.kind]?.length);
  const groups = sp.menu
    .map((g) => ({ title: g.title, list: withPage.filter((d) => g.kinds.includes(d.kind)) }))
    .filter((g) => g.list.length);
  const current = groups.flatMap((g) => g.list).find((d) => d.meta.id === STATION_ID);
  // The Current meters view: the menu lists the current meters, not the buoys, so the stations offered are the open
  // one's peers.
  const meters = VK === "meters" ? METERS?.menuHtml() ?? null : null;
  const menu = meters ?? (groups.length
    ? `<details class="place-menu"><summary class="tab${current ? " current" : ""}">${escHtml(current?.meta.name ?? "Stations")}</summary><div class="place-pop">${groups
        .map((g) => `<p class="place-group">${escHtml(g.title)}</p>${g.list.map((d) => `<a href="${placeUrl(d.meta.id)}" data-place="${d.meta.id}"${here(d.meta.id)}>${escHtml(d.meta.name)}</a>`).join("")}`)
        .join("")}</div></details>`
    : "");
  box.innerHTML = link(null, CFG.name) + (meters ? "" : withPage.filter((d) => sp.chips.includes(d.kind)).map((d) => link(d.meta.id, d.meta.name)).join("")) + menu;
  // The top bar's picker: the place in words, and the same places as one list under it.
  const pick = document.getElementById("place-pick");
  const panel = document.getElementById("place-panel");
  if (!pick || !panel) return;
  pick.hidden = false;
  const mg = meters ? METERS?.menuGroups() ?? null : null; // the Current meters view: its meters, as in the band's menu
  pick.querySelector(".vm-current")!.textContent = mg ? (mg.name === "Current meters" ? CFG.name : mg.name) : STATION_ID ? ([...STATIONS, ...riverSecs()].find((d) => d.meta.id === STATION_ID)?.meta.name ?? VIRTUAL?.meta.name ?? STATION_ID) : CFG.name;
  const item = (id: string | null, label: string) => `<a href="${placeUrl(id)}" data-place="${id ?? ""}"${here(id)}>${escHtml(label)}</a>`;
  const chips = withPage.filter((d) => sp.chips.includes(d.kind));
  panel.innerHTML = mg ? item(null, CFG.name) + mg.html :
    item(null, CFG.name) +
    (chips.length ? `<p class="place-group">Buoys</p>${chips.map((d) => item(d.meta.id, d.meta.name)).join("")}` : "") +
    groups.map((g) => `<p class="place-group">${escHtml(g.title)}</p>${g.list.map((d) => item(d.meta.id, d.meta.name)).join("")}`).join("");
}

/** Where the place and the view are chosen: the band under the masthead on a wide screen; once it has scrolled away,
 * and always on a phone, the top bar's two pickers ("Execution Rocks ⌄ · Wind & waves ⌄"). */
function wireCompact(): void {
  const band = document.querySelector<HTMLElement>(".pick-band");
  const bar = document.querySelector<HTMLElement>(".topbar");
  const phone = window.matchMedia("(max-width: 560px)");
  let queued = false;
  const check = () => {
    queued = false;
    const away = !!band && (band.offsetParent === null || band.getBoundingClientRect().bottom <= (bar?.offsetHeight ?? 0)); // hidden (a plot page) or scrolled past
    document.documentElement.classList.toggle("sel-compact", phone.matches || away);
  };
  const queue = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(check);
  };
  window.addEventListener("scroll", queue, { passive: true });
  window.addEventListener("resize", queue);
  phone.addEventListener("change", queue);
  check();
}

/** On a phone the masthead is one line (the waterway and "Not for navigation"); its (i) opens the rest: the byline,
 * the data notice and the boat, and the caveat in full. */
function wireMast(): void {
  const mast = document.querySelector<HTMLElement>(".mast");
  const btn = mast?.querySelector<HTMLButtonElement>(".mast-more");
  btn?.addEventListener("click", () => btn.setAttribute("aria-expanded", String(mast!.classList.toggle("open"))));
}

/** Place links carry the page's time and view at the moment they are followed; the menu closes on a click outside it
 * or Escape; a station's name in the table opens its page. */
function wirePlaces(): void {
  const plain = (e: MouseEvent) => e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
  const pick = document.getElementById("place-pick");
  const panel = document.getElementById("place-panel");
  const setPanel = pick && panel ? dropDown(pick, panel) : null;
  document.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    const a = t.closest<HTMLAnchorElement>("a[data-place]");
    const menu = document.querySelector<HTMLDetailsElement>(".place-menu");
    if (menu?.open && (!menu.contains(t) || a)) menu.open = false;
    if (a && panel?.contains(a)) setPanel?.(false);
    if (!a) return;
    if (PLOT_PAGE) {
      // A plot page: the same plot at the place picked, where it has one, else the place's own page (the overview has
      // no plot pages), loaded in full.
      const to = a.dataset.place || null;
      const d = to ? STATIONS.find((s) => s.meta.id === to) : undefined;
      const same = d && EMBED && shows(d, EMBED) && plotPageUrl(d.meta.id, EMBED);
      a.href = same || placeUrl(to);
      // In full screen, the same plot at the place picked comes in place, keeping full screen.
      if (same && d && document.fullscreenElement && plain(e) && !VIRTUAL) {
        e.preventDefault();
        if (d.meta.id !== STATION_ID) deckPlace(d.meta.id);
      }
      return;
    }
    a.href = placeUrl(a.dataset.place || null);
    if (plain(e) && goToPlace) {
      e.preventDefault();
      void goToPlace(a.dataset.place || null, true);
    }
  }, true);
  document.addEventListener("keydown", (e) => {
    const menu = document.querySelector<HTMLDetailsElement>(".place-menu");
    if (e.key === "Escape" && menu?.open) {
      menu.open = false;
      menu.querySelector("summary")?.focus();
    }
  });
  document.getElementById("status")?.addEventListener("click", (e) => {
    const a = (e.target as HTMLElement).closest<HTMLAnchorElement>('th a[href^="#"]');
    const id = a?.getAttribute("href")?.slice(1);
    if (!a || !id || id === STATION_ID || !hasPage(id)) return;
    e.preventDefault();
    e.stopPropagation();
    if (plain(e) && goToPlace) void goToPlace(id, true);
    else if (plain(e)) location.assign(placeUrl(id));
    else window.open(placeUrl(id), "_blank");
  }, true);
}

/** A station's page names it: the waterway above, the station in the wordmark and the title, and its own address as
 * the canonical one. An unknown station goes back to the overview. */
function markStationPage(): void {
  const top = document.querySelector(".wm-top");
  const bottom = document.querySelector(".wm-bottom");
  const canonical = document.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  MAST ??= { top: top?.textContent ?? "", bottom: bottom?.textContent ?? "", title: document.title, canonical: canonical?.href ?? "" };
  document.body.classList.toggle("on-station", !!STATION_ID); // a phone's masthead keeps the waterway's line only
  if (!STATION_ID) {
    if (top) top.textContent = MAST.top;
    if (bottom) bottom.textContent = MAST.bottom;
    document.title = MAST.title;
    if (canonical) canonical.href = MAST.canonical;
    return;
  }
  if (VIRTUAL) {
    // A virtual buoy: kept out of search results (as the Worker's header says), its canonical address the waterway's.
    if (top) top.textContent = CFG.name.toUpperCase();
    if (bottom) bottom.textContent = VIRTUAL.meta.name.replace(/°/g, "").toUpperCase();
    document.title = `${VIRTUAL.meta.name}${PLOT_PAGE && EMBED ? `, ${FIGS[EMBED].title.toLowerCase()}` : ""} (virtual buoy) | ${CFG.name} (alpha) | longhorizon.blue`;
    if (!document.querySelector('meta[name="robots"]')) document.head.insertAdjacentHTML("beforeend", '<meta name="robots" content="noindex, nofollow">');
    return;
  }
  // A gauge has plot pages only, which keep the waterway's canonical address.
  const gauge = PLOT_PAGE && isGauge(STATION_ID);
  const d = [...STATIONS, ...(gauge ? riverSecs() : [])].find((s) => s.meta.id === STATION_ID);
  if (!d || !(hasPage(d.meta.id) || gauge)) {
    location.replace(placeUrl(null));
    return;
  }
  if (top) top.textContent = CFG.name.toUpperCase();
  if (bottom) bottom.textContent = d.meta.name.toUpperCase();
  document.title = `${PLOT_PAGE && EMBED ? `${d.meta.name}, ${FIGS[EMBED].title.toLowerCase()}` : d.meta.name} | ${CFG.name} (alpha) | longhorizon.blue`;
  // A plot page's canonical address is its station's page (one page per station for search engines).
  if (canonical && MAST.canonical && !gauge) canonical.href = new URL(`${d.meta.id.toLowerCase()}/`, MAST.canonical).href;
}

/** The Current meters view's full station view names its station as a station's page does (markStationPage): the
 * waterway above, the station in the wordmark and the title. null gives the page's own back. The overview only: a
 * station's page keeps its own. */
function markMeterStation(name: string | null): void {
  if (STATION_ID) return;
  const top = document.querySelector(".wm-top");
  const bottom = document.querySelector(".wm-bottom");
  const canonical = document.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  MAST ??= { top: top?.textContent ?? "", bottom: bottom?.textContent ?? "", title: document.title, canonical: canonical?.href ?? "" };
  document.body.classList.toggle("on-station", !!name); // a phone's masthead keeps the waterway's line only
  if (top) top.textContent = name ? CFG.name.toUpperCase() : MAST.top;
  if (bottom) bottom.textContent = name ? name.replace(/°/g, "").toUpperCase() : MAST.bottom;
  document.title = name ? `${name} | ${CFG.name} (alpha) | longhorizon.blue` : MAST.title;
}

/** The station an address is for (null on the overview). */
function placeFromPath(): string | null {
  const seg = PAGES && location.pathname.startsWith(PAGES.base) ? location.pathname.slice(PAGES.base.length).split("/")[0] : "";
  return seg && seg.toLowerCase() !== "meters" ? seg.toUpperCase() : null; // <base>meters/<id>/: a current meter, not a station
}

/** The current meter an address names (<base>meters/<id>/, as waterway/meters-view.ts writes it), "" for <base>meters/
 * alone, or null for any other address. */
function meterFromPath(): string | null {
  if (!PAGES || !location.pathname.startsWith(`${PAGES.base}meters/`)) return null;
  const m = /^([a-z0-9-]{2,24})\/?$/i.exec(location.pathname.slice(PAGES.base.length + "meters/".length));
  return m ? m[1].toLowerCase() : "";
}

/** The view buttons a page offers: the waterway's, and of those a station's own (null: all of them); the one on
 * screen marked. */
function showViews(views: VarKey[] | null): void {
  const buttons = document.querySelectorAll<HTMLButtonElement>(".var-switch [data-var]");
  buttons.forEach((b) => {
    const k = b.dataset.var as VarKey;
    b.hidden = !CFG.views.includes(k) || (!!views && !views.includes(k));
    b.setAttribute("aria-pressed", String(b.dataset.var === VK));
  });
  const current = document.querySelector(".view-menu .vm-current");
  if (current) current.textContent = [...buttons].find((b) => b.dataset.var === VK)?.textContent ?? "";
}

/** On a station's page, our photo of it (where we have one) under its row in the table, with when it was taken and the
 * credit. */
function stationPhoto(): string {
  const d = STATION_ID ? STATIONS.find((s) => s.meta.id === STATION_ID) : undefined;
  const ph = d && CFG.photos?.[d.meta.id];
  if (d?.kind === "buoy" && !ph) {
    // An ask for one: a message to the waterway's address, with what the credit needs.
    const mail = `mailto:${CFG.collect.mailTo}?subject=${encodeURIComponent(`Photo: ${d.meta.name}`)}&body=${encodeURIComponent(`A photo of the ${d.meta.name} buoy, attached.

Taken (month and year): 
Credit as: 
`)}`;
    return `<figure class="station-photo none"><div class="photo-none"><span>No photo of this buoy yet</span><a href="${escHtml(mail)}">Send us a photo</a></div></figure>`;
  }
  if (!ph || !d) return "";
  return `<figure class="station-photo"><img src="${ph.src}" alt="${escHtml(ph.alt)}" decoding="async" title="Tap for the whole photo"><figcaption>${escHtml(d.meta.name)}, ${escHtml(ph.when)}. Photo: Long Horizon Observatory.</figcaption></figure>`;
}

/** What a waterway brings to the page besides its config: its data adapter, the prompt template, each station's About,
 * the shore table under the overview (if it has one), and a diagram for the tides view (if it has one). */
export interface PageParts {
  adapter: Adapter;
  promptTemplate: string;
  stationAbout(d: StationData, page: { recordLine(d: StationData, perDepth: string): string; isQuiet(d: StationData): boolean }): string;
  gaugeAbout(d: StationData): string;
  shoreTable(): string;
  shoreData(u: unknown): void;
  diagram?: { configure(host: { stations(): StationData[]; redrawTable(): void }): void; sync(): void };
  /** The Bottom view (waterway/fleet-view.ts), on the pages that offer it: loaded when the view is first opened. */
  bottom?: () => Promise<typeof import("./fleet-view")>;
  /** The Current meters view (waterway/meters-view.ts), likewise. */
  meters?: () => Promise<typeof import("./meters-view")>;
}

/** Mount the page for a waterway: its config and its parts, then the page as it loads. */
export function mountWaterwayPage(config: StationDataWaterway, parts: PageParts, opts: { stationPages?: { base: string } } = {}): void {
  CFG = config;
  PARTS = parts;
  A = parts.adapter;
  PAGES = opts.stationPages ?? null;
  STATION_ID = placeFromPath();
  METER_PATH = PARTS.meters && CFG.views.includes("meters") ? meterFromPath() : null;
  // A point's address (<base>at/<lat>,<lon>/): its virtual buoy, at the rounded address; outside the waterway's box,
  // the overview.
  if (PAGES && CFG.virtual && location.pathname.startsWith(`${PAGES.base}at/`)) {
    const at = virtualFromPath(location.pathname, PAGES.base, CFG.virtual.box);
    if (!at) {
      location.replace(PAGES.base);
      return;
    }
    VIRTUAL = makeVirtual(at.lat, at.lon);
    STATION_ID = VIRTUAL_ID;
    // A plot page under the point (at/<lat>,<lon>/wind/) where it has one; any other slug, the point's page.
    VIRTUAL_SLUG = VIRTUAL_PLOTS.has(at.slug) ? at.slug : "";
    const path = `${virtualPath(PAGES.base, at.lat, at.lon)}${VIRTUAL_SLUG ? `${VIRTUAL_SLUG}/` : ""}`;
    if (location.pathname !== path) history.replaceState(null, "", `${path}${location.search}${location.hash}`);
  }
  configureVirtual({ places: () => STATIONS.map((d) => d.meta), stationUrl: (id) => placeUrl(id), waves: CFG.fields.waves });
  if (PAGES) wirePlaces();
  // A station photo held short on an upright phone opens whole on a tap, and folds on another (places.css).
  document.addEventListener("click", (e) => {
    const img = (e.target as HTMLElement).closest(".station-photo img");
    if (img) img.closest(".station-photo")?.classList.toggle("open");
  });
  wireMast();
  DATA = CFG.data;
  // A plot page's address names its plot after the station (/long-island-sound/exrx/wind/).
  const slug = VIRTUAL ? VIRTUAL_SLUG : PAGES && STATION_ID ? location.pathname.slice(PAGES.base.length).split("/")[1]?.toLowerCase() : "";
  PLOT = slug ? PLOT_PAGES[slug] ?? null : null;
  // An earlier address of a plot's page: the plot's own, in place (the time, view and the rest of the link kept).
  if (PLOT?.alias && STATION_ID) history.replaceState(history.state, "", `${plotUrl(STATION_ID, PLOT.alias)}${location.search}${location.hash}`);
  PLOT_DEPTH = (LINK.get("depth") ?? "").toUpperCase();
  // A river gauge's plot page (/long-island-sound/conn/flow/): the gauge's figure, in the Rivers view.
  const gauge = !!PLOT && isGauge(STATION_ID);
  let fig: string | null;
  ({ fig, station: EMBED_STATION, page: PLOT_PAGE } = embedMode(LINK, CFG.defaults.embedStation, PLOT && STATION_ID ? { fig: (gauge && PLOT.river) || PLOT.fig, station: STATION_ID } : null));
  if (PLOT_PAGE && canFullScreen()) wirePlotFullScreen();
  EMBED = fig as Kind | null;
  // The plot's view: the link's, if the plot is drawn in it, else its first (an embed by name: next48 in Wind, yoy in
  // Temperature).
  const linked = LINK.get("view") ?? "";
  if (!VIEW_ASKED && CFG.defaults.view) VK = CFG.defaults.view;
  if (gauge) VK = "rivers";
  else if (PLOT) VK = (PLOT.views.includes(linked) ? linked : PLOT.views[0]) as VarKey;
  else if (EMBED) VK = EMBED === "next48" ? "wind" : "temp";
  // The Waves view's map is now Wind & waves' default: its links and a remembered Waves view open Wind & waves.
  if (VK === "waves" && !CFG.views.includes("waves") && CFG.views.includes("wind")) VK = "wind";
  if (METER_PATH !== null) VK = "meters"; // a meter's address, or <base>meters/: the Current meters view
  // The waterway's views only: a link or a remembered view outside them opens the first, and the other buttons hide.
  if (!CFG.views.includes(VK)) VK = CFG.views[0];
  showViews(null);
  // A linked run ("run=2026102811", its UTC hour) stays the plot's run as the time moves.
  const runLink = /^(\d{4})(\d{2})(\d{2})(\d{2})$/.exec(LINK.get("run") ?? "");
  if (runLink && EMBED_STATION) chooseRun(EMBED_STATION, Date.UTC(+runLink[1], +runLink[2] - 1, +runLink[3], +runLink[4]) / 1000);
  if (PLOT_PAGE) wirePlotPage();
  wireCompact(); // after the plot page is known: it has no band, so its top bar shows the picker from the start
  OXYGEN_NOTE = `shading: under ${DO_LEVELS.anoxic} mg/L anoxic, under ${DO_LEVELS.hypoxic} hypoxic (${CFG.oxygenAuthority}), under ${DO_LEVELS.growth} below EPA's growth criterion`;
  fieldPick = (["sst", "chl", "kd490", "currents", "radar", "wind", "waves", "comfort"] as const).find((k) => k === LINK.get("layer") && published(k)) ?? viewDef(VK);
  if (!published("wat")) overlayWat = false;
  // Without HF radar (and its flood axis, drawn for the Sound) a virtual buoy's current is NECOFS alone.
  if (!published("radar")) FIGS.vcur = VCURRENT;
  if (!CFG.fields.waves.models.includes(waveModel) || !LINK.get("wm")) waveModel = CFG.fields.waves.models[0];
  configureData({ data: DATA, forecastPage: CFG.forecastPage, forecasts: CFG.forecasts });
  configureNwps(CFG.fields.waves.models.includes("nwps"), CFG.fields.waves.buoys === true);
  configureAdvisories(CFG.advisories.archive === true);
  OUTLOOK.pin = CFG.defaults.outlookStation;
  PARTS.diagram?.configure({ stations: () => STATIONS, redrawTable: () => statusGrid(STATIONS) });
  configureModels({
    view: () => VK,
    palette: () => P,
    waveSensor: wavesOf,
    wavePanel: (id) => panelsOf(id).waves,
    wavesText: wavesText,
    lastWave: lastWave,
    wavesPublished: (id) => !!A.WAVE_LIVE?.[id]?.published,
  });
  wireSuggest();
  wireHints();
  void main();
}
