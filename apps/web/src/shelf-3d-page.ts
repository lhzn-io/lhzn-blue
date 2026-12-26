/**
 * "Ocean models in 3D" (/northeast-shelf/ocean-models/3d/, unlisted): the ocean-models page's two models in a box of
 * the shelf, each in its own three.js pane (public/long-island-sound/currents-3d/pane/), side by side, over one survey
 * seabed: NECOFS's triangles on its own faceted bed, DOPPIO's 7 km cells on its own bed of one depth per cell. The
 * panes' cameras, exaggeration and layer choices move together; one slider (and a play button) steps both through the
 * latest forecast, each showing its latest record at or before the hour.
 *
 * Boxes (BOXES, as jobs shelf_pane.BOXES): Veatch Canyon by default; Pioneer with ?box=pioneer or the Box menu.
 * A box with archived weeks (Pioneer: Aug 11 to 18, 2022) offers them in the Period menu (?week=2022-08-11): the
 * models' archives (shelf_pane.publish_week) with the OOI Pioneer moorings' measured profiles (moorings.json) in both
 * views; streamlines are off there until asked for, since w.bin is a NECOFS week's largest file.
 *
 * Under the views, a seabed section across the box (the survey and both models' beds, as the views draw them), its
 * line drawn in both views.
 *
 * Data: the tile store's shelf/v1/3d/<box>/ (necofs/ and doppio/: mesh.json, nodes.f32, tri.u16, siglev.f32,
 * window.bin, from the shelf job's shelf_pane module; dem.json and dem.bin, from scripts/build-shelf-relief.py).
 */
import "./site.css";
import "./away-links";
import "./models-page.css";
import "./lis-3d-page.css";
import "./shelf-3d-page.css";
import { setPlayButton, timeTrack } from "@lhzn-io/timecharts/time-axis";
import { cornerMeans, plotExag, quadWeights, sampleAt, sectionSvg, summary, type DepthUnit, type Section } from "./shelf-section";
import { WU, setUnit } from "./waterway/units";

const PANE_BASE = "/long-island-sound/currents-3d/pane/";
const TILES = import.meta.env.DEV ? "/tiles/shelf/v1/" : "https://tiles.lhzn.blue/shelf/v1/";
const $ = (id: string) => document.getElementById(id)!;
const TZ = "America/New_York";
const PLAY_MS = 900;
const STEP = 2 * 3600; // the forecast's step, as on the 2D page

interface PaneState {
  cam?: number[];
  [k: string]: unknown;
}
interface Pane {
  setTime(t: number): void;
  setTheme(light: boolean): void;
  setUnits(unit: "kt" | "mph" | "ms"): void;
  getState(): PaneState;
  setState(s: PaneState): void;
  resetView(): void;
  setTrack(points: [number, number][] | null): void;
  drawTrack(on: boolean): void;
  getView(): number[] | null;
  depthMax(): number | null;
  hasLines(): boolean;
  dispose(): void;
}
interface PaneOpts {
  dataBase: string;
  demBase?: string;
  dem?: boolean;
  title?: boolean;
  place?: Record<string, unknown>;
  onReady?: (range: { t0: number; t1: number }) => void;
  onChange?: () => void;
  onTrackEdit?: (points: [number, number][], final: boolean) => void;
  moorings?: unknown;
  levelNote?: HTMLElement;
  touchScroll?: boolean; // phones: one finger scrolls the page, two fingers move the view
}

interface WeekDef {
  key: string; // the first day, UTC (shelf_pane.week_prefix)
  label: string;
  lede: string;
  from: { necofs: string; doppio: string }; // where each model's records come from, for its About text
  credit: string; // HTML, our own fixed text: the period's data credit under the views
  moorings?: boolean; // the OOI Pioneer moorings' profiles (moorings.json) in both views
}

interface BoxDef {
  key: string;
  label: string;
  lede: string; // HTML: the box's place links to the 2D page around it, and the section link to #section
  boxNote: string;
  origin: [number, number]; // the frame's origin (lon, lat), the box's center (jobs shelf_pane.BOXES)
  // The opening view (pane.js VIEW): from the west-southwest, so the section's line runs from the shelf on the left to
  // the slope on the right, as in the plot under the views; cx, cy 0 so both panes open on the box's center, whatever
  // their grids' extents; the distance scaled with the panes' shape (fitAspect).
  view: Record<string, number>;
  weeks?: WeekDef[];
  archiveOnly?: boolean; // archived periods only, no latest forecast (jobs shelf_pane.ARCHIVE_BOXES); opens on the first
}
const BOXES: BoxDef[] = [
  {
    key: "veatch",
    label: "Veatch Canyon",
    lede: "NECOFS and DOPPIO currents at <a href=\"/northeast-shelf/ocean-models/?bbox=-70.78,39.15,-68.38,40.65\">Veatch Canyon</a>, on the models' native grids. Each model's seabed is drawn against NOAA NCEI's Coastal Relief Model; <a href=\"#section\">the seabed section</a> plots each model's depth against the survey depth along a configurable line.",
    boxNote: "Box: 54 by 53 km, 39.66 to 40.14 N, 69.89 to 69.26 W.",
    origin: [-69.575, 39.9],
    view: { bearing: 250, horiz: 84000, height: 46500, ty: -9500, far: 400000, narrow: 1.9, fitAspect: 1, cx: 0, cy: 0 },
  },
  {
    key: "pioneer",
    label: "Pioneer moorings",
    lede: "NECOFS and DOPPIO currents around the <a href=\"/northeast-shelf/ocean-models/?bbox=-72.0,39.4,-69.6,40.9\">OOI Pioneer Array</a>, on the models' native grids. Each model's seabed is drawn against NOAA NCEI's Coastal Relief Model; <a href=\"#section\">the seabed section</a> plots each model's depth against the survey depth along a configurable line.",
    boxNote: "Box: 100 by 100 km, 39.7 to 40.6 N, 71.4 to 70.2 W.",
    origin: [-70.8, 40.15],
    view: { bearing: 250, horiz: 155000, height: 86000, ty: -9500, far: 700000, narrow: 1.9, fitAspect: 1, cx: 0, cy: 0 },
    weeks: [
      {
        key: "2022-08-11",
        label: "Aug 11 to 18, 2022, moorings",
        lede: "The New England shelf break around the OOI Pioneer Array, about 100 by 100 km, August 11 to 18, 2022: NECOFS's hindcast and DOPPIO's reanalysis, each on its own grid and its own seabed, over NOAA's survey seabed, 2-hourly, with six of the array's moored current profilers, hourly, at their own depths.",
        from: { necofs: "from SMAST's NECOFS hindcast for August 2022", doppio: "from the DOPPIO reanalysis" },
        credit: "<b>Aug 11 to 18, 2022:</b> NECOFS's hindcast (UMass Dartmouth SMAST) and DOPPIO's reanalysis; measured currents from the Ocean Observatories Initiative (OOI) Coastal Pioneer Array, funded by the U.S. National Science Foundation, through the OOI ERDDAP server.",
        moorings: true,
      },
    ],
  },
  {
    key: "slope",
    label: "Slope, archived periods",
    lede: "NECOFS and DOPPIO currents on the New England slope south of the <a href=\"/northeast-shelf/ocean-models/?bbox=-71.6,37.9,-68.9,40.3\">shelf break</a>, on the models' native grids, for archived periods only. Each model's seabed is drawn against NOAA NCEI's Coastal Relief Model; <a href=\"#section\">the seabed section</a> plots each model's depth against the survey depth along a configurable line.",
    boxNote: "Box: 117 by 200 km, 38.2 to 40.0 N, 70.95 to 69.60 W.",
    origin: [-70.275, 39.1],
    view: { bearing: 250, horiz: 300000, height: 165000, ty: -9500, far: 1300000, narrow: 1.9, fitAspect: 1, cx: 0, cy: 0 },
    archiveOnly: true,
    weeks: [
      {
        key: "2026-06-26",
        label: "Jun 26 to Jul 1, 2026",
        lede: "The New England slope south of the shelf break, about 117 by 200 km, June 26 to July 1, 2026: NECOFS's archive and DOPPIO's real-time forecast system, each on its own grid and its own seabed, over NOAA's survey seabed, 2-hourly.",
        from: { necofs: "from SMAST's NECOFS archive (GOM7 daily history)", doppio: "from DOPPIO's real-time forecast system" },
        credit: "<b>Jun 26 to Jul 1, 2026:</b> NECOFS's GOM7 daily archive (NECOFS/UMASSD, UMass Dartmouth SMAST) and DOPPIO's real-time forecast system (Rutgers University for MARACOOS), its best time series; the DOPPIO reanalysis ends in 2024.",
      },
      {
        key: "2026-07-03",
        label: "Jul 3 to 5, 2026",
        lede: "The New England slope south of the shelf break, about 117 by 200 km, July 3 to 5, 2026: NECOFS's archive and DOPPIO's real-time forecast system, each on its own grid and its own seabed, over NOAA's survey seabed, 2-hourly. NECOFS's archive has no records from 01 UTC July 1 to 00 UTC July 3.",
        from: { necofs: "from SMAST's NECOFS archive (GOM7 daily history)", doppio: "from DOPPIO's real-time forecast system" },
        credit: "<b>Jul 3 to 5, 2026:</b> NECOFS's GOM7 daily archive (NECOFS/UMASSD, UMass Dartmouth SMAST) and DOPPIO's real-time forecast system (Rutgers University for MARACOOS), its best time series; the DOPPIO reanalysis ends in 2024.",
      },
      {
        key: "2026-07-28",
        label: "Jul 28 to Aug 7, 2026",
        lede: "The New England slope south of the shelf break, about 117 by 200 km, July 28 to August 7, 2026: NECOFS's archive and DOPPIO's real-time forecast system, each on its own grid and its own seabed, over NOAA's survey seabed, 2-hourly.",
        from: { necofs: "from SMAST's NECOFS archive (GOM7 daily history)", doppio: "from DOPPIO's real-time forecast system" },
        credit: "<b>Jul 28 to Aug 7, 2026:</b> NECOFS's GOM7 daily archive (NECOFS/UMASSD, UMass Dartmouth SMAST) and DOPPIO's real-time forecast system (Rutgers University for MARACOOS), its best time series; the DOPPIO reanalysis ends in 2024.",
      },
    ],
  },
];
const BOX = BOXES.find((b) => b.key === new URLSearchParams(location.search).get("box")) ?? BOXES[0];
const WEEK_PARAM = "week";
const WEEK =
  BOX.weeks?.find((w) => w.key === new URLSearchParams(location.search).get(WEEK_PARAM)) ??
  (BOX.archiveOnly ? (BOX.weeks?.[0] ?? null) : null);
