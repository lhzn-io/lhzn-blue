/** Surface current at a buoy or a virtual buoy, measured beside forecast, along the flood direction (flood into the Sound up, ebb out down): the
 * HF radar's hourly totals on the 1 km cell holding the point (the last 72 hours the network has published; western
 * Sound only), the NECOFS forecast made a day ahead (each hour from the run issued 24 to 48 hours before it, kept at the
 * radar cells by the jobs' hfradar.model_runs) and the latest NECOFS run on the triangle holding the point. The miss
 * between measured and forecast is shaded. Arrows along the top are the current's direction (where the water goes),
 * never the wind's.
 *
 * The flood direction is the radar's principal axis at the cell (the model's, from its strongest current, where the
 * radar does not reach), with flood its westward end: in the Sound the flood runs west, toward the East River.
 *
 * At a past time (the time bar's "as of") the plot is drawn as it stood then, from the tile store's day files
 * (forecast/hfradar and forecast/necofs-at-radar, the jobs' forecast_days.py): the radar hours up to that time, and
 * the NECOFS runs at the radar cells issued by then, the newest of them as the latest run. A day not archived is not
 * filled from another.
 *
 * Where SMAST has posted it, NECOFS's hindcast (its daily history, the model's record after the fact, about a day
 * late) is a line of its own up to the plot's time (forecast/necofs-hindcast); a day not posted is left empty. At a
 * past time it goes on past the time, drawn like the latest run and labeled as after it. The legend lists the
 * lines drawn. */
import type { Area, Glyph, Line } from "@lhzn-io/timecharts/chart";
import { DAY, getJson, grid, HOUR } from "@lhzn-io/timecharts/series";
import { compass } from "@lhzn-io/timecharts/wind-dir";
import type { CurrentsField, CurrentsMesh, RadarField } from "../fields";
import { DATA, requestRedraw } from "./data";
import type { Fig } from "./figures";
import { MODEL } from "./meter";
import { M } from "./models";
import { currentSpeed } from "./units";
import { asOfNow, isAsOf } from "./cursor";
import { archivedDay } from "./forecast";

type UV = { t: number; u: number; v: number };
interface Radar { km: number; cell: number; at: (UV & { weak: boolean; edge: boolean })[] }
interface Run { issued: number; t0: number; step: number; steps: number; cells: number[]; u: string; v: string }
interface Runs { encoding: { step_cms: number; missing: number }; runs: Run[] }
interface Pair { latest?: UV[] | null; radar?: Radar | null; runs?: Runs | null; hind?: Runs | null }
type RunJson = Omit<Run, "issued" | "t0"> & { issued: string; t0: string };
/** A day file of NECOFS runs at the radar cells (forecast/necofs-at-radar/YYYYMMDD.json): the runs issued that day. */
interface RunsDay { grid: RadarField["grid"]; encoding: Runs["encoding"]; runs: Record<string, RunJson> }
/** A day of NECOFS's hindcast at the radar cells (forecast/necofs-hindcast/YYYYMMDD.json): that day 01:00 to the next
 * 00:00 UTC, encoded as a run. */
type HindDay = Omit<RunJson, "issued"> & { encoding: Runs["encoding"] };

const pairs = new Map<string, Pair>();
let meshCurrents: Promise<{ mesh: CurrentsMesh; c: CurrentsField }> | null = null;
let radarFile: Promise<RadarField> | null = null;
let runsFile: Promise<Runs | null> | null = null;
let fieldsMod: Promise<typeof import("../fields")> | null = null;
const fields = () => (fieldsMod ??= import("../fields"));

/** Whether a point is inside a triangle (lon, lat as plane coordinates: the triangles are under 2 km). */
function inside(p: [number, number], a: [number, number], b: [number, number], c: [number, number]): boolean {
  const s = (q: [number, number], r: [number, number]) => (p[0] - r[0]) * (q[1] - r[1]) - (q[0] - r[0]) * (p[1] - r[1]);
  const d1 = s(a, b), d2 = s(b, c), d3 = s(c, a);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}

async function loadLatest(lat: number, lon: number): Promise<UV[] | null> {
  meshCurrents ??= Promise.all([getJson<CurrentsMesh>(`${DATA}/fields/currents-mesh.json`), fields().then((f) => f.loadCurrents(`${DATA}/fields/`))]).then(([mesh, c]) => ({ mesh, c }));
  const { mesh, c } = await meshCurrents;
  const p: [number, number] = [lon, lat];
  const e = mesh.triangles.findIndex(([a, b, d]) => inside(p, mesh.nodes[a], mesh.nodes[b], mesh.nodes[d]));
  if (e < 0) return null;
  const t0 = Date.parse(c.t0) / 1000;
  return Array.from({ length: c.steps }, (_, j) => ({ t: t0 + j * c.step, u: c.u[j][e], v: c.v[j][e] }));
}

