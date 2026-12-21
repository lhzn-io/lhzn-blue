/** The 3D tab on a station's page (stations/station-3d.json): the Sound's 3D pane (public/long-island-sound/currents-3d/
 * pane/) mounted on the station's own NECOFS window and measured seabed from the tile store (stations/v1/3d/<id>/,
 * station_pane.py and scripts/build-station-relief.py), with the station's meter at the frame's origin, and a table of
 * each bin's measured current beside the model's in the layer holding the bin's depth.
 *
 * Measured bins come from the tile store's year files of the station's meter (shelf/v1/currents/<id>/<year>.json,
 * shelf_currents.py): per bin, hourly means along and across the meter's flood axis. An hour holds for one hour; an
 * hour without a value shows none. The page owns the clock: `syncStation3d` is called on each redraw. */
import registry from "../../../../stations/station-3d.json";
import { WIND_UNITS, WU } from "./units";

type Entry = (typeof registry.stations)[number];
const ENTRIES = registry.stations as Entry[];
const TILES = import.meta.env.DEV ? "/tiles/" : "https://tiles.lhzn.blue/";
const PANE_JS = "/long-island-sound/currents-3d/pane/pane.js";
const KT_PER_CMS = 0.0194384;
const HOLD_S = 3600; // an hourly mean holds one hour
const BACK_DAYS = 16; // the meter page's time bar reaches 14 days back
const ARROW_M_PER_MS = 600; // profile arrows: meters on the ground per m/s (a 4 km box)
const VIEW_KEY = "lhzn-blue-meter-view";

export const entry3d = (id: string | null | undefined): Entry | undefined => ENTRIES.find((s) => s.id === id);

interface CellRow {
  cell: number; depth: number; meas: [number, number] | null; model: [number, number] | null;
  layer: number; layerTop: number | null; layerBot: number | null;
}
interface Pane {
  setTime(t: number): void;
  setTheme(light: boolean): void;
  setUnits(u: string): void;
  dispose(): void;
  cellsNow(): { tModel: number | null; tMeas: number | null; rows: CellRow[] } | null;
}
interface Bins {
  t: number[];
  spd_cm_s: (number | null)[][];
  dir_deg_toward_true: (number | null)[][];
  flag: number[];
  depth: (number | null)[];
  dist: (number | null)[];
}
interface YearDoc {
  t0: string; step: number; n: number; axis_deg: number; scale: number;
  bins: { key: string; depth_m?: number; dist_m?: number }[];
  kt: (number | null)[][]; x_kt: (number | null)[][];
}

let view: "plan" | "3d" = "3d"; // the 3D tab first; the reader's last choice after that
try {
  if (localStorage.getItem(VIEW_KEY) === "plan") view = "plan";
} catch {
  /* private mode: the 3D tab */
}
let pane: Pane | null = null;
let paneId: string | null = null;
let paneBox: HTMLElement | null = null;
let mounting: Promise<void> | null = null;
let bins: Bins | null = null;
let lastT: number | null = null;
let themeWatch: MutationObserver | null = null;

const light = () => document.documentElement.dataset.theme === "light";
const paneUnit = () => (WU === "ms" ? "ms" : WU);

/** The view shown in the meter's hero: its plan or the 3D tab. */
export const station3dView = (id: string | null | undefined): "plan" | "3d" => (entry3d(id) ? view : "plan");

/** The tab bar for the hero's caption, or "" for a station without a 3D tab. */
export function station3dTabs(id: string | null | undefined): string {
  if (!entry3d(id)) return "";
  const b = (v: "plan" | "3d", label: string) =>
    `<button type="button" class="s3d-tab" data-s3d="${v}" aria-pressed="${view === v}">${label}</button>`;
  return `<span class="s3d-tabs" role="group" aria-label="View">${b("plan", "Plan")}${b("3d", "3D")}</span>`;
}