/** The models' files: the box's latest forecast, or an archived week's. The survey seabed is the box's either way. */
const DATA = WEEK ? `${TILES}3d/${BOX.key}/weeks/${WEEK.key}/` : `${TILES}3d/${BOX.key}/`;
const MOORINGS_ABOUT =
  "OOI Pioneer Array current profilers (ADCPs): one gold arrow per bin, hourly mean, 0 to 0.5 m/s (0.5 m/s draws 10 km long). Bins near the surface or failing quality checks are left out. Model: the model's u and v at the mooring. Difference: measured minus model. Four of the ten profilers have no data that week.";
const SEABED =
  "Survey: NOAA NCEI Coastal Relief Model at 150 m. Model: the model's own bed, in gray. Both: model depth minus survey depth in classes of 50 m, teal where the model is shallower, plum where deeper.";
const LINES =
  "Traced in 3D from u, v and w at the hour shown, seeded at 15, 50 and 85% of depth, evenly spaced in plan view. Colored by w (blue down, brown up) or by speed. Streamlets travel 30 minutes of flow per second. On Levels or Depth, lines follow the plane shown. A snapshot of the flow, not paths over time.";
const COMMON = {
  volume: true,
  allLayers: false,
  aboutLines: LINES,
  mast: false,
  curtains: {},
  panelLayers: false, // the layer choices are the page's (wireLayers); each view's panel keeps Vertical and Adjust
  lineOpacity: 0.3,
  exag: 8,
  exagMax: 40,
  view: BOX.view,
  demDepth: 3000,
  bedDiff: 200,
  aboutBed: SEABED,
  boxNote: BOX.boxNote,
  docs: {
    cells: "/docs/ocean-models/3d/#s3d-cells",
    lines: "/docs/layers/drawing-flow/#lines-3d",
    moorings: "/docs/processing/measured-currents/#meas-pioneer-3d",
    bed: "/docs/ocean-models/seabed/",
    exag: "/docs/ocean-models/3d/#s3d-exag",
  },
};
const MODELS = [
  {
    key: "necofs",
    label: "NECOFS",
    sub: "FVCOM GOM7 triangles",
    place: {
      ...COMMON,
      model: "NECOFS",
      title: "NECOFS",
      aria: "3D view of NECOFS model currents and seabed on the New England shelf break",
      credit: "Currents model: NECOFS/UMASSD (FVCOM GOM7, UMass Dartmouth SMAST). Seabed: NOAA NCEI.",
      aboutCells:
        "FVCOM GOM7 currents on the model's own triangles, colored by horizontal speed (log scale, cmocean tempo); slow water is clear. Volume: every fourth of the 45 sigma layers. Levels: one band, surface (0%) to bed (100%). Depth: a flat plane at a set depth, ending at the model's bed. 2-hourly records from the latest forecast.",
    },
  },
  {
    key: "doppio",
    label: "DOPPIO",
    sub: "ROMS 7 km cells",
    place: {
      ...COMMON,
      quads: true,
      model: "DOPPIO",
      title: "DOPPIO",
      aria: "3D view of DOPPIO model currents and seabed on the New England shelf break",
      credit: "Currents model: DOPPIO (ROMS, Rutgers University for MARACOOS). Seabed: NOAA NCEI.",
      aboutCells:
        "ROMS currents on the model's own 7 km cells, colored by horizontal speed (log scale, cmocean tempo); slow water is clear. Volume: every fourth of the 40 s-levels. Levels: one band, surface (0%) to bed (100%). Depth: a flat plane at a set depth, ending at the model's bed. 2-hourly records from the latest forecast.",
    },
  },
] as const;

/** A model's place in the panes: in an archived week, its records' source, streamlines off, the moorings' notes. */
function placeFor(m: (typeof MODELS)[number]): Record<string, unknown> {
  if (!WEEK) return m.place;
  return {
    ...m.place,
    aboutCells: m.place.aboutCells.replace("from the latest forecast", WEEK.from[m.key]),
    lines: false,
    arrowMPerMs: 20000,
    arrowWidth: 60,
    ...(WEEK.moorings
      ? { credit: `${m.place.credit} Measured currents: OOI Coastal Pioneer Array (NSF).`, aboutMoorings: MOORINGS_ABOUT }
      : {}),
  };
}

const fmtDay = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
const fmtEastern = new Intl.DateTimeFormat("en-US", { weekday: "short", hour: "numeric", minute: "2-digit", timeZone: TZ });
const hourUtc = (d: Date) => `${String(d.getUTCHours()).padStart(2, "0")}:00 UTC`;
const light = () => document.documentElement.dataset.theme === "light";

const panes: Pane[] = [];
const ranges: ({ t0: number; t1: number } | null)[] = [null, null];
let T0 = 0;
let N = 0;
let T: number | null = null;
let track: { redraw: () => void } | null = null;

function setTime(t: number): void {
  T = t;
  ($("slider") as HTMLInputElement).value = String(Math.round((t - T0) / STEP));
  const d = new Date(t * 1000);
  $("tlabel").innerHTML = `<b>${fmtDay.format(d)}, ${hourUtc(d)}</b> (${fmtEastern.format(d)} Eastern)${t > Date.now() / 1000 ? ", forecast" : ""}`;
  for (const p of panes) p.setTime(t);
}

let timer = 0;
function setPlaying(on: boolean): void {
  window.clearInterval(timer);
  setPlayButton($("play"), on);
  if (on) timer = window.setInterval(() => {
    setTime(T0 + ((Math.round(((T ?? T0) - T0) / STEP) + 1) % N) * STEP);
    timeChosen = true;
    writeViewUrl();
  }, PLAY_MS);
}

/** Once a pane knows its hours: the slider spans both models' (each pane holds its last record past its own end). */
function ready(i: number, r: { t0: number; t1: number }): void {
  ranges[i] = r;
  const got = ranges.filter((x): x is { t0: number; t1: number } => !!x);
  const t0 = Math.min(...got.map((x) => x.t0));
  const t1 = Math.max(...got.map((x) => x.t1));
  T0 = t0;
  N = Math.round((t1 - t0) / STEP) + 1;
  const slider = $("slider") as HTMLInputElement;
  slider.max = String(N - 1);
  if (!track) {
    track = timeTrack(slider, (v) => T0 + Math.round(v) * STEP);
    slider.addEventListener("input", () => {
      setPlaying(false);
      setTime(T0 + Number(slider.value) * STEP);
      timeChosen = true;
      writeViewUrl();
    });
    $("play").addEventListener("click", () => setPlaying($("play").getAttribute("aria-pressed") !== "true"));
  } else track.redraw();
  $("controls").hidden = false;
  layersReady();
  const now = WEEK ? t0 : Math.min(t1, Math.max(t0, t0 + Math.floor((Date.now() / 1000 - t0) / STEP) * STEP));
  setTime(T !== null && T >= t0 && T <= t1 ? T : now);
}

