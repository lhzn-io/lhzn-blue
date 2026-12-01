/** A tidal current prediction point: NOAA's predicted current where nothing measures it (the Piscataqua's harbor
 * entrance and General Sullivan Bridge). Its section in the Tides view beside any current meter: the prediction along
 * the flood direction, its readout with the next slack, its map pin and record line. The adapter fills
 * StationData.prediction. */
import type { Pin } from "../map";
import { grid, HOUR } from "@lhzn-io/timecharts/series";
import { compass } from "@lhzn-io/timecharts/wind-dir";
import type { Built } from "./figures";
import { fmtClock } from "./format";
import { AT, atLabel } from "./cursor";
import { readoutHtml } from "./readouts";
import type { StationData } from "./station-data";
import { WIND_UNITS, WU } from "./units";

const css = (v: string) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
// NOAA's predictions in the same blue as on the meter's plot.
const PREDICTED = () => css("--fc-mid") || "#4a7fae";

const unit = () => ({ label: WIND_UNITS[WU].label, factor: WIND_UNITS[WU].factor, digits: WU === "ms" ? 3 : 2 });
const val = (kt: number) => kt * unit().factor;
const speed = (kt: number) => `${Math.abs(val(kt)).toFixed(unit().digits)} ${unit().label}`;
const phaseWord = (kt: number) => (Math.abs(kt) < 0.05 ? "near slack" : kt > 0 ? "flood" : "ebb");
const fmtAlong = (v: number) => `${Math.abs(v).toFixed(unit().digits)} ${unit().label} ${v >= 0 ? "flood" : "ebb"}`;

/** The predicted current along the flood direction at t (knots, positive flood); NaN outside the prediction. */
export const predictedAt = (d: StationData, t: number): number => d.prediction?.kt?.at(t) ?? NaN;

/** The next slack after t: the first hour the predicted current changes sign, interpolated between the hours. */
function nextSlack(d: StationData, t: number): { t: number; into: "flood" | "ebb" } | null {
  let t0 = Math.floor(t / HOUR) * HOUR;
  let a = predictedAt(d, t0);
  for (let i = 1; i <= 36; i++) {
    const t1 = t0 + HOUR;
    const b = predictedAt(d, t1);
    if (Number.isFinite(a) && Number.isFinite(b) && a !== 0 && Math.sign(a) !== Math.sign(b)) {
      const ts = t0 + (HOUR * Math.abs(a)) / (Math.abs(a) + Math.abs(b));
      if (ts > t) return { t: ts, into: b > 0 ? "flood" : "ebb" };
    }
    t0 = t1;
    a = b;
  }
  return null;
}

const towardOf = (d: StationData, kt: number) => {
  const p = d.prediction!;
  const deg = kt >= 0 ? p.flood : p.ebb;
  return `toward ${compass(deg)} (${Math.round(deg)}&deg;)`;
};

/** The plot: the prediction along the flood direction, zero at slack. */
export function predictionBuilt(d: StationData, x0: number, x1: number): Built {
  const xs = grid(x0, x1);
  const now = Date.now() / 1000;
  const src = d.prediction?.source ?? "NOAA";
  return {
    opts: {
      xs,
      lines: [{ ys: xs.map((t) => val(predictedAt(d, t))), color: PREDICTED(), width: 1.5, label: `${src} prediction`, fmt: fmtAlong }],
      unit: ` ${unit().label}`, zero: true, hoverDigits: unit().digits,
      marker: x0 < now && x1 > now ? { x: now, label: "now" } : undefined,
      empty: "No prediction in this window.",
    },
    legend: [[`${src} prediction, flood positive`, PREDICTED(), 1, `${src} prediction`]],
  };
}

/** Its readout: the predicted current at the page's time (now, or the time bar's), and the next slack. */
export function predictionReadouts(d: StationData): string[] {
  const t = AT ?? Date.now() / 1000;
  const v = predictedAt(d, Math.round(t / HOUR) * HOUR);
  const slack = nextSlack(d, t);
  const src = d.prediction?.source ?? "NOAA";
  const sub = Number.isFinite(v)
    ? `${towardOf(d, v)} &middot; ${src} prediction${slack ? ` &middot; slack ${fmtClock.format(new Date(slack.t * 1000)).toLowerCase()}, then ${slack.into}` : ""}`
    : "no prediction for this time";
  return [readoutHtml(Number.isFinite(v) ? `${Math.abs(val(v)).toFixed(unit().digits)}<small>${unit().label}</small>` : "--", Number.isFinite(v) ? `Predicted current, ${phaseWord(v)}` : "Predicted current", "pflow", sub, Number.isFinite(v) ? "live" : "offline")];
}

/** Its map pin. */
export function predictionPin(d: StationData): Pin {
  const base = { id: d.meta.id, name: d.meta.name, lat: d.meta.lat, lon: d.meta.lon, kind: "shore" as const };
  const t = AT ?? Date.now() / 1000;
  const v = predictedAt(d, Math.round(t / HOUR) * HOUR);
  return Number.isFinite(v)
    ? { ...base, state: "live", label: `Current ${speed(v)} ${phaseWord(v)}, predicted${AT != null ? ` ${atLabel(AT)}` : ""}` }
    : { ...base, state: "offline", label: "no prediction for this time" };
}

/** The heading's record line. */
export function predictionRecord(d: StationData): string {
  const p = d.prediction;
  if (!p) return "Predicted tidal current";
  return `${p.source}'s predicted tidal current${p.depthM != null ? ` at ${p.depthM} m` : ""}; flood toward ${compass(p.flood)}, ebb toward ${compass(p.ebb)}`;
}

/** Its line in the AI prompt. */
export function predictionPromptLine(d: StationData): string {
  const t = Math.round(Date.now() / 1000 / HOUR) * HOUR;
  const v = predictedAt(d, t);
  const slack = nextSlack(d, Date.now() / 1000);
  if (!Number.isFinite(v)) return "  No tidal current prediction for the present hour.";
  return `  ${d.prediction!.source} predicted tidal current this hour: ${Math.abs(v).toFixed(2)} kt ${phaseWord(v)}, toward ${compass(v >= 0 ? d.prediction!.flood : d.prediction!.ebb)}` +
    (slack ? `; next slack ${new Date(slack.t * 1000).toISOString().slice(0, 16)}Z, then ${slack.into}.` : ".");
}