/** Wire the tab bar's buttons (once per hero); `redraw` repaints the hero after a switch. */
export function wireStation3dTabs(hero: HTMLElement, redraw: () => void): void {
  hero.querySelectorAll<HTMLButtonElement>("[data-s3d]").forEach((btn) =>
    btn.addEventListener("click", () => {
      view = btn.dataset.s3d === "3d" ? "3d" : "plan";
      try {
        localStorage.setItem(VIEW_KEY, view);
      } catch {
        /* the choice lasts for this page */
      }
      hero.querySelectorAll<HTMLButtonElement>("[data-s3d]").forEach((x) => x.setAttribute("aria-pressed", String(x.dataset.s3d === view)));
      redraw();
    }),
  );
}

/** One year file of the meter, or null where there is none. */
async function yearDoc(id: string, year: number): Promise<YearDoc | null> {
  try {
    const r = await fetch(`${TILES}shelf/v1/currents/${id}/${year}.json`);
    return r.ok ? ((await r.json()) as YearDoc) : null;
  } catch {
    return null;
  }
}

/** The meter's hours from BACK_DAYS ago to now, as the pane's buoy records: per hour, each bin's speed (cm/s) and
 * the direction it moves toward (degrees true), from the parts along and across the axis. Hours with no value in any
 * bin are left out. */
async function loadBins(st: Entry): Promise<Bins> {
  const now = Date.now() / 1000;
  const from = now - BACK_DAYS * 86400;
  const years = [...new Set([new Date(from * 1000).getUTCFullYear(), new Date(now * 1000).getUTCFullYear()])];
  const docs = (await Promise.all(years.map((y) => yearDoc(st.measured.id, y)))).filter((d): d is YearDoc => !!d);
  const last = docs[docs.length - 1];
  const keys = last ? last.bins.map((b) => b.key) : [];
  const out: Bins = {
    t: [], spd_cm_s: [], dir_deg_toward_true: [], flag: [],
    depth: last ? last.bins.map((b) => b.depth_m ?? null) : [],
    dist: last ? last.bins.map((b) => b.dist_m ?? null) : [],
  };
  for (const d of docs) {
    const t0 = Date.parse(d.t0) / 1000;
    const col = keys.map((k) => d.bins.findIndex((b) => b.key === k));
    for (let i = 0; i < d.n; i++) {
      const t = t0 + i * d.step;
      if (t < from || t > now + HOLD_S) continue;
      const spd: (number | null)[] = [], dir: (number | null)[] = [];
      let any = false;
      for (const j of col) {
        const a = j >= 0 ? d.kt[j][i] : null, x = j >= 0 ? d.x_kt[j][i] : null;
        if (a == null || x == null) {
          spd.push(null);
          dir.push(null);
          continue;
        }
        const ak = a * d.scale, xk = x * d.scale;
        spd.push(Math.hypot(ak, xk) / KT_PER_CMS);
        dir.push((((d.axis_deg + (Math.atan2(xk, ak) * 180) / Math.PI) % 360) + 360) % 360);
        any = true;
      }
      if (!any) continue;
      out.t.push(t);
      out.spd_cm_s.push(spd);
      out.dir_deg_toward_true.push(dir);
      out.flag.push(1);
    }
  }
  return out;
}