// The panes move together: a camera move or a panel choice in the pane last touched (a press, wheel, key or touch
// on it) is applied to the other. Only that pane leads: the other reports its own camera a frame later, from the
// view it was given, and passing that back would pull the leader to where it was a frame before (a drag that
// stutters). Reset in the leader (no camera in its state) resets the other too.
const SYNC_KEYS = ["profiles", "cellScale", "demLight", "level", "depth", "cells", "bed", "edges", "meshOpacity", "exag", "land", "lines", "lineColor", "lineDepth", "lineOpacity", "secLine"];
let leader = 0;
let lastSync = "";
function synced(from: number): void {
  if (from !== leader) return;
  const s = panes[from]?.getState();
  const other = panes[1 - from];
  if (!s || !other) return;
  // The section line's toggle in a view's panel and the one under the section are one choice.
  if (typeof s.secLine === "boolean" && s.secLine !== secShow) {
    secShow = s.secLine;
    const cb = document.querySelector<HTMLInputElement>("[data-sec-show]");
    if (cb) cb.checked = secShow;
  }
  const pick: PaneState = {};
  for (const k of SYNC_KEYS) if (s[k] !== undefined) pick[k] = s[k];
  showLayers();
  if (s.cam) pick.cam = s.cam;
  const key = JSON.stringify(pick);
  if (key === lastSync) return;
  lastSync = key;
  other.setState(pick);
  if (!s.cam) other.resetView();
}
// The layer choices, above the views: one set for both (each view's own panel keeps the vertical exaggeration, the
// opacities and Reset). The bar shows the first view's state; a choice goes to both views, then to the link.
const LAYER_BAR = () => $("layers");
function showLayers(): void {
  const s = panes[0]?.getState();
  if (!s) return;
  const bar = LAYER_BAR();
  bar.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-k]").forEach((el) => {
    const v = s[el.dataset.k ?? ""];
    if (v === undefined) return;
    if (el instanceof HTMLInputElement && el.type === "checkbox") el.checked = !!v;
    else el.value = String(v);
  });
  bar.querySelectorAll<HTMLElement>("[data-cm]").forEach((x) => (x.hidden = x.dataset.cm !== s.cells));
  bar.querySelector('[data-v="level"]')!.textContent = String(s.level);
  bar.querySelector('[data-v="depth"]')!.textContent = String(s.depth);
  // Under Levels or Depth the streamlines follow the plane shown, so their seed depth has no say.
  const plane = s.cells === "level" || s.cells === "depth";
  bar.querySelector<HTMLElement>("[data-sl-at]")!.hidden = plane;
  const pl = bar.querySelector<HTMLElement>("[data-sl-plane]")!;
  pl.hidden = !plane;
  pl.textContent = s.cells === "depth" ? "on the depth plane shown" : "on the level shown";
}
function wireLayers(moorings: boolean): void {
  const bar = LAYER_BAR();
  bar.querySelector<HTMLElement>('[data-lay="profiles"]')!.hidden = !moorings;
  const chose = (t: HTMLInputElement | HTMLSelectElement): void => {
    const k = t.dataset.k;
    if (!k) return;
    const v = t instanceof HTMLInputElement && t.type === "checkbox" ? t.checked : t instanceof HTMLInputElement && t.type === "range" ? Number(t.value) : t.value;
    for (const p of panes) p.setState({ [k]: v });
    if (k === "secLine") {
      secShow = !!v;
      const cb = document.querySelector<HTMLInputElement>("[data-sec-show]");
      if (cb) cb.checked = secShow;
    }
    showLayers();
    insetSoon();
    writeViewUrl();
  };
  bar.addEventListener("input", (e) => {
    const t = e.target as HTMLInputElement;
    if (t.type === "range") chose(t);
  });
  bar.addEventListener("change", (e) => {
    const t = e.target as HTMLInputElement | HTMLSelectElement;
    if (!(t instanceof HTMLInputElement && t.type === "range")) chose(t);
  });
  showLayers();
}
/** Once a view knows its data: the Depth slider's top (the deeper model's) and whether streamlines are offered. */
function layersReady(): void {
  const bar = LAYER_BAR();
  const top = Math.max(0, ...panes.map((p) => p.depthMax() ?? 0));
  const d = bar.querySelector<HTMLInputElement>('[data-k="depth"]')!;
  if (top) d.max = String(top);
  bar.querySelector<HTMLElement>('[data-lay="lines"]')!.hidden = !panes.some((p) => p.hasLines());
  bar.hidden = false;
  showLayers();
}
/** A link's camera on a pane narrower than the place's fitAspect (a phone in portrait): the eye pulled back from the
 * target as resetView pulls the opening view back, up to the place's narrow factor, so the box still fits. */
function fitSharedCam(s: PaneState): void {
  const c = s.cam;
  const el = $(`pane-${MODELS[0].key}`);
  const view = (placeFor(MODELS[0]).view ?? {}) as { fitAspect?: number; narrow?: number };
  if (!c || !view.fitAspect || !el.clientWidth || !el.clientHeight) return;
  const d = Math.min(view.narrow ?? 1, Math.max(1, view.fitAspect / (el.clientWidth / el.clientHeight)));
  if (d === 1) return;
  s.cam = [0, 1, 2].map((k) => c[k + 3] + (c[k] - c[k + 3]) * d).concat(c.slice(3));
}
function wireLeader(el: HTMLElement, i: number): void {
  for (const ev of ["pointerdown", "wheel", "keydown", "touchstart"]) el.addEventListener(ev, () => (leader = i), { capture: true, passive: true });
}

// ---- The seabed section under the views: a line the reader draws, or the default through the box's center down the
// survey's mean slope (a plane fitted to the views' seabed grid), from edge to edge. Sampled every SEC_STEP m. Each bed as the views draw it: the
// survey grid (bilinear), NECOFS's node depths inside each triangle, DOPPIO's as the model sees it (quadBed: the
// cell's depth at its center, its neighbors' means at its corners); each model's drawn bands at rest from siglev.f32.
const SEC_STEP = 100;
const EARTH_M = 6371000;
interface Dem {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  nx: number;
  ny: number;
  scale: number;
  nodata: number;
  sources: string[];
  z: Int16Array;
}
interface Bed {
  nodes: Float32Array; // east, north, depth (m) per node
  tri: Uint16Array;
  sig: Float32Array | null; // per drawn interface and node, surface first
  n: number;
}
const getBuf = async (url: string) => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.arrayBuffer();
};
async function loadDem(base: string): Promise<Dem> {
  const [m, b] = await Promise.all([fetch(`${base}dem.json`).then((r) => r.json()), getBuf(`${base}dem.bin`)]);
  return { ...m, sources: m.sources ?? [], z: new Int16Array(b) };
}
async function loadBed(base: string): Promise<Bed> {
  const m = await fetch(`${base}mesh.json`).then((r) => r.json());
  const [nodes, tri, sig] = await Promise.all([getBuf(base + m.files.nodes), getBuf(base + m.files.tri), m.files.siglev ? getBuf(base + m.files.siglev) : null]);
  return { nodes: new Float32Array(nodes), tri: new Uint16Array(tri), sig: sig ? new Float32Array(sig) : null, n: m.nodes };
}
/**
 * DOPPIO's bed and levels as the model sees them (pane.js does the same for the views): its file gives each cell's
 * four corners (nodes 4c to 4c + 3) the cell's own depth and levels; here each corner takes the mean over the water
 * cells that meet there (ROMS's psi points), the cell's own values staying at its center.
 */
interface Quads {
  cellH: Float32Array;
  cornerH: Float32Array;
  cellSig: Float32Array | null; // per level and cell
  cornerSig: Float32Array | null; // per level and node
  levels: number;
}
function quadBed(b: Bed): Quads {
  const C = b.n >> 2;
  const grp = new Int32Array(b.n), at = new Map<string, number>();
  for (let i = 0; i < b.n; i++) {
    const k = `${Math.round(b.nodes[3 * i])},${Math.round(b.nodes[3 * i + 1])}`;
    let g = at.get(k);
    if (g === undefined) at.set(k, (g = at.size));
    grp[i] = g;
  }
  // Means over the cells at each place, then back to every node there.
  const G = at.size, toNode = (m: Float32Array) => Float32Array.from(grp, (g) => m[g]);
  const cellH = Float32Array.from({ length: C }, (_, c) => b.nodes[3 * 4 * c + 2]);
  const cornerH = toNode(cornerMeans(G, C, (c, j) => grp[4 * c + j], (c) => cellH[c]));
  const L = b.sig ? b.sig.length / b.n : 0;
  let cellSig: Float32Array | null = null, cornerSig: Float32Array | null = null;
  if (b.sig && L) {
    const sig = b.sig, cs = new Float32Array(L * C), ns = new Float32Array(L * b.n);
    for (let k = 0; k < L; k++) {
      for (let c = 0; c < C; c++) cs[k * C + c] = sig[k * b.n + 4 * c];
      ns.set(toNode(cornerMeans(G, C, (c, j) => grp[4 * c + j], (c) => cs[k * C + c])), k * b.n);
    }
    cellSig = cs;
    cornerSig = ns;
  }
  return { cellH, cornerH, cellSig, cornerSig, levels: L };
}
function demAt(d: Dem, e: number, n: number): number {
  const x = ((e - d.x0) / (d.x1 - d.x0)) * (d.nx - 1), y = ((n - d.y0) / (d.y1 - d.y0)) * (d.ny - 1);
  if (!(x >= 0 && y >= 0 && x <= d.nx - 1 && y <= d.ny - 1)) return NaN;
  const i = Math.min(d.nx - 2, Math.floor(x)), j = Math.min(d.ny - 2, Math.floor(y)), tx = x - i, ty = y - j;
  const at = (a: number, b: number) => (d.z[b * d.nx + a] === d.nodata ? NaN : d.z[b * d.nx + a] * d.scale);
  return (1 - ty) * ((1 - tx) * at(i, j) + tx * at(i + 1, j)) + ty * ((1 - tx) * at(i, j + 1) + tx * at(i + 1, j + 1));
}
/** The triangle holding a point and its weights, or -1: the hint (the last sample's) first, then a scan (the boxes
 * hold a few thousand triangles). */