async function loadRadar(lat: number, lon: number): Promise<Radar | null> {
  radarFile ??= getJson<RadarField>(`${DATA}/fields/hfradar.json`);
  const [f, r] = await Promise.all([fields(), radarFile]);
  const id = f.radarCellAt(r, lon, lat);
  if (id < 0) return null;
  const { lon0, lat0, dlon, dlat, nx } = r.grid;
  const cell = r.cells[id];
  const cx = lon0 + (cell % nx) * dlon;
  const cy = lat0 + Math.floor(cell / nx) * dlat;
  const km = Math.hypot((cx - lon) * Math.cos((lat * Math.PI) / 180), cy - lat) * 111.2;
  const at: Radar["at"] = [];
  r.frames.forEach((fr, k) => {
    const { u, v } = f.radarUV(r, k);
    if (!Number.isFinite(u[id])) return;
    const q = f.radarQuality(r, k, id);
    at.push({ t: Date.parse(fr.valid_time) / 1000, u: u[id], v: v[id], weak: q.weak, edge: q.edge });
  });
  return { km, cell, at };
}

const runOf = (r: RunJson): Run => ({ ...r, issued: Date.parse(r.issued) / 1000, t0: Date.parse(r.t0) / 1000 });

function loadRuns(): Promise<Runs | null> {
  runsFile ??= getJson<{ encoding: Runs["encoding"]; runs: RunJson[] }>(`${DATA}/fields/necofs-at-radar.json`)
    .then((j) => ({ encoding: j.encoding, runs: j.runs.map(runOf) }))
    .catch(() => null);
  return runsFile;
}

/** The UTC days ("2026-11-26") from `back` days before a time through its own day. */
const daysTo = (t: number, back: number): string[] =>
  Array.from({ length: back + 1 }, (_, k) => new Date((t - (back - k) * DAY) * 1000).toISOString().slice(0, 10));

/** NECOFS's hindcast days from 4 days before a time through `ahead` days after it, as runs (issued: none); null where
 * none is posted. */
async function loadHindcast(t: number, ahead = 0): Promise<Runs | null> {
  const days = daysTo(t + ahead * DAY, 4 + ahead);
  const got = (await Promise.all(days.map((d) => archivedDay<HindDay>("necofs-hindcast", d)))).filter((h): h is HindDay => !!h?.u);
  if (!got.length) return null;
  return { encoding: got[0].encoding, runs: got.map((h) => ({ ...h, issued: NaN, t0: Date.parse(h.t0) / 1000 })) };
}

/** The archived sources for a past time `t`: the radar hours of the 3 days before it through its day, and the runs
 * issued in the 5 days before it through its day (the day-ahead line reaches 2 days back from the window's start).
 * radar is null where the point is outside the radar's cells; with nothing archived its hours are empty. */
async function loadAsOf(lat: number, lon: number, t: number): Promise<{ radar: Radar | null; runs: Runs | null }> {
  const [f, radarDays, runDays] = await Promise.all([
    fields(),
    Promise.all(daysTo(t, 3).map((d) => archivedDay<RadarField>("hfradar", d))),
    Promise.all(daysTo(t, 5).map((d) => archivedDay<RunsDay>("necofs-at-radar", d))),
  ]);
  const rf = radarDays.filter((r): r is RadarField => !!r?.frames);
  const rd = runDays.filter((r): r is RunsDay => !!r?.runs);
  const runs: Runs | null = rd.length
    ? { encoding: rd[0].encoding, runs: rd.flatMap((j) => Object.values(j.runs).map(runOf)).sort((a, b) => a.issued - b.issued) }
    : null;
  const grid = rf[0]?.grid ?? rd[0]?.grid;
  if (!grid) return { radar: { km: NaN, cell: -1, at: [] }, runs }; // nothing archived for this time
  const i = Math.round((lon - grid.lon0) / grid.dlon), j = Math.round((lat - grid.lat0) / grid.dlat);
  if (i < 0 || j < 0 || i >= grid.nx || j >= grid.ny) return { radar: null, runs };
  const cell = j * grid.nx + i;
  if (!rf.some((r) => r.cells.includes(cell)) && !runs?.runs.some((r) => r.cells.includes(cell))) return { radar: null, runs };
  const km = Math.hypot((grid.lon0 + i * grid.dlon - lon) * Math.cos((lat * Math.PI) / 180), grid.lat0 + j * grid.dlat - lat) * 111.2;
  const at: Radar["at"] = [];
  for (const r of rf) {
    const id = r.cells.indexOf(cell);
    if (id < 0) continue;
    r.frames.forEach((fr, k) => {
      const { u, v } = f.radarUV(r, k);
      if (!Number.isFinite(u[id])) return;
      const q = f.radarQuality(r, k, id);
      at.push({ t: Date.parse(fr.valid_time) / 1000, u: u[id], v: v[id], weak: q.weak, edge: q.edge });
    });
  }
  at.sort((a, b) => a.t - b.t);
  return { radar: { km, cell, at }, runs };
}