/** The pane's `place` for a station: a 4 km box at 10x, the station's meter at the origin. */
function placeFor(st: Entry, b: Bins): Record<string, unknown> {
  const m = st.measured;
  const side = m.orientation === "side";
  const f = st.view.focus;
  const depths = b.depth.every((v) => v != null) ? (b.depth as number[]) : [];
  const dists = b.dist.every((v) => v != null) ? (b.dist as number[]) : [];
  const binsTxt = side
    ? `${dists.length} bins ${dists[0]} to ${dists[dists.length - 1]} m out along ${m.beam_deg} deg, ${m.sensor_depth_m} m below the surface`
    : `${depths.length} bins ${depths[0]} to ${depths[depths.length - 1]} m below the surface`;
  return {
    model: "NECOFS",
    curtains: {},
    lines: false,
    allLayers: true,
    exag: st.view.exag,
    exagMax: st.view.exagMax,
    arrowMPerMs: ARROW_M_PER_MS,
    arrowWidth: side ? 0.2 : 0.5,
    // The opening view: the meter's own (its focus); the box view, from the focus bearing about 5 km out, stays for
    // the pane's fallback.
    view: { bearing: f.bearing, horiz: 4200, height: 2400, far: 60000, narrow: 1.6, openOnMeter: true },
    meter: {
      orientation: m.orientation,
      depths,
      dists,
      depth: m.sensor_depth_m,
      beam: "beam_deg" in m ? m.beam_deg : 0,
      label: `Measured (${m.label})`,
      modelLabel: `Model at ${st.name} (NECOFS, 45 layers)`,
      focus: f,
      maxAge: HOLD_S,
      about: `${m.note} Hourly means of its 6-minute readings (NOAA CO-OPS), each labeled at the hour it starts; ${binsTxt}. ` +
        "Gold arrows, one per bin, on the measured scale; an hour without a value in a bin draws none.",
    },
    aboutProfile: `NECOFS u, v at the element holding the ${st.name} meter, every third of its 45 layers, on the teal scale.`,
    aboutBed: `NOAA NCEI's coastal DEM (CUDEM, merged surveys, about 3 m), raised from NAVD88 to local mean sea level by ` +
      `${st.dem.navd88_above_msl_m} m (${st.dem.datum_station}). The model's own bed, relative to its own mean sea level, ` +
      "is the other Seabed choice.",
    boxNote: `The box is ${(2 * st.half_m) / 1000} km on a side, centered on the meter.`,
    credit: `Currents model: NECOFS/UMASSD (FVCOM GOM7, UMass Dartmouth SMAST). Measured: ${m.label} (NOAA CO-OPS). Bathymetry: NOAA NCEI.`,
    aria: `NECOFS currents in 3D about ${st.name}`,
  };
}

function disposePane(): void {
  pane?.dispose();
  pane = null;
  paneId = null;
  paneBox = null;
  themeWatch?.disconnect();
  themeWatch = null;
}

async function mount(st: Entry, box: HTMLElement, table: HTMLElement): Promise<void> {
  box.innerHTML = `<p class="note s3d-wait">Loading the 3D view…</p>`;
  try {
    const [mod, b] = await Promise.all([
      // An absolute URL: the dev server appends ?import to a root-relative one, which a public file refuses.
      import(/* @vite-ignore */ new URL(PANE_JS, location.origin).href) as Promise<{ mountPane: (el: HTMLElement, o: Record<string, unknown>) => Pane }>,
      loadBins(st),
    ]);
    bins = b;
    box.replaceChildren();
    paneId = st.id;
    pane = mod.mountPane(box, {
      dataBase: `${TILES}stations/v1/3d/${st.id}/`,
      dem: true,
      title: false,
      buoy: b,
      place: placeFor(st, b),
      onReady: () => {
        if (lastT != null) pane?.setTime(lastT);
        renderTable(st, table);
      },
    });
    pane.setTheme(light());
    pane.setUnits(paneUnit());
    themeWatch = new MutationObserver(() => pane?.setTheme(light()));
    themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  } catch {
    disposePane();
    box.innerHTML = `<p class="note">The 3D view could not be loaded.</p>`;
  }
}

/** Show the 3D tab in `box` at time t (epoch s; null for now) and its table in `table`, mounting the pane on first
 * use; or, with the plan shown, free the pane. */
export function syncStation3d(id: string | null | undefined, box: HTMLElement | null, table: HTMLElement | null, t: number | null): void {
  const st = entry3d(id);
  if (!st || view !== "3d" || !box || !table) {
    if (pane) disposePane();
    return;
  }
  lastT = Math.floor((t ?? Date.now() / 1000) / 60) * 60;
  if (mounting) return; // the pane takes lastT once it is ready
  if (!pane || paneId !== st.id || paneBox !== box) {
    disposePane();
    paneBox = box;
    mounting = mount(st, box, table).finally(() => (mounting = null));
    return;
  }
  pane.setUnits(paneUnit());
  pane.setTime(lastT);
  renderTable(st, table);
}

/* ---------- The table ---------- */