function locate(b: Bed, e: number, n: number, w: number[], hint = -1): number {
  const P = b.nodes, T = b.tri, nT = T.length / 3;
  const inside = (k: number): boolean => {
    const a = 3 * T[3 * k], c = 3 * T[3 * k + 1], d = 3 * T[3 * k + 2];
    const ax = P[a], ay = P[a + 1];
    const bx = P[c] - ax, by = P[c + 1] - ay, cx = P[d] - ax, cy = P[d + 1] - ay;
    const px = e - ax, py = n - ay;
    if (px < Math.min(0, bx, cx) || px > Math.max(0, bx, cx) || py < Math.min(0, by, cy) || py > Math.max(0, by, cy)) return false;
    const det = bx * cy - cx * by;
    if (!det) return false;
    const w1 = (px * cy - cx * py) / det, w2 = (bx * py - px * by) / det, w0 = 1 - w1 - w2;
    if (!(w0 >= -1e-9 && w1 >= -1e-9 && w2 >= -1e-9)) return false;
    [w[0], w[1], w[2]] = [w0, w1, w2];
    return true;
  };
  if (hint >= 0 && hint < nT && inside(hint)) return hint;
  for (let k = 0; k < nT; k++) if (inside(k)) return k;
  return -1;
}
interface Line3 {
  sec: Section;
  pts: [number, number][]; // its ends, east and north m, as the views have them
  run: [number, number][]; // the same, in the plot's order: the shallower end first
  bearing: number;
  custom: boolean; // moved from the default line
}
interface Beds {
  dem: Dem;
  nec: Bed;
  dop: Bed;
  dq: Quads;
}
type Ends = [number, number][];
/** The default line: through the box's center (0, 0), down the survey's mean slope, from edge to edge, 1% inside. */
function defaultEnds(dem: Dem): Ends {
  // The survey's mean slope: least squares z = a + b e + c n over the grid's water cells (every second one).
  let s1 = 0, se = 0, sn = 0, see = 0, snn = 0, sen = 0, sz = 0, sze = 0, szn = 0;
  for (let j = 0; j < dem.ny; j += 2) for (let i = 0; i < dem.nx; i += 2) {
    const v = dem.z[j * dem.nx + i];
    if (v === dem.nodata || v >= 0) continue;
    const e = dem.x0 + ((dem.x1 - dem.x0) * i) / (dem.nx - 1), n = dem.y0 + ((dem.y1 - dem.y0) * j) / (dem.ny - 1), z = v * dem.scale;
    s1++; se += e; sn += n; see += e * e; snn += n * n; sen += e * n; sz += z; sze += z * e; szn += z * n;
  }
  const Cee = see - (se * se) / s1, Cnn = snn - (sn * sn) / s1, Cen = sen - (se * sn) / s1, Cze = sze - (sz * se) / s1, Czn = szn - (sz * sn) / s1;
  const det = Cee * Cnn - Cen * Cen;
  let ux = 0, uy = -1; // north to south where there is no slope
  if (s1 > 10 && det) {
    const b = (Cze * Cnn - Czn * Cen) / det, c = (Czn * Cee - Cze * Cen) / det, len = Math.hypot(b, c);
    if (len > 1e-6) [ux, uy] = [-b / len, -c / len];
  }
  const lim = (lo: number, hi: number, u: number) => (Math.abs(u) < 1e-9 ? Infinity : Math.min(Math.abs(lo / u), Math.abs(hi / u)));
  const t = 0.99 * Math.min(lim(dem.x0, dem.x1, ux), lim(dem.y0, dem.y1, uy));
  return [[-ux * t, -uy * t], [ux * t, uy * t]];
}
/** Each bed sampled every SEC_STEP m from the shallower end (by the survey) to the other, as the plot reads. */
function sampleLine(b: Beds, pts: Ends, custom: boolean): Line3 {
  const { dem, nec, dop, dq } = b;
  const za = demAt(dem, pts[0][0], pts[0][1]), zb = demAt(dem, pts[1][0], pts[1][1]);
  const run: Ends = zb > za ? [pts[1], pts[0]] : [pts[0], pts[1]]; // z up: the greater, the shallower
  const [[e0, n0], [e1, n1]] = run, L = Math.hypot(e1 - e0, n1 - n0), ux = (e1 - e0) / L, uy = (n1 - n0) / L;
  const nS = Math.floor(L / SEC_STEP) + 1;
  const sec: Section = { km: [], survey: [], necofs: [], doppio: [], sigma: [], sigmaD: [], bearing: 0, sources: dem.sources, at: [0, 0] };
  const w = [0, 0, 0];
  const dC = dop.n >> 2;
  let k = -1, kd = -1;
  for (let q = 0; q < nS; q++) {
    const s = q * SEC_STEP, e = e0 + ux * s, n = n0 + uy * s;
    sec.km.push(s / 1000);
    sec.survey.push(demAt(dem, e, n));
    k = locate(nec, e, n, w, k);
    let h = NaN;
    let sig: number[] | null = null;
    if (k >= 0) {
      const v = [0, 1, 2].map((j) => nec.tri[3 * k + j]);
      h = v.reduce((a, nd, j) => a + w[j] * nec.nodes[3 * nd + 2], 0);
      const sg = nec.sig;
      if (sg) sig = Array.from({ length: sg.length / nec.n }, (_, l) => v.reduce((a, nd, j) => a + w[j] * sg[l * nec.n + nd], 0));
    }
    sec.necofs.push(-h);
    sec.sigma.push(sig);
    // DOPPIO: the triangle found names the cell (2c and 2c + 1); then the cell's four triangles about its center.
    kd = locate(dop, e, n, w, kd);
    const c = kd >= 0 ? kd >> 1 : -1, nd = [0, 1, 2, 3].map((j) => 4 * c + j);
    const qw = c >= 0 ? quadWeights(e, n, nd.map((i) => dop.nodes[3 * i]), nd.map((i) => dop.nodes[3 * i + 1])) : null;
    const mix = (corner: (i: number) => number, center: number) =>
      qw![0] * corner(nd[0]) + qw![1] * corner(nd[1]) + qw![2] * corner(nd[2]) + qw![3] * corner(nd[3]) + qw![4] * center;
    sec.doppio.push(qw ? -mix((i) => dq.cornerH[i], dq.cellH[c]) : NaN);
    const { cornerSig: cs, cellSig: ks } = dq;
    sec.sigmaD!.push(qw && cs && ks ? Array.from({ length: dq.levels }, (_, l) => mix((i) => cs[l * dop.n + i], ks[l * dC + c])) : null);
  }
  sec.bearing = ((Math.atan2(ux, uy) * 180) / Math.PI + 360) % 360;
  return { sec, pts: pts.map((p) => [p[0], p[1]]), run: run.map((p) => [p[0], p[1]]), bearing: sec.bearing, custom };
}

