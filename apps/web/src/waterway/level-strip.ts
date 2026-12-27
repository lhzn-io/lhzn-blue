/**
 * The gauge's own water level, as a row under the time bar on a tide gauge's page (Tides, hours scale), where the
 * Sound's pages have the current at a reference point (phase.ts): the observed hourly level in gold, the prediction as
 * a fine line, and the NWS minor flood level where the gauge has one, with the time bar's cursor through them. A
 * footnote reads the level at the cursor.
 *
 * The scale is the gauge's own whole record and prediction, so it never moves with the cursor or the window. A missing
 * hour is a gap.
 */
import { HOUR } from "@lhzn-io/timecharts/series";
import { asOf, detailWindow, onAsOf, onBuild, timelineRoot } from "../timeline";
import { levelAt } from "./station-3d";
import { datumOf, type StationData } from "./station-data";
import { loadTides, TIDES } from "./tides";

const W = 1000, H = 44;
const fmtTime = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", minute: "2-digit" });

let gauge: (() => StationData | undefined) | null = null;
let row: HTMLElement | null = null;
let foot: HTMLElement | null = null;

/** The lowest and highest foot the strip draws: every observed hour, every prediction and the minor flood level. */
function range(d: StationData): [number, number] {
  let lo = Infinity, hi = -Infinity;
  const take = (v: number | null | undefined) => {
    if (v == null || !Number.isFinite(v)) return;
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  };
  d.level?.v.forEach(take);
  TIDES?.[d.meta.id]?.pred?.ft.forEach(take);
  take(TIDES?.[d.meta.id]?.flood_ft?.nws_minor);
  return lo < hi ? [Math.floor(lo), Math.ceil(hi)] : [0, 1];
}

function draw(d: StationData): void {
  const track = row!.querySelector<HTMLElement>(".ph-track")!;
  const { t0, t1 } = detailWindow();
  const [lo, hi] = range(d);
  const x = (t: number) => (((t - t0) / (t1 - t0)) * W).toFixed(1);
  const y = (ft: number) => (H - 1 - ((ft - lo) / (hi - lo)) * (H - 2)).toFixed(2);
  /** A polyline through the finite points inside the window, broken at each missing one. */
  const path = (pts: [number, number | null | undefined][]) => {
    let out = "", pen = false;
    for (const [t, v] of pts) {
      if (v == null || !Number.isFinite(v) || t < t0 || t > t1) {
        pen = false;
        continue;
      }
      out += `${pen ? "L" : "M"}${x(t)},${y(v)}`;
      pen = true;
    }
    return out;
  };
  const p = TIDES?.[d.meta.id]?.pred;
  const pred = p ? path(p.ft.map((v, k) => [Date.parse(p.t0) / 1000 + k * p.step, v])) : "";
  // An hourly mean stands for the middle of its hour; the hour still filling is drawn at the latest single reading.
  const r = d.levelReading ? { t: Date.parse(d.levelReading.time) / 1000, ft: d.levelReading.ft } : null;
  const obs: [number, number | null][] = [];
  if (d.level) d.level.v.forEach((v, k) => {
    const h = d.level!.t0 + k * HOUR;
    obs.push(r && r.t >= h && r.t < h + HOUR ? [r.t, r.ft] : [h + HOUR / 2, v]);
  });
  const minor = TIDES?.[d.meta.id]?.flood_ft?.nws_minor;
  const cur = x(asOf() ?? Date.now() / 1000);
  track.innerHTML =
    `<svg class="ph-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">` +
    (minor == null ? "" : `<line x1="0" x2="${W}" y1="${y(minor)}" y2="${y(minor)}" class="lv-minor"/>`) +
    `<path d="${pred}" class="ph-noaa"/><path d="${path(obs)}" class="lv-obs"/>` +
    `<line x1="${cur}" x2="${cur}" y1="0" y2="${H}" class="ph-cursor"/></svg>` +
    `<span class="ph-flood">${hi} ft</span><span class="ph-ebb">${lo} ft</span>`;
}

function readout(d: StationData): string {
  const at = asOf(), lv = levelAt(d, d.meta.id, at);
  const parts: string[] = [];
  if (lv.obs != null) {
    const dep = lv.pred == null ? null : lv.obs - lv.pred;
    parts.push(`observed ${lv.obs.toFixed(1)} ft above ${datumOf(d)}${lv.hourly ? ", the hour's mean" : ""}` +
      (dep == null ? "" : Math.abs(dep) < 0.05 ? "; as predicted" : `; ${Math.abs(dep).toFixed(1)} ft ${dep > 0 ? "above" : "below"} the prediction`));
  } else if (lv.pred != null) parts.push(`predicted ${lv.pred.toFixed(1)} ft above ${datumOf(d)}`);
  const next = (TIDES?.[d.meta.id]?.hilo ?? d.tides).find((e) => Date.parse(e.t) / 1000 > (at ?? Date.now() / 1000));
  if (next) parts.push(`next ${next.type === "H" ? "high" : "low"} ${next.ft.toFixed(1)} ft predicted ${fmtTime.format(new Date(next.t))}`);
  const minor = TIDES?.[d.meta.id]?.flood_ft?.nws_minor;
  if (minor != null) parts.push(`NWS minor flood ${minor.toFixed(1)} ft`);
  return parts.join(" &middot; ");
}

/** Draw the strip again: its data have changed. */
export function redrawLevelStrip(): void {
  render();
}

function render(): void {
  const d = gauge?.();
  const show = !!d && detailWindow().scale === "hours";
  if (row) row.hidden = !show;
  if (foot) foot.hidden = !show;
  if (!show || !row || !foot) return;
  const predicted = !!TIDES?.[d.meta.id]?.pred;
  row.querySelector(".ph-title")!.innerHTML = `Water level at ${d.meta.name}: <span class="lv-k-obs">observed</span>${predicted ? `, <span class="lv-k-pred">predicted</span>` : ""}`;
  foot.innerHTML = `<span class="ph-foot-k">${d.meta.name}:</span> ${readout(d)}`;
  draw(d);
}

function mount(): void {
  const root = timelineRoot();
  if (!root || row) return;
  row = document.createElement("div");
  row.className = "tl-row tl-phase tl-level";
  row.innerHTML = `<span class="tl-slot ph-slot"><span class="ph-title"></span></span><span class="ph-gap"></span><div class="tl-track ph-track"></div>`;
  foot = document.createElement("p");
  foot.className = "ph-foot";
  root.append(row, foot);
  onBuild(render);
  onAsOf(render);
}

/** Show the strip for the gauge `get` returns (read at each draw, so a refresh of the page's data reaches it), or hide it. */
export function setLevelStrip(get: (() => StationData | undefined) | null): void {
  gauge = get;
  if (get) {
    mount();
    if (!TIDES) void loadTides().then(render);
  }
  render();
}