const fmtHour = (t: number) =>
  new Date(t * 1000).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function arrow(dirDeg: number, cls: string): string {
  return `<svg class="s3d-arrow ${cls}" viewBox="-7 -7 14 14" width="14" height="14" aria-hidden="true"><path d="M0,-6 L3.6,3 L0,1 L-3.6,3 Z" transform="rotate(${dirDeg.toFixed(0)})"/></svg>`;
}

function cells(v: [number, number] | null, cls: string, span = 1): string {
  const rs = span > 1 ? ` rowspan="${span}"` : "";
  const sc = span > 1 ? " s3d-span" : "";
  if (!v) return `<td class="s3d-none${sc}" colspan="3"${rs}>none</td>`;
  const ms = Math.hypot(v[0], v[1]);
  const dir = (((Math.atan2(v[0], v[1]) * 180) / Math.PI) + 360) % 360;
  const val = (ms / 0.514444) * WIND_UNITS[WU].factor; // m/s to knots, then the reader's unit
  return `<td class="${sc.trim()}"${rs}>${arrow(dir, cls)}</td><td class="num${sc}"${rs}>${val.toFixed(2)}</td><td class="num${sc}"${rs}>${dir.toFixed(0)}</td>`;
}

/** Runs of neighboring bins in the same model layer (the element is the meter's for every bin): one model value
 * serves the run, so the table draws it once across the run's rows. Bins without a model value stay single. */
function modelRuns(rows: CellRow[]): number[] {
  const span = rows.map(() => 1);
  for (let i = 0; i < rows.length; ) {
    let j = i + 1;
    if (rows[i].model) while (j < rows.length && rows[j].model && rows[j].layer === rows[i].layer) j++;
    span[i] = j - i;
    for (let k = i + 1; k < j; k++) span[k] = 0;
    i = j;
  }
  return span;
}

function renderTable(st: Entry, table: HTMLElement): void {
  const now = pane?.cellsNow();
  if (!now) {
    table.innerHTML = "";
    return;
  }
  const side = st.measured.orientation === "side";
  const metric = WU === "ms";
  const len = (m: number) => (metric ? `${m.toFixed(1)} m` : `${(m * 3.28084).toFixed(0)} ft`);
  const where = (r: CellRow, i: number) => (side && bins?.dist[i] != null ? `${len(bins.dist[i]!)} out` : len(r.depth));
  const head = side ? "Out from the pier" : "Depth";
  const unit = WIND_UNITS[WU].label;
  const span = modelRuns(now.rows);
  const shared = now.rows
    .map((r, i) => {
      if (span[i] < 2 || r.layerTop == null || r.layerBot == null) return "";
      const last = now.rows[i + span[i] - 1];
      const fine = (m: number) => (metric ? `${m.toFixed(2)} m` : `${(m * 3.28084).toFixed(1)} ft`); // layers can be under a foot thick
      return ` Bins ${r.cell} to ${last.cell} share one model value (layer ${r.layer}, ${fine(r.layerTop)} to ${fine(r.layerBot)} deep).`;
    })
    .join("");
  const cap = `Each bin at ${now.tMeas != null ? fmtHour(now.tMeas) : "this hour: no measurement"}` +
    (now.tModel != null ? `; model at ${fmtHour(now.tModel)}` : "; no model hour");
  table.innerHTML =
    `<table class="s3d-table"><caption>${cap}</caption>` +
    `<thead><tr><th rowspan="2">Bin</th><th rowspan="2">${head}</th><th colspan="3" class="s3d-meas">Measured</th><th colspan="3" class="s3d-model">Model (NECOFS)</th></tr>` +
    `<tr><th>to</th><th>${unit}</th><th>deg</th><th>to</th><th>${unit}</th><th>deg</th></tr></thead><tbody>` +
    now.rows.map((r, i) => `<tr><td class="num">${r.cell}</td><td>${where(r, i)}</td>${cells(r.meas, "s3d-meas")}${span[i] ? cells(r.model, "s3d-model", span[i]) : ""}</tr>`).join("") +
    `</tbody></table><p class="note s3d-note">Directions the water moves toward, degrees true. Model: the layer holding the bin's depth at the element holding the meter; "none" where the meter holds no value that hour or the depth is below the model's bed.${shared}</p>`;
}