// ---- The section is the reader's to cut. It opens hidden, with a button: Cut a section puts both views in draw mode
// (pane.js drawTrack: the next drag on the survey grid draws the line instead of turning the camera); on a phone a
// drag across the plan view under the views draws it too, without the button. "Use the downslope line" gives the
// default. Once drawn, a drag on the line's ends or middle (either view, or the plan view) moves it: the beds are
// resampled, the line moved in the other views and the plot redrawn, once a frame. The beds load on the first cut.
// The ends go in the link on release (?sec= east, north of each end in km from the box's center), so a link opens
// on its section. Close hides it again.
type SecMode = "hidden" | "drawing" | "shown";
let secMode: SecMode = "hidden";
let demG: Dem | null = null;
let beds: Beds | null = null;
let bedsP: Promise<Beds | null> | null = null;
let defEnds: Ends | null = null;
let curEnds: Ends | null = null;
let editFrame = 0;
let editEnds: { from: number; pts: Ends } | null = null;
const SEC_PARAM = "sec";
const TRACK_MIN = 2000; // m, the shortest line, as in pane.js
const phone = () => matchMedia("(max-width: 699px)").matches;
const isDefault = (pts: Ends) => !!defEnds && pts.every((p, i) => Math.hypot(p[0] - defEnds![i][0], p[1] - defEnds![i][1]) < 1);
function loadBeds(): Promise<Beds | null> {
  if (!bedsP) {
    bedsP = Promise.all([loadBed(`${DATA}necofs/`), loadBed(`${DATA}doppio/`)])
      .then(([nec, dop]) => {
        beds = { dem: demG!, nec, dop, dq: quadBed(dop) };
        if (curEnds && secMode !== "hidden") setLine(curEnds);
        return beds;
      })
      .catch((e) => {
        console.warn("section beds:", e);
        $("s3-sec-top").innerHTML = `<p class="sh-sec-where">The models' beds could not load.</p>`;
        return null;
      });
  }
  return bedsP;
}
function setLine(pts: Ends, skip = -1): void {
  curEnds = pts.map((p) => [p[0], p[1]]);
  panes.forEach((p, i) => { if (i !== skip) p.setTrack(curEnds); });
  if (beds) {
    line = sampleLine(beds, curEnds, !isDefault(curEnds));
    drawSection();
  } else {
    $("s3-sec-top").innerHTML = `<p class="sh-sec-where">Loading the models' beds along the line.</p>`;
  }
  renderInset();
}
function writeLineUrl(): void {
  const u = new URL(location.href);
  if (secMode === "shown" && curEnds) u.searchParams.set(SEC_PARAM, curEnds.flat().map((v) => (v / 1000).toFixed(2)).join(","));
  else u.searchParams.delete(SEC_PARAM);
  history.replaceState(history.state, "", u.toString().replace(/%2C/g, ",")); // commas read better in a link
}
/** The ends from the link, inside the survey grid and at least 2 km apart, or null. */
function readLineUrl(dem: Dem): Ends | null {
  const v = (new URLSearchParams(location.search).get(SEC_PARAM) ?? "").split(",").map((x) => Number(x) * 1000);
  if (v.length !== 4 || !v.every(Number.isFinite)) return null;
  const ix = 0.01 * (dem.x1 - dem.x0), iy = 0.01 * (dem.y1 - dem.y0);
  const cl = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
  const pts: Ends = [[v[0], v[1]], [v[2], v[3]]].map(([e, n]) => [cl(e, dem.x0 + ix, dem.x1 - ix), cl(n, dem.y0 + iy, dem.y1 - iy)]);
  return Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]) >= TRACK_MIN ? pts : null;
}
function promptSection(): void {
  secMode = "hidden";
  line = null;
  curEnds = null;
  for (const p of panes) { p.drawTrack(false); p.setTrack(null); }
  $("s3-sec-top").innerHTML = `
    <p class="sh-sec-where">Cut a seabed section: draw a line across ${phone() ? "the map above or " : ""}either view, and the survey's and
      both models' beds along it are plotted here.</p>
    <div class="sh-sec-tools"><button type="button" class="tab s3-cut" data-sec-cut>Cut a section</button>
      <button type="button" class="tab" data-sec-default>Use the downslope line</button></div>`;
  $("s3-sec-out").innerHTML = "";
  writeLineUrl();
  renderInset();
}
function startDraw(): void {
  secMode = "drawing";
  void loadBeds();
  for (const p of panes) p.drawTrack(true);
  if (!curEnds) {
    $("s3-sec-top").innerHTML = `
      <p class="sh-sec-where">Drag across ${phone() ? "the map above or " : ""}either view, from one end of the section to the other.</p>
      <div class="sh-sec-tools"><button type="button" class="tab" data-sec-close>Cancel</button>
        <button type="button" class="tab" data-sec-default>Use the downslope line</button></div>`;
  }
  renderInset();
}
function showLine(pts: Ends): void {
  secMode = "shown";
  for (const p of panes) p.drawTrack(false);
  void loadBeds();
  setLine(pts);
  writeLineUrl();
}
function trackEdited(from: number, pts: Ends, final: boolean): void {
  if (secMode === "hidden") startDraw();
  editEnds = { from, pts };
  if (final) {
    cancelAnimationFrame(editFrame);
    editFrame = 0;
    editEnds = null;
    secMode = "shown";
    for (const p of panes) p.drawTrack(false);
    setLine(pts, from);
    writeLineUrl();
    return;
  }
  if (editFrame) return;
  editFrame = requestAnimationFrame(() => {
    editFrame = 0;
    if (editEnds) setLine(editEnds.pts, editEnds.from);
    editEnds = null;
  });
}
/** A drag's new ends: an end moved (h 0 or 1) or both slid (h 2), inside the grid (1% in), at least TRACK_MIN long. */
function movedEnds(d: Dem, h: number, start: Ends, g0: [number, number], g: [number, number], off: [number, number]): Ends | null {
  const ix = 0.01 * (d.x1 - d.x0), iy = 0.01 * (d.y1 - d.y0);
  const x0 = d.x0 + ix, x1 = d.x1 - ix, y0 = d.y0 + iy, y1 = d.y1 - iy;
  const cl = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  const [a, b] = start;
  if (h === 2) {
    const de = cl(g[0] - g0[0], x0 - Math.min(a[0], b[0]), x1 - Math.max(a[0], b[0]));
    const dn = cl(g[1] - g0[1], y0 - Math.min(a[1], b[1]), y1 - Math.max(a[1], b[1]));
    return [[a[0] + de, a[1] + dn], [b[0] + de, b[1] + dn]];
  }
  const p: [number, number] = [cl(g[0] + off[0], x0, x1), cl(g[1] + off[1], y0, y1)], o = h === 0 ? b : a;
  if (Math.hypot(p[0] - o[0], p[1] - o[1]) < TRACK_MIN) return null;
  return h === 0 ? [p, b] : [a, p];
}