/** The point's sources, each loaded once (a redraw follows each); at a past time, the archived ones for its UTC day. */
function pairAt(lat: number, lon: number): Pair {
  const asOf = isAsOf() ? asOfNow() : null;
  const key = `${lat.toFixed(3)},${lon.toFixed(3)}${asOf != null ? `@${new Date(asOf * 1000).toISOString().slice(0, 10)}` : ""}`;
  let p = pairs.get(key);
  if (!p) {
    const q: Pair = {};
    pairs.set(key, q);
    p = q;
    const settle = <T,>(pr: Promise<T>, put: (v: T | null) => void, what: string) =>
      pr.then(put, (err) => { console.warn(`current pair: ${what}`, err); put(null); }).finally(requestRedraw);
    if (asOf != null) {
      settle(loadAsOf(lat, lon, asOf), (v) => {
        q.radar = v ? v.radar : null;
        q.runs = v ? v.runs : null;
      }, "archived days");
      settle(loadHindcast(asOf, 2), (v) => (q.hind = v), "hindcast"); // through the window's end, 2 days on
    } else {
      settle(loadHindcast(Date.now() / 1000), (v) => (q.hind = v), "hindcast");
      settle(loadLatest(lat, lon), (v) => (q.latest = v), "latest run");
      settle(loadRadar(lat, lon), (v) => (q.radar = v), "radar");
      settle(loadRuns(), (v) => (q.runs = v), "runs");
    }
  }
  return p;
}

/** The pair as it stood at a past time `t`: the radar hours up to it, the runs issued by then, and the newest of
 * those as the latest run at the radar cell (undefined while the days load). */
function asOfView(p: Pair, t: number): Pair {
  if (p.runs === undefined) return p;
  const runs = p.runs ? { ...p.runs, runs: p.runs.runs.filter((r) => r.issued <= t) } : null;
  const radar = p.radar ? { ...p.radar, at: p.radar.at.filter((x) => x.t <= t) } : p.radar;
  const newest = runs?.runs[runs.runs.length - 1];
  const latest = newest && radar && radar.cell >= 0 ? runSeries(runs!, newest, radar.cell) : null;
  return { radar, runs, latest, hind: p.hind };
}

const lerp = (at: UV[], t: number): { u: number; v: number } | null => {
  for (let k = 0; k + 1 < at.length; k++) {
    if (t >= at[k].t && t <= at[k + 1].t) {
      const f = (t - at[k].t) / (at[k + 1].t - at[k].t || 1);
      return { u: at[k].u + (at[k + 1].u - at[k].u) * f, v: at[k].v + (at[k + 1].v - at[k].v) * f };
    }
  }
  return null;
};

const decoded = new WeakMap<Run, { u: Int8Array; v: Int8Array }>();
const b64 = (s: string) => Int8Array.from(atob(s), (c) => (c.charCodeAt(0) << 24) >> 24);
const decodeRun = (run: Run) => {
  let d = decoded.get(run);
  if (!d) {
    d = { u: b64(run.u), v: b64(run.v) };
    decoded.set(run, d);
  }
  return d;
};

/** A run's every step at a radar cell, cm/s; null where the run does not hold the cell. */
function runSeries(runs: Runs, run: Run, cell: number): UV[] | null {
  const i = run.cells.indexOf(cell);
  if (i < 0) return null;
  const d = decodeRun(run);
  const n = run.cells.length;
  const out: UV[] = [];
  for (let j = 0; j < run.steps; j++) {
    const u = d.u[j * n + i], v = d.v[j * n + i];
    if (u === runs.encoding.missing || v === runs.encoding.missing) continue;
    out.push({ t: run.t0 + j * run.step, u: u * runs.encoding.step_cms, v: v * runs.encoding.step_cms });
  }
  return out.length ? out : null;
}

