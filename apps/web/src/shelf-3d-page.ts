/**
 * "Ocean models in 3D" (/northeast-shelf/ocean-models/3d/, unlisted): the ocean-models page's two models in a box of
 * the shelf, each in its own three.js pane (public/long-island-sound/currents-3d/pane/), side by side, over one survey
 * seabed: NECOFS's triangles on its own faceted bed, DOPPIO's 7 km cells on its own bed of one depth per cell. The
 * panes' cameras, exaggeration and layer choices move together; one slider (and a play button) steps both through the
 * latest forecast, each showing its latest record at or before the hour.
 *
 * Boxes (BOXES, as jobs shelf_pane.BOXES): Veatch Canyon by default; Pioneer with ?box=pioneer or the Box menu.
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
}

interface BoxDef {
  key: string;
  label: string;
  lede: string;
  boxNote: string;
  view: Record<string, number>;
}
const BOXES: BoxDef[] = [
  {
    key: "veatch",
    label: "Veatch Canyon",
    lede: "The New England shelf break at Veatch Canyon, about 54 by 53 km, from the outer shelf at 85 m to the slope at 2,200 m: NECOFS's triangles and DOPPIO's 7 km cells, each on its own grid and its own seabed, over a survey seabed, 2-hourly over the latest forecast.",
    boxNote: "The box: about 54 by 53 km of the New England shelf break around Veatch Canyon, 39.66 to 40.14 N, 69.89 to 69.26 W.",
    view: { bearing: 165, horiz: 52000, height: 33000, far: 400000, narrow: 1.9 },
  },
  {
    key: "pioneer",
    label: "Pioneer moorings",
    lede: "The New England shelf break around the OOI Pioneer Array, about 100 by 100 km: NECOFS's triangles and DOPPIO's 7 km cells, each on its own grid and its own seabed, over NOAA's survey seabed, 2-hourly over the latest forecast.",
    boxNote: "The box: about 100 by 100 km of the New England shelf break, 39.7 to 40.6 N, 71.4 to 70.2 W, around the OOI Pioneer Array's moorings (2013 to 2022).",
    view: { bearing: 165, horiz: 95000, height: 60000, far: 700000, narrow: 1.9 },
  },
];
const BOX = BOXES.find((b) => b.key === new URLSearchParams(location.search).get("box")) ?? BOXES[0];
const SEABED =
  "Survey: NOAA NCEI's Coastal Relief Model (3 arc-second), resampled to 150 m, shaded by depth. Model: the model's own seabed, shaded gray; NECOFS's is faceted between its nodes, DOPPIO's one flat depth per 7 km cell, so its steps show. Both: the model's bed colored by its depth minus the survey's under each element, blue where the model is shallower and orange where it is deeper, full color at 200 m. Model depths are relative to each model's mean sea level, the survey's to its own datum (close to mean sea level offshore).";
const LINES =
  "Lines traced in 3D through the model's own cells at the record shown, with its vertical velocity w (NECOFS: FVCOM's ww; DOPPIO: ROMS's w at the layer centers), from seeds about 7 km apart at 15, 50 and 85% of the depth, 6 hours of travel each way. u, v and w are averaged to the cells' corners and interpolated linearly inside each triangle, as the 2D page's streamlines, and linearly in depth between the centers of the layers drawn. A line stays inside the water and stops where the horizontal flow drops below 1 cm/s or where it leaves the box. Colored by w, blue down and brown up, on a square-root scale to full color at 1 mm/s (or by speed); the marks move with the flow, 30 minutes of travel per second. They are the flow at one instant, not where the water goes over the following hours, and w changes faster than u and v. Depth is exaggerated with the view, so a line's slope on screen is that many times its true slope.";
const COMMON = {
  volume: true,
  allLayers: false,
  aboutLines: LINES,
  mast: false,
  curtains: {},
  exag: 8,
  exagMax: 40,
  view: BOX.view,
  demDepth: 3000,
  bedRange: [50, 2500],
  bedDiff: 200,
  aboutBed: SEABED,
  boxNote: BOX.boxNote,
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
        "NECOFS (FVCOM GOM7) currents on the model's own triangles. Volume (the default): each element over each band of layers one translucent prism, colored by horizontal speed on a log scale after cmocean's tempo, as on the site's maps, and more opaque the faster the water (clear below 0.05 m/s, 35% opaque at 1 m/s), so the slack water stays clear. The bands: every fourth of the 45 sigma layers and the bottom layer, each down to the next one shown. Surface: the surface layer alone. 2-hourly records from the latest forecast, each held until the next.",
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
        "DOPPIO (ROMS) currents on the model's own 7 km cells, each drawn as two triangles that share the cell's value. Volume (the default): each cell over each band of layers one translucent prism, colored by horizontal speed on a log scale after cmocean's tempo, as on the site's maps, and more opaque the faster the water (clear below 0.05 m/s, 35% opaque at 1 m/s), so the slack water stays clear. The bands: every fourth of the 40 s-levels and the bottom one, each down to the next one shown. Surface: the surface layer alone. 2-hourly records from the latest forecast, each held until the next.",
    },
  },
] as const;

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
  if (on) timer = window.setInterval(() => setTime(T0 + ((Math.round(((T ?? T0) - T0) / STEP) + 1) % N) * STEP), PLAY_MS);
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
    });
    $("play").addEventListener("click", () => setPlaying($("play").getAttribute("aria-pressed") !== "true"));
  } else track.redraw();
  $("controls").hidden = false;
  const now = Math.min(t1, Math.max(t0, t0 + Math.floor((Date.now() / 1000 - t0) / STEP) * STEP));
  setTime(T !== null && T >= t0 && T <= t1 ? T : now);
}

// The panes move together: a camera move or a panel choice in one is applied to the other. The last state passed
// on is remembered, so the other pane's own echo of it stops there.
const SYNC_KEYS = ["cells", "bed", "edges", "exag", "lines", "lineColor"];
let lastSync = "";
function synced(from: number): void {
  const s = panes[from]?.getState();
  if (!s) return;
  const pick: PaneState = {};
  for (const k of SYNC_KEYS) if (s[k] !== undefined) pick[k] = s[k];
  if (s.cam) pick.cam = s.cam;
  const key = JSON.stringify(pick);
  if (key === lastSync) return;
  lastSync = key;
  panes[1 - from]?.setState(pick);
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
  $("lede").textContent = BOX.lede;
  sel.addEventListener("change", () => {
    const u = new URL(location.href);
    if (sel.value === BOXES[0].key) u.searchParams.delete("box");
    else u.searchParams.set("box", sel.value);
    location.assign(u.toString());
  });
}

async function main(): Promise<void> {
  wireBox();
  wireTheme(() => panes.forEach((p) => p.setTheme(light())));
  $("controls").hidden = true; // until a pane knows its hours
  let mod: { mountPane: (el: HTMLElement, o: PaneOpts) => Pane };
  try {
    mod = (await import(/* @vite-ignore */ `${PANE_BASE}pane.js`)) as typeof mod;
  } catch {
    return failed("The 3D view could not load.");
  }
  MODELS.forEach((m, i) => {
    const pane = mod.mountPane($(`pane-${m.key}`), {
      dataBase: `${TILES}3d/${BOX.key}/${m.key}/`,
      demBase: `${TILES}3d/${BOX.key}/`,
      dem: true,
      title: false,
      place: m.place,
      onReady: (r) => ready(i, r),
      onChange: () => synced(i),
    });
    pane.setTheme(light());
    pane.setUnits("kt");
    panes.push(pane);
  });
  if (import.meta.env.DEV) {
    const w = window as unknown as Record<string, unknown>;
    w.__s3Panes = panes;
    w.__s3Time = () => ({ T, T0, N });
  }
}

void main();