// ---- The plan view (phones, under 700 px): the survey grid from above, north up, shaded by depth and lit from the
// northwest, with its 100, 200, 500, 1,000 and 2,000 m contours; the line with 44 px handles (22 px hit radius) and
// a dot at its middle to slide it; a wedge where the leading view's camera looks from; a 10 km bar. Only the plan
// view takes touch (touch-action none); the page scrolls elsewhere.
const INSET_LEVELS = [100, 200, 500, 1000, 2000];
let insetImg: HTMLCanvasElement | null = null;
let insetIso: { level: number; seg: Float32Array }[] | null = null;
let insetFrameReq = 0;
const cssVar = (k: string) => getComputedStyle(document.documentElement).getPropertyValue(k).trim() || "#888";
function insetCanvas(): HTMLCanvasElement | null {
  const c = document.getElementById("s3-inset") as HTMLCanvasElement | null;
  return c && c.offsetParent !== null ? c : null;
}
function insetFrame(d: Dem, W: number, H: number) {
  const pad = 10, s = Math.min((W - 2 * pad) / (d.x1 - d.x0), (H - 2 * pad) / (d.y1 - d.y0));
  const ox = (W - s * (d.x1 - d.x0)) / 2, oy = (H - s * (d.y1 - d.y0)) / 2;
  return {
    s, ox, oy,
    px: (e: number, n: number): [number, number] => [ox + (e - d.x0) * s, oy + (d.y1 - n) * s],
    en: (x: number, y: number): [number, number] => [d.x0 + (x - ox) / s, d.y1 - (y - oy) / s],
  };
}
function insetImage(d: Dem): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = d.nx;
  c.height = d.ny;
  const g = c.getContext("2d")!, im = g.createImageData(d.nx, d.ny);
  const L = light();
  const shallow = L ? [205, 222, 230] : [58, 92, 106], deep = L ? [52, 82, 120] : [8, 16, 28], land = L ? [228, 222, 204] : [74, 70, 60];
  const at = (i: number, j: number) => { const v = d.z[j * d.nx + i]; return v === d.nodata ? NaN : v * d.scale; };
  let zmax = 1;
  for (let k = 0; k < d.z.length; k++) if (d.z[k] !== d.nodata) zmax = Math.max(zmax, -d.z[k] * d.scale);
  const dx = (d.x1 - d.x0) / (d.nx - 1), dy = (d.y1 - d.y0) / (d.ny - 1), E = 4;
  const lx = -0.5, ly = 0.5, lz = 0.707; // light from the northwest, 45 degrees up
  for (let j = 0; j < d.ny; j++) for (let i = 0; i < d.nx; i++) {
    const z = at(i, j), o = 4 * ((d.ny - 1 - j) * d.nx + i);
    if (!Number.isFinite(z)) { im.data[o + 3] = 0; continue; }
    const zx = (at(Math.min(d.nx - 1, i + 1), j) - at(Math.max(0, i - 1), j)) / (2 * dx), zy = (at(i, Math.min(d.ny - 1, j + 1)) - at(i, Math.max(0, j - 1))) / (2 * dy);
    const nx = -E * (zx || 0), ny = -E * (zy || 0), len = Math.hypot(nx, ny, 1);
    const shade = Math.min(1.3, Math.max(0.55, 1 + 0.9 * ((nx * lx + ny * ly + lz) / len - lz)));
    const f = z >= 0 ? -1 : Math.sqrt(Math.min(1, -z / zmax));
    for (let k = 0; k < 3; k++) {
      const base = f < 0 ? land[k] : shallow[k] + (deep[k] - shallow[k]) * f;
      im.data[o + k] = Math.min(255, base * shade);
    }
    im.data[o + 3] = 255;
  }
  g.putImageData(im, 0, 0);
  return c;
}
/** Marching squares on every second grid node: segments [e, n, e, n, ...] for each depth in INSET_LEVELS. */
function insetContours(d: Dem): { level: number; seg: Float32Array }[] {
  const S = 2, nx = Math.floor((d.nx - 1) / S), ny = Math.floor((d.ny - 1) / S);
  const dx = (d.x1 - d.x0) / (d.nx - 1), dy = (d.y1 - d.y0) / (d.ny - 1);
  const depth = (i: number, j: number) => { const v = d.z[j * S * d.nx + i * S]; return v === d.nodata ? NaN : -v * d.scale; };
  return INSET_LEVELS.map((level) => {
    const out: number[] = [];
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const c = [depth(i, j), depth(i + 1, j), depth(i + 1, j + 1), depth(i, j + 1)];
      if (!c.every(Number.isFinite)) continue;
      const xy = [[i, j], [i + 1, j], [i + 1, j + 1], [i, j + 1]];
      const pts: number[] = [];
      for (let k = 0; k < 4; k++) {
        const a = c[k], b = c[(k + 1) % 4];
        if ((a < level) === (b < level)) continue;
        const t = (level - a) / (b - a), p = xy[k], q = xy[(k + 1) % 4];
        pts.push(d.x0 + (p[0] + t * (q[0] - p[0])) * S * dx, d.y0 + (p[1] + t * (q[1] - p[1])) * S * dy);
      }
      if (pts.length >= 4) out.push(...pts.slice(0, 4));
      if (pts.length === 8) out.push(...pts.slice(4, 8));
    }
    return { level, seg: new Float32Array(out) };
  });
}
function insetSoon(): void {
  if (insetFrameReq || !insetCanvas()) return;
  insetFrameReq = requestAnimationFrame(() => { insetFrameReq = 0; renderInset(); });
}
function renderInset(): void {
  const cv = insetCanvas(), d = demG;
  if (!cv || !d) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1), W = cv.clientWidth, H = cv.clientHeight;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const g = cv.getContext("2d")!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const f = insetFrame(d, W, H), ink = cssVar("--ink"), bg = cssVar("--bg"), accent = cssVar("--accent");
  if (!insetImg) insetImg = insetImage(d);
  if (!insetIso) insetIso = insetContours(d);
  g.imageSmoothingEnabled = true;
  g.drawImage(insetImg, f.ox, f.oy, f.s * (d.x1 - d.x0), f.s * (d.y1 - d.y0));
  // Contours; 200 m (about the shelf break) a little heavier.
  g.strokeStyle = ink;
  for (const { level, seg } of insetIso) {
    g.globalAlpha = level === 200 ? 0.7 : 0.35;
    g.lineWidth = level === 200 ? 1.1 : 0.6;
    g.beginPath();
    for (let k = 0; k < seg.length; k += 4) {
      const [ax, ay] = f.px(seg[k], seg[k + 1]), [bx, by] = f.px(seg[k + 2], seg[k + 3]);
      g.moveTo(ax, ay);
      g.lineTo(bx, by);
    }
    g.stroke();
  }
  g.globalAlpha = 1;
  // North and a 10 km bar.
  g.fillStyle = ink;
  g.font = "600 11px system-ui, sans-serif";
  g.textAlign = "center";
  g.fillText("N", f.ox + 12, f.oy + 16);
  g.beginPath(); g.moveTo(f.ox + 12, f.oy + 20); g.lineTo(f.ox + 8, f.oy + 30); g.lineTo(f.ox + 16, f.oy + 30); g.closePath(); g.fill();
  const bx0 = f.ox + 8, by0 = f.oy + f.s * (d.y1 - d.y0) - 10, bl = 10000 * f.s;
  g.lineWidth = 2;
  g.beginPath(); g.moveTo(bx0, by0); g.lineTo(bx0 + bl, by0); g.stroke();
  g.font = "10px system-ui, sans-serif";
  g.textAlign = "left";
  g.fillText("10 km", bx0, by0 - 5);
  // Where the leading view's camera looks from: a wedge toward the eye from its target, opening toward the target.
  const v = panes[leader]?.getView();
  if (v) {
    const ex = v[0], en = -v[2], tx = v[3], tn = -v[5], dl = Math.hypot(tx - ex, tn - en);
    if (dl > 1) {
      const ux = (tx - ex) / dl, un = (tn - en) / dl, R = 0.42 * Math.min(d.x1 - d.x0, d.y1 - d.y0);
      const [px, py] = f.px(tx - ux * R, tn - un * R), a = Math.atan2(-un, ux), r = 26;
      g.fillStyle = accent;
      g.globalAlpha = 0.85;
      g.beginPath(); g.moveTo(px, py);
      g.arc(px, py, r, a - 0.35, a + 0.35);
      g.closePath(); g.fill();
      g.globalAlpha = 1;
    }
  }
  if (curEnds) {
    const [p, q] = curEnds.map(([e, n]) => f.px(e, n));
    g.strokeStyle = bg; g.lineWidth = 5;
    g.beginPath(); g.moveTo(p[0], p[1]); g.lineTo(q[0], q[1]); g.stroke();
    g.strokeStyle = ink; g.lineWidth = 2.2;
    g.beginPath(); g.moveTo(p[0], p[1]); g.lineTo(q[0], q[1]); g.stroke();
    for (const [x, y, r] of [[p[0], p[1], 9], [q[0], q[1], 9], [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2, 5]]) {
      g.beginPath(); g.arc(x, y, r, 0, 2 * Math.PI);
      g.fillStyle = ink; g.fill();
      g.strokeStyle = bg; g.lineWidth = 2.5; g.stroke();
    }
  } else {
    const msg = "Drag across the map to cut a section";
    g.font = "600 12px system-ui, sans-serif";
    g.textAlign = "center";
    const w = g.measureText(msg).width + 20;
    g.fillStyle = bg; g.globalAlpha = 0.85;
    g.fillRect(W / 2 - w / 2, H / 2 - 14, w, 26);
    g.globalAlpha = 1; g.fillStyle = ink;
    g.fillText(msg, W / 2, H / 2 + 4);
  }
}
function wireInset(): void {
  const cv = document.getElementById("s3-inset") as HTMLCanvasElement | null;
  if (!cv) return;
  let drag: { id: number; h: number; g0: [number, number]; start: Ends; off: [number, number]; last: Ends | null } | null = null;
  const where = (ev: PointerEvent) => {
    const r = cv.getBoundingClientRect(), f = insetFrame(demG!, r.width, r.height), x = ev.clientX - r.left, y = ev.clientY - r.top;
    return { f, x, y, g: f.en(x, y) };
  };
  cv.addEventListener("pointerdown", (ev) => {
    const d = demG;
    if (!d || drag || ev.button > 0) return;
    const { f, x, y, g } = where(ev);
    if (g[0] < d.x0 || g[0] > d.x1 || g[1] < d.y0 || g[1] > d.y1) return;
    let h = -1;
    if (curEnds && secMode === "shown") {
      const [p, q] = curEnds.map(([e, n]) => f.px(e, n));
      const dp = Math.hypot(x - p[0], y - p[1]), dq = Math.hypot(x - q[0], y - q[1]);
      if (Math.min(dp, dq) <= 22) h = dp <= dq ? 0 : 1;
      else {
        const ux = q[0] - p[0], uy = q[1] - p[1], L2 = ux * ux + uy * uy, t = L2 ? ((x - p[0]) * ux + (y - p[1]) * uy) / L2 : -1;
        if (t > 0 && t < 1 && Math.hypot(x - (p[0] + t * ux), y - (p[1] + t * uy)) <= 16) h = 2;
      }
      if (h < 0) return; // a press off the line leaves it be
      drag = { id: ev.pointerId, h, g0: g, start: curEnds.map((e) => [e[0], e[1]]), off: h < 2 ? [curEnds[h][0] - g[0], curEnds[h][1] - g[1]] : [0, 0], last: null };
    } else {
      if (secMode === "hidden") startDraw();
      drag = { id: ev.pointerId, h: 1, g0: g, start: [g, [g[0], g[1]]], off: [0, 0], last: null };
    }
    ev.preventDefault();
    cv.setPointerCapture(ev.pointerId);
  });
  cv.addEventListener("pointermove", (ev) => {
    if (!drag || ev.pointerId !== drag.id || !demG) return;
    const next = movedEnds(demG, drag.h, drag.start, drag.g0, where(ev).g, drag.off);
    if (!next) return;
    drag.last = next;
    trackEdited(-1, next, false);
  });
  const end = (ev: PointerEvent) => {
    if (!drag || ev.pointerId !== drag.id) return;
    const last = drag.last;
    drag = null;
    if (last) trackEdited(-1, last, true);
  };
  cv.addEventListener("pointerup", end);
  cv.addEventListener("pointercancel", end);
}