/** The forecast made a day ahead at the radar cell: for an hour, the run issued 24 to 48 hours before it (the newest
 * such), read between its 2 h steps; null where no kept run is that far ahead. */
function dayAhead(runs: Runs | null | undefined, cell: number, t: number): { u: number; v: number } | null {
  if (!runs) return null;
  const run = [...runs.runs].reverse().find((r) => t - r.issued >= DAY && t - r.issued < 2 * DAY);
  return run ? runAt(runs, run, cell, t) : null;
}

/** The hindcast at the radar cell for an hour: the day file holding it, between its hourly steps; null where none. */
function hindAt(hind: Runs | null | undefined, cell: number, t: number): { u: number; v: number } | null {
  const run = hind?.runs.find((r) => t >= r.t0 && t <= r.t0 + (r.steps - 1) * r.step);
  return run ? runAt(hind!, run, cell, t) : null;
}

/** A run at a radar cell, read between its steps; null outside it or where it holds no value. */
function runAt(runs: Runs, run: Run, cell: number, t: number): { u: number; v: number } | null {
  const i = run.cells.indexOf(cell);
  if (i < 0) return null;
  const d = decodeRun(run);
  const n = run.cells.length;
  const k = (t - run.t0) / run.step;
  const k0 = Math.floor(k);
  if (k0 < 0 || k > run.steps - 1) return null;
  const k1 = Math.min(k0 + 1, run.steps - 1); // the last step itself (a hindcast day's 00:00)
  const at = (j: number, a: Int8Array) => (a[j * n + i] === runs.encoding.missing ? NaN : a[j * n + i] * runs.encoding.step_cms);
  const f = k - k0;
  const u = at(k0, d.u) * (1 - f) + at(k1, d.u) * f;
  const v = at(k0, d.v) * (1 - f) + at(k1, d.v) * f;
  return Number.isFinite(u) && Number.isFinite(v) ? { u, v } : null;
}

/** The flood direction (unit east, north): the radar's principal axis over its clean hours (24 or more),
 * else the latest run's strongest current; its westward end. */
function floodAxis(p: Pair): { ax: number; ay: number; from: "radar" | "model" } | null {
  const clean = (p.radar?.at ?? []).filter((x) => !x.weak && !x.edge);
  let ax = 0, ay = 0, from: "radar" | "model" = "radar";
  if (clean.length >= 24) {
    const mu = clean.reduce((s, x) => s + x.u, 0) / clean.length, mv = clean.reduce((s, x) => s + x.v, 0) / clean.length;
    let suu = 0, svv = 0, suv = 0;
    for (const x of clean) {
      suu += (x.u - mu) ** 2;
      svv += (x.v - mv) ** 2;
      suv += (x.u - mu) * (x.v - mv);
    }
    const th = 0.5 * Math.atan2(2 * suv, suu - svv); // the principal axis's angle from east
    [ax, ay] = [Math.cos(th), Math.sin(th)];
  } else if (p.latest?.length) {
    from = "model";
    let best = 0;
    for (const s of p.latest) {
      const sp = Math.hypot(s.u, s.v);
      if (sp > best) [best, ax, ay] = [sp, s.u / sp, s.v / sp];
    }
    if (!best) return null;
  } else return null;
  if (ax > 0) [ax, ay] = [-ax, -ay];
  return { ax, ay, from };
}

const toward = (u: number, v: number) => ((Math.atan2(u, v) * 180) / Math.PI + 360) % 360;
const fmtWhen = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric" });