let line: Line3 | null = null;
let secCompare: "necofs" | "doppio" = "necofs";
let secLayers = true;
let secDLayers = false;
let secShow = true;
function drawSection(): void {
  if (!line || secMode === "hidden") return;
  const body = $("s3-sec-body");
  const { sec } = line;
  const width = Math.max(300, Math.round(body.clientWidth));
  const height = Math.round(Math.min(420, Math.max(240, width * 0.3)));
  const exag = plotExag(sec, 0, width, height);
  const [lon0, lat0] = BOX.origin;
  const ll = ([e, n]: [number, number]) => {
    const lat = lat0 + (n / EARTH_M) * (180 / Math.PI), lon = lon0 + (e / (EARTH_M * Math.cos((lat0 * Math.PI) / 180))) * (180 / Math.PI);
    return `${lat.toFixed(2)}&deg; N, ${Math.abs(lon).toFixed(2)}&deg; W`;
  };
  const pick = (k: "necofs" | "doppio", label: string) => `<button type="button" class="tab" data-sec-compare="${k}" aria-pressed="${secCompare === k}">${label}</button>`;
  const name = secCompare === "necofs" ? "NECOFS" : "DOPPIO";
  const km = sec.km[sec.km.length - 1].toFixed(sec.km[sec.km.length - 1] < 10 ? 1 : 0);
  $("s3-sec-top").innerHTML = `
    <p class="sh-sec-where">${km} km ${line.custom ? "" : "through the box's center, down the survey seabed's mean slope "}toward ${Math.round(line.bearing)}&deg;, from ${ll(line.run[0])} to ${ll(line.run[1])}${line.custom ? "" : " (deeper water on the right)"}${exag > 1 ? `; depth stretched about ${exag}x` : ""}.
      Drag the line's ends in either view${phone() ? " or on the map" : ""} to move the section, or its middle to slide it.</p>
    <div class="sh-sec-tools"><span class="sh-sec-tg" role="group" aria-label="Fill">Fill: ${pick("necofs", "NECOFS")}${pick("doppio", "DOPPIO")}</span>
      <label><input type="checkbox" data-sec-layers${secLayers ? " checked" : ""}/> NECOFS layers</label>
      <label><input type="checkbox" data-sec-dlayers${secDLayers ? " checked" : ""}/> DOPPIO layers</label>
      <label><input type="checkbox" data-sec-show${secShow ? " checked" : ""}/> Line in the views</label>
      ${line.custom ? `<button type="button" class="tab" data-sec-default>Downslope line</button>` : ""}
      <button type="button" class="tab" data-sec-close>Close</button></div>`;
  $("s3-sec-out").innerHTML = `
    ${sectionSvg(sec, { compare: secCompare, layers: secLayers, dlayers: secDLayers, depth: 0, width, height, unit: depthUnit() })}
    <div class="sh-sec-key">
      <span><i class="sec-sw sec-sw-survey"></i>Survey seabed</span>
      <span><i class="sec-sw sec-sw-necofs"></i>NECOFS bed</span>
      <span><i class="sec-sw sec-sw-doppio"></i>DOPPIO bed</span>${secDLayers ? `<span><i class="sec-sw sec-sw-dlevels"></i>DOPPIO layers</span>` : ""}
      <span><i class="sec-sw sec-sw-shallow"></i>${name} shallower</span>
      <span><i class="sec-sw sec-sw-deep"></i>${name} deeper</span>
    </div>
    <dl class="sh-sec-stats">
      <dt>NECOFS minus survey</dt><dd>${summary(sec.necofs, sec.survey, SEC_STEP / 1000, depthUnit())}</dd>
      <dt>DOPPIO minus survey</dt><dd>${summary(sec.doppio, sec.survey, SEC_STEP / 1000, depthUnit())}</dd>
    </dl>
    <p class="sh-sec-note">Each bed as the views above draw it. Depths positive down. NECOFS (NECOFS/UMASSD): its depth at the
      mesh's nodes, interpolated in each triangle${secLayers ? "; gray lines, the bands the views draw (every fourth of its 45 sigma layers) at rest" : ""}.
      DOPPIO (Rutgers): its depth at each 7 km cell's center, with the means of the neighbors' at the corners between, as ROMS's grid interpolates${secDLayers ? "; dashed lines, the bands the views draw (every fourth of its 40 s-levels) at rest" : ""}. Survey: ${sec.sources.join("; ")}, on the views' 150 m grid. In the views,
      the line follows the survey seabed, with the same line on the surface. Model depths are relative to each model's
      mean sea level, the survey's to its own datum. Not for navigation.</p>`;
  wireSecHover(sec);
}
/** Depths in the reader's unit: feet with knots or mph, meters with m/s (as the site's waves). */
const depthUnit = (): DepthUnit => (WU === "ms" ? { label: "m", factor: 1 } : { label: "ft", factor: 3.28084 });

/** Hover (or touch) on the section's plot: a dashed line at the nearest sample and a readout of the three beds' depths
 * there, with each model's depth less the survey's (shallower or deeper), in the reader's unit. */
function wireSecHover(sec: Section): void {
  const out = $("s3-sec-out");
  const svg = out.querySelector<SVGSVGElement>(".sh-sec-plot");
  if (!svg) return;
  const vb = svg.viewBox.baseVal;
  const tip = document.createElement("div");
  tip.className = "s3-sec-tip";
  tip.hidden = true;
  out.appendChild(tip);
  const cur = document.createElementNS("http://www.w3.org/2000/svg", "line");
  cur.setAttribute("class", "sec-cursor");
  cur.style.display = "none";
  svg.appendChild(cur);
  const hide = () => {
    tip.hidden = true;
    cur.style.display = "none";
  };
  const show = (ev: PointerEvent) => {
    const r = svg.getBoundingClientRect();
    const at = sampleAt(sec, ((ev.clientX - r.left) / r.width) * vb.width, vb.width, vb.height);
    if (!at) return hide();
    const u = depthUnit();
    const fmt = (m: number) => `${Math.round(m * u.factor).toLocaleString("en-US")} ${u.label}`;
    const s = sec.survey[at.i];
    const wet = Number.isFinite(s) && s < 0;
    const row = (name: string, z: number, model: boolean) => {
      if (!Number.isFinite(z)) return `<tr><th>${name}</th><td>none</td><td></td></tr>`;
      if (!model) return `<tr><th>${name}</th><td>${z < 0 ? fmt(-z) : "land"}</td><td></td></tr>`;
      const diff = wet ? Math.round((s - z) * u.factor) : NaN; // model depth less the survey's, positive deeper
      const rel = !Number.isFinite(diff) ? "" : diff === 0 ? "as the survey" : `${Math.abs(diff).toLocaleString("en-US")} ${u.label} ${diff < 0 ? "shallower" : "deeper"}`;
      return `<tr><th>${name}</th><td>${fmt(-z)}</td><td>${rel}</td></tr>`;
    };
    tip.innerHTML = `<b>${sec.km[at.i].toFixed(1)} km</b><table>${row("Survey", s, false)}${row("NECOFS", sec.necofs[at.i], true)}${row("DOPPIO", sec.doppio[at.i], true)}</table>`;
    tip.hidden = false;
    const o = out.getBoundingClientRect();
    const px = ev.clientX - o.left, py = ev.clientY - o.top;
    tip.style.left = `${Math.max(0, px + 14 + tip.offsetWidth > o.width ? px - 14 - tip.offsetWidth : px + 14)}px`;
    tip.style.top = `${Math.max(0, py - tip.offsetHeight - 10)}px`;
    for (const [k, v] of [["x1", at.x], ["x2", at.x], ["y1", at.top], ["y2", at.bottom]] as const) cur.setAttribute(k, v.toFixed(1));
    cur.style.display = "";
  };
  svg.addEventListener("pointermove", show);
  svg.addEventListener("pointerdown", show);
  svg.addEventListener("pointerleave", hide);
}

/** Units (kt, mph, m/s, one choice across the site, remembered in this browser): the views' current speeds and the
 * section's depths. */
function wireUnits(): void {
  const buttons = document.querySelectorAll<HTMLButtonElement>(".s3-units [data-unit]");
  const mark = () => buttons.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.unit === WU)));
  mark();
  buttons.forEach((b) =>
    b.addEventListener("click", () => {
      setUnit(b.dataset.unit);
      mark();
      for (const p of panes) p.setUnits(WU);
      drawSection();
    }),
  );
}

function wireSection(): void {
  const body = $("s3-sec-body");
  body.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    if (t.closest("[data-sec-cut]")) return startDraw();
    if (t.closest("[data-sec-default]")) return defEnds ? showLine(defEnds) : undefined;
    if (t.closest("[data-sec-close]")) return promptSection();
    const c = (e.target as HTMLElement).closest<HTMLElement>("[data-sec-compare]");
    if (!c) return;
    secCompare = c.dataset.secCompare as "necofs" | "doppio";
    drawSection();
  });
  body.addEventListener("change", (e) => {
    const t = e.target as HTMLInputElement;
    if (t.matches("[data-sec-layers]")) secLayers = t.checked;
    else if (t.matches("[data-sec-dlayers]")) secDLayers = t.checked;
    else if (t.matches("[data-sec-show]")) {
      secShow = t.checked;
      for (const p of panes) p.setState({ secLine: secShow });
      showLayers();
      return;
    } else return;
    drawSection();
  });
  let w = 0;
  new ResizeObserver(() => {
    const now = Math.round(body.clientWidth);
    if (now !== w) {
      w = now;
      requestAnimationFrame(() => { drawSection(); renderInset(); });
    }
  }).observe(body);
}
async function section(): Promise<void> {
  wireSection();
  wireInset();
  try {
    demG = await loadDem(`${TILES}3d/${BOX.key}/`); // the panes' own request, from the cache
  } catch (e) {
    console.warn("section:", e);
    $("s3-sec-top").innerHTML = `<p class="sh-sec-where">The section could not load.</p>`;
    return;
  }
  defEnds = defaultEnds(demG);
  const linked = readLineUrl(demG);
  if (linked) showLine(linked);
  else promptSection();
}
function wireTheme(redraw: () => void): void {
  const btn = $("theme-toggle");
  const MOON = `<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path d="M13.5 10.2A6 6 0 0 1 5.8 2.5a6 6 0 1 0 7.7 7.7z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>`;
  const SUN = `<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><circle cx="8" cy="8" r="3" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M8 1.2v1.6M8 13.2v1.6M1.2 8h1.6M13.2 8h1.6M3.2 3.2l1.1 1.1M11.7 11.7l1.1 1.1M3.2 12.8l1.1-1.1M11.7 4.3l1.1-1.1" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>`;
  const label = () => {
    btn.innerHTML = light() ? MOON : SUN;
    btn.title = light() ? "Dark theme" : "Light theme";
    btn.setAttribute("aria-pressed", String(light()));
    btn.setAttribute("aria-label", light() ? "Switch to the dark theme" : "Switch to the light theme");
  };
  label();
  btn.addEventListener("click", () => {
    const next = light() ? "dark" : "light";
    if (next === "light") document.documentElement.dataset.theme = "light";
    else delete document.documentElement.dataset.theme;
    try {
      localStorage.setItem("lhzn-blue-theme", next);
    } catch {
      /* private mode: the choice lasts for this page only */
    }
    label();
    redraw();
  });
}

function failed(text: string): void {
  const e = $("load-error");
  e.hidden = false;
  e.textContent = text;
  $("controls").hidden = true;
}

/** The Box menu: the box shown, and a reload into the other one (?box=, left out for the default). */
function wireBox(): void {
  const sel = $("box") as HTMLSelectElement;
  sel.innerHTML = BOXES.map((b) => `<option value="${b.key}">${b.label}</option>`).join("");
  sel.value = BOX.key;
  $("lede").innerHTML = BOX.lede; // our own fixed text
  sel.addEventListener("change", () => {
    const u = new URL(location.href);
    u.searchParams.delete(SEC_PARAM); // a line belongs to its box
    u.searchParams.delete(CAM_PARAM); // and so does a camera; the panel's choices carry over
    u.searchParams.delete(WEEK_PARAM); // a period belongs to its box
    if (sel.value === BOXES[0].key) u.searchParams.delete("box");
    else u.searchParams.set("box", sel.value);
    location.assign(u.toString());
  });
}

/** The Period menu, for a box with archived weeks: the latest forecast, or a week with the moorings. */
function wireWeek(): void {
  const weeks = BOX.weeks ?? [];
  $("week-pick").hidden = !weeks.length;
  if (!weeks.length) return;
  const sel = $("week") as HTMLSelectElement;
  const latest = BOX.archiveOnly ? "" : `<option value="">Latest forecast</option>`;
  sel.innerHTML = `${latest}${weeks.map((w) => `<option value="${w.key}">${w.label}</option>`).join("")}`;
  sel.value = WEEK?.key ?? "";
  if (WEEK) {
    $("lede").textContent = WEEK.lede;
    $("week-credit").innerHTML = WEEK.credit; // our own fixed text
    $("week-credit").hidden = false;
  }
  sel.addEventListener("change", () => {
    const u = new URL(location.href);
    u.searchParams.delete(TIME_PARAM); // an hour belongs to its period; the camera and the panel's choices carry over
    if (sel.value) u.searchParams.set(WEEK_PARAM, sel.value);
    else u.searchParams.delete(WEEK_PARAM);
    location.assign(u.toString());
  });
}

// ---- The view in the link, so an exact view can be shared, in plain named parameters: each panel choice that differs
// from the opening one (VIEW_LINK), the camera once moved (cam: the eye's and the target's x, y, z, scene meters) and
// t, the hour once chosen (2026-12-03T17, UTC). Read once at load; rewritten (replaceState) 400 ms after the last
// change. Both views share one state (synced). A pane choice missing from VIEW_LINK is not kept in the link (a
// development warning names it).
type LinkKind = "bool" | "num" | "str";
/** The pane's getState keys, their names in the link (short, lower case) and how each is written. */
const VIEW_LINK: [key: string, name: string, kind: LinkKind][] = [
  ["cells", "cells", "str"],
  ["bed", "bed", "str"],
  ["exag", "exag", "num"],
  ["land", "landexag", "num"],
  ["edges", "mesh", "bool"],
  ["meshOpacity", "meshop", "num"],
  ["lines", "lines", "bool"],
  ["lineColor", "linecolor", "str"],
  ["lineDepth", "linedepth", "str"],
  ["lineOpacity", "lineop", "num"],
  ["tracers", "tracers", "bool"],
  ["curtainMode", "curtain", "str"],
  ["profiles", "profiles", "str"],
  ["secLine", "secline", "bool"],
  ["cellScale", "cellop", "num"],
  ["level", "level", "num"],
  ["depth", "depth", "num"],
  ["demLight", "seabedlight", "num"],
];
const CAM_PARAM = "cam";
const TIME_PARAM = "t";
let viewDefaults: PaneState | null = null;
let viewTimer = 0;
let timeChosen = false;
/** The view a link asks for, as setState takes it (only what the link names), or null. */
function readViewUrl(): PaneState | null {
  const q = new URLSearchParams(location.search);
  const s: PaneState = {};
  for (const [key, name, kind] of VIEW_LINK) {
    const raw = q.get(name);
    if (raw === null) continue;
    if (kind === "bool") {
      if (raw === "1" || raw === "0") s[key] = raw === "1";
    } else if (kind === "num") {
      const v = Number(raw);
      if (raw !== "" && Number.isFinite(v)) s[key] = v;
    } else s[key] = raw;
  }
  const cam = (q.get(CAM_PARAM) ?? "").split(",").map(Number);
  if (cam.length === 6 && cam.every(Number.isFinite)) s.cam = cam;
  return Object.keys(s).length ? s : null;
}
/** One choice as the link writes it. */
const linkValue = (v: unknown, kind: LinkKind): string => (kind === "bool" ? (v ? "1" : "0") : String(v));
function readTimeUrl(): number | null {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})$/.exec(new URLSearchParams(location.search).get(TIME_PARAM) ?? "");
  const t = m ? Date.parse(`${m[1]}T${m[2]}:00:00Z`) / 1000 : NaN;
  return Number.isFinite(t) ? t : null;
}
function writeViewUrl(): void {
  window.clearTimeout(viewTimer);
  viewTimer = window.setTimeout(() => {
    const s = panes[leader]?.getState();
    if (!s || !viewDefaults) return;
    const u = new URL(location.href);
    for (const [key, name, kind] of VIEW_LINK) {
      if (s[key] !== undefined && s[key] !== viewDefaults[key]) u.searchParams.set(name, linkValue(s[key], kind));
      else u.searchParams.delete(name);
    }
    if (Array.isArray(s.cam)) u.searchParams.set(CAM_PARAM, (s.cam as number[]).map((v) => Math.round(v)).join(","));
    else u.searchParams.delete(CAM_PARAM);
    if (import.meta.env.DEV) {
      const named = new Set(["cam", ...VIEW_LINK.map(([k]) => k)]);
      for (const k of Object.keys(s)) if (!named.has(k)) console.warn(`3D view link: the pane's "${k}" has no name in VIEW_LINK`);
    }
    if (timeChosen && T !== null) u.searchParams.set(TIME_PARAM, new Date(T * 1000).toISOString().slice(0, 13));
    history.replaceState(history.state, "", u.toString().replace(/%2C/g, ","));
  }, 400);
}

/** The (i) dialog: how to use the views. */
function wireHelp(): void {
  const about = $("about-dialog") as HTMLDialogElement;
  $("s3-info").addEventListener("click", () => about.showModal());
  $("about-close").addEventListener("click", () => about.close());
  about.addEventListener("click", (e) => e.target === about && about.close()); // a click on the backdrop
}

async function main(): Promise<void> {
  wireHelp();
  wireBox();
  wireWeek();
  wireUnits();
  wireTheme(() => {
    panes.forEach((p) => p.setTheme(light()));
    insetImg = null;
    renderInset();
  });
  $("controls").hidden = true; // until a pane knows its hours
  let mod: { mountPane: (el: HTMLElement, o: PaneOpts) => Pane };
  try {
    mod = (await import(/* @vite-ignore */ `${PANE_BASE}pane.js`)) as typeof mod;
  } catch {
    return failed("The 3D view could not load.");
  }
  // An archived week's moorings, in both views (without them the models are drawn alone).
  const moorings: unknown = WEEK?.moorings ? await fetch(`${DATA}moorings.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null) : null;
  MODELS.forEach((m, i) => {
    wireLeader($(`pane-${m.key}`), i);
    const pane = mod.mountPane($(`pane-${m.key}`), {
      dataBase: `${DATA}${m.key}/`,
      demBase: `${TILES}3d/${BOX.key}/`,
      dem: true,
      title: false,
      place: placeFor(m),
      ...(moorings ? { moorings } : {}),
      levelNote: $(`lvl-${m.key}`),
      touchScroll: true,
      onReady: (r) => ready(i, r),
      onChange: () => { synced(i); insetSoon(); writeViewUrl(); },
      onTrackEdit: (pts, final) => trackEdited(i, pts, final),
    });
    pane.setTheme(light());
    pane.setUnits(WU);
    panes.push(pane);
  });
  // A shared view: the opening choices first (what the link leaves out), then the link's, in both views; the hour is
  // used once the panes know their range (ready), if inside it.
  viewDefaults = panes[0]?.getState() ?? null;
  const shared = readViewUrl();
  if (shared) {
    fitSharedCam(shared);
    for (const p of panes) p.setState(shared);
    secShow = shared.secLine === undefined ? secShow : !!shared.secLine;
  }
  wireLayers(!!moorings);
  const t = readTimeUrl();
  if (t !== null) {
    T = t;
    timeChosen = true;
  }
  void section();
  if (import.meta.env.DEV) {
    const w = window as unknown as Record<string, unknown>;
    w.__s3Panes = panes;
    w.__s3Time = () => ({ T, T0, N });
    w.__s3Line = () => line;
    w.__s3Mode = () => secMode;
  }
}

void main();