export const CURRENT_PAIR: Fig = {
  title: "Surface current, flood and ebb",
  sub: "into the Sound up, out down: HF radar against the NECOFS forecast",
  varies: false,
  in: (k) => k === "wind",
  depthTabs: false,
  seasonal: false,
  available: (d) => d.kind === "virtual" || d.kind === "buoy",
  window: () => {
    const now = Math.floor(asOfNow() / HOUR) * HOUR; // the time bar's time where it is past
    return [now - 3 * DAY, now + 2 * DAY];
  },
  maxSpan: 6 * DAY,
  build: (d, _depth, x0, x1) => {
    const asOf = isAsOf();
    const p = asOf ? asOfView(pairAt(d.meta.lat, d.meta.lon), asOfNow()) : pairAt(d.meta.lat, d.meta.lon);
    const cs = currentSpeed();
    const P = M.palette();
    const model = MODEL();
    const fmt = (v: number) => `${v >= 0 ? "flood" : "ebb"} ${Math.abs(v).toFixed(cs.digits)} ${cs.label}`;
    const fmtSpeed = (v: number) => `${v.toFixed(cs.digits)} ${cs.label}`;
    const xs = [...new Set(grid(x0, x1, 400).map((t) => Math.round(t / HOUR) * HOUR))];
    const axis = floodAxis(p);
    const along = (u: number, v: number) => (axis ? (u * axis.ax + v * axis.ay) * cs.perCms : NaN);
    const hourly = new Map((p.radar?.at ?? []).map((x) => [x.t, x]));
    const cell = p.radar?.cell ?? -1;
    // At a past time, the latest run is the newest archived run issued by then (asOfView).
    const latestAt = (t: number) => (p.latest ? lerp(p.latest, t) : null);
    const aheadAt = (t: number) => (cell >= 0 ? dayAhead(p.runs, cell, t) : null);
    // The hindcast up to the plot's time (the time bar's, at a past time): it was posted a day or so after each hour.
    // At a past time it goes on after that time as a line of its own (from the hour before, so the two join).
    const hindTo = asOfNow();
    const hindcastAt = (t: number) => (cell >= 0 && t <= hindTo ? hindAt(p.hind, cell, t) : null);
    const hindAfter = (t: number) => (asOf && cell >= 0 && t >= Math.floor(hindTo / HOUR) * HOUR ? hindAt(p.hind, cell, t) : null);
    const val = (x: { u: number; v: number } | null) => (x ? along(x.u, x.v) : NaN);
    const measured = (t: number, clean: boolean | null) => {
      const x = hourly.get(t);
      if (!x || (clean === true && (x.weak || x.edge)) || (clean === false && !(x.weak || x.edge))) return NaN;
      return along(x.u, x.v);
    };
    // The miss is shaded against the day-ahead forecast where the kept runs reach that far, else the latest run.
    const hasAhead = xs.some((t) => hourly.has(t) && aheadAt(t));
    const ref = (t: number) => (hasAhead ? aheadAt(t) : latestAt(t));
    const area: Area = {
      lo: xs.map((t) => { const m = measured(t, true), f = val(ref(t)); return Number.isFinite(m) && Number.isFinite(f) ? Math.min(m, f) : NaN; }),
      hi: xs.map((t) => { const m = measured(t, true), f = val(ref(t)); return Number.isFinite(m) && Number.isFinite(f) ? Math.max(m, f) : NaN; }),
      fill: P.miss,
      opacity: 0.35,
    };
    const lines: Line[] = [
      { ys: xs.map((t) => val(latestAt(t))), color: model, width: 1.6, dash: "6 3", label: "NECOFS, latest run", fmt },
      { ys: xs.map((t) => val(aheadAt(t))), color: model, width: 1.2, opacity: 0.7, dash: "2 3", label: "NECOFS, a day ahead", fmt },
      { ys: xs.map((t) => val(hindcastAt(t))), color: model, width: 1.2, opacity: 0.5, label: "NECOFS, hindcast", fmt },
      { ys: xs.map((t) => val(hindAfter(t))), color: model, width: 1.6, dash: "6 3", label: "NECOFS, hindcast after this time", fmt },
      // A faint line joins consecutive radar hours only (a missing hour breaks it), so the tide reads through the dots.
      { ys: xs.map((t) => measured(t, null)), color: P.now, width: 1, opacity: 0.35, label: "HF radar, hourly", tip: false },
      { ys: xs.map((t) => measured(t, true)), color: P.now, dots: true, label: "HF radar, measured", fmt },
      { ys: xs.map((t) => measured(t, false)), color: P.now, opacity: 0.4, dots: true, label: "HF radar, edge or weak geometry", fmt },
      { ys: xs.map((t) => { const x = hourly.get(t); return x ? Math.hypot(x.u, x.v) * cs.perCms : NaN; }), color: P.now, label: "Measured speed", hidden: true, fmt: fmtSpeed },
      { ys: xs.map((t) => { const x = hourly.get(t); return x ? toward(x.u, x.v) : NaN; }), color: P.now, label: "Measured toward", hidden: true, fmt: (v) => `${compass(v)} (${Math.round(v)}°)` },
      { ys: xs.map((t) => { const x = latestAt(t); return x ? toward(x.u, x.v) : NaN; }), color: model, label: "Model toward", hidden: true, fmt: (v) => `${compass(v)} (${Math.round(v)}°)` },
    ];
    // Arrows: the current's direction (where the water goes), gold where measured, the model's dashed after: the latest
    // run, else (at a past time, after it) the hindcast.
    const glyphs: Glyph[] = [];
    const lastRadar = p.radar?.at.length ? p.radar.at[p.radar.at.length - 1].t : -Infinity;
    for (let t = Math.ceil(x0 / HOUR) * HOUR; t <= x1; t += HOUR) {
      const x = hourly.get(t);
      if (x) {
        glyphs.push({ x: t, deg: toward(x.u, x.v), color: P.now, faint: x.weak || x.edge || Math.hypot(x.u, x.v) < 10, title: `current measured toward ${compass(toward(x.u, x.v))}` });
        continue;
      }
      if (t <= lastRadar) continue;
      const run = latestAt(t), m = run ?? hindAfter(t);
      if (!m) continue;
      glyphs.push({ x: t, deg: toward(m.u, m.v), color: model, dashed: true, faint: Math.hypot(m.u, m.v) < 10, title: `current ${run ? "forecast" : "in the hindcast"} toward ${compass(toward(m.u, m.v))}` });
    }
    const axisNote = axis ? `flood toward ${Math.round(toward(axis.ax, axis.ay))}° (the ${axis.from === "radar" ? "radar's" : "model's"} principal axis)` : "";
    const radarNote =
      p.radar === undefined ? "HF radar loading" : p.radar === null ? "HF radar does not reach this point (western Sound only)"
        : !Number.isFinite(p.radar.km) ? "HF radar: no hours archived for this time"
        : `HF radar, 1 km cell ${p.radar.km.toFixed(1)} km away, hourly, to ${p.radar.at.length ? fmtWhen.format(new Date(lastRadar * 1000)) : "--"}`;
    const newestRun = p.runs?.runs[p.runs.runs.length - 1];
    const runsNote = !p.runs?.runs.length ? ""
      : asOf ? `NECOFS latest run then issued ${fmtWhen.format(new Date(newestRun!.issued * 1000))}`
      : `NECOFS runs kept from ${fmtWhen.format(new Date(p.runs.runs[0].issued * 1000))}`;
    const none = p.latest === null && p.radar === null;
    const drawn = lines.some((l) => !l.hidden && l.ys.some(Number.isFinite));
    const legend: [string, string, number, string?][] = [
      ["HF radar, measured", P.now, 1, "HF radar (measured)"],
      ["HF radar, edge or weak geometry", P.now, 0.4, "edge or weak geometry"],
      ["NECOFS, a day ahead", model, 0.7, "NECOFS, forecast a day ahead"],
      ["NECOFS, hindcast", model, 0.5, "NECOFS, hindcast (posted a day later)"],
      ["NECOFS, hindcast after this time", model, 1, "NECOFS, hindcast after the as-of time"],
      ["NECOFS, latest run", model, 1, "NECOFS, latest run"],
      ["", P.miss, 1, "shaded: the miss"],
      ["", P.now, 1, "arrows: the current's direction"],
    ];
    // The legend lists what is drawn: a line with a value in the window, the shading where it has any, the arrows.
    const hasLine = (label: string) => lines.some((l) => l.label === label && l.ys.some(Number.isFinite));
    const shown = legend.filter(([l, , , text]) =>
      l ? hasLine(l) : text === "shaded: the miss" ? area.lo.some(Number.isFinite) : glyphs.length > 0);
    return {
      opts: {
        xs,
        lines: none ? [] : lines,
        areas: none ? [] : [area],
        glyphs,
        unit: ` ${cs.label}`,
        zero: drawn, // else the empty message, not empty axes
        minPad: 0.1,
        hoverDigits: cs.digits,
        marker: { x: asOfNow(), label: isAsOf() ? "as of" : "now" },
        empty: none
          ? asOf
            ? "The archived HF radar hours and NECOFS runs are at the radar's cells, which do not reach this point."
            : "Neither the HF radar nor the NECOFS model reaches this point."
          : asOf && p.latest !== undefined
            ? "Neither the HF radar readings nor the NECOFS runs we keep reach this time."
            : "The current data are loading.",
      },
      // An empty plot (a past time its records do not reach) lists nothing: its message says why.
      legend: !drawn || none ? [] : shown,
      note: [axisNote, radarNote, runsNote].filter(Boolean).join(" &middot; "),
    };
  },
};
