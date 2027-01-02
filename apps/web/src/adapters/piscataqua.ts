/** The Piscataqua Region's data, read into the engine's station model (waterway/station-data.ts): the UNH buoys with
 * their water and weather, the NOAA shore station and the level gauges (each on its own datum), the PORTS current
 * meter, NOAA's tidal current prediction points, the Pease airport and the river gauges. All of it comes from two files
 * under the region's prefix (jobs: region.py): live.json (hourly, the recent window) and history.json (daily, the
 * buoys' and rivers' records); the stations and their words from stations/piscataqua-region.json. */
import registry from "../../../../stations/piscataqua-region.json";
import {
  Daily, getJson, HOUR, Hourly, fToC,
  type LastObs, type Live, type Meta, type MetaStation, type MetObs, type RiverHistory, type RiverLive, type TideEvent,
} from "@lhzn-io/timecharts/series";
import type { AlertsNow } from "../advisory";
import { DATA } from "../waterway/data";
import { riverSections } from "../waterway/rivers";
import type { Met, MeterData, PredictionData, StationData, VarKey, VarView } from "../waterway/station-data";
import { PISCATAQUA as CFG, PISCATAQUA_WORDS as WORDS } from "../waterways/piscataqua-region";

type Series = (number | null)[];
type Frame = { t0: string | null; step: number };
interface BuoyFrame extends Frame {
  water_f?: Series; air_f?: Series; wind_kt?: Series; gust_kt?: Series; dir_deg?: Series; pressure_mb?: Series; salinity?: Series;
  depth_m?: number;
  last_obs?: { time: string; water_f?: number | null; salinity?: number | null; air_f?: number | null; wind_kt?: number | null; gust_kt?: number | null; dir_deg?: number | null; pressure_mb?: number | null } | null;
}
interface ShoreFrame extends Frame {
  water_f?: Series; air_f?: Series; wind_kt?: Series; gust_kt?: Series; dir_deg?: Series; pressure_mb?: Series; level_ft?: Series;
  last_obs?: { time: string; water_f?: number | null; air_f?: number | null; wind_kt?: number | null; gust_kt?: number | null; dir_deg?: number | null; pressure_mb?: number | null; level_ft?: number | null } | null;
  tides?: TideEvent[];
  datum?: string;
}
interface MeterFrame extends Frame { spd_cms?: Series; dir_deg?: Series; last_obs?: { time: string; spd_cms: number; dir_deg: number } | null }
interface PredictionFrame extends Frame { flood_dir: number; ebb_dir: number; depth_m: number | null; v?: Series }
interface RegionLive {
  generated_at: string;
  buoys?: Record<string, BuoyFrame>;
  shore?: { stations: Record<string, ShoreFrame> };
  levels?: Record<string, ShoreFrame>;
  current_meters?: Record<string, MeterFrame>;
  current_predictions?: Record<string, PredictionFrame>;
  rivers?: RiverLive;
  asos?: { stations: Record<string, ShoreFrame> };
  advisories?: AlertsNow;
}
interface RegionHistory {
  buoys?: Record<string, Frame & { water_f?: Series; salinity?: Series; wind_kt?: Series; air_f?: Series; pressure_mb?: Series }>;
  rivers?: RiverHistory;
}

const KT_PER_CMS = 0.0194384;
const now = () => Math.floor(Date.now() / 1000 / HOUR) * HOUR;
const EMPTY: VarView = { hourly: {}, m36: {}, chg: {}, delta: null, delta36: null };

export let RIVER_SECTIONS: StationData[] = [];
let LIVE: RegionLive | null = null;
let HIST: Promise<RegionHistory | null> | null = null;
const history = () => (HIST ??= getJson<RegionHistory>(`${DATA}/history.json`).catch(() => null));

/** One depth's views: the daily record (stepped to hours) under the hourly live window, then the derived series. */
function viewOf(depth: string, h: Hourly | null): VarView {
  const m36 = h ? h.rolling(36, 24) : null;
  return { hourly: { [depth]: h }, m36: { [depth]: m36 }, chg: { [depth]: m36?.change(168) ?? null }, delta: null, delta36: null };
}
const daily = (f: Frame | undefined, v: Series | undefined) => (f ? Daily.fromArray(f.t0, v)?.toHourly() ?? null : null);

function metOf(f: (Frame & { wind_kt?: Series; gust_kt?: Series; dir_deg?: Series; air_f?: Series; pressure_mb?: Series }) | undefined, last: MetObs | null): Met | null {
  if (!f?.t0) return null;
  return {
    wind: Hourly.fromArray(f.t0, f.wind_kt), gust: Hourly.fromArray(f.t0, f.gust_kt), dir: Hourly.fromArray(f.t0, f.dir_deg),
    air: Hourly.fromArray(f.t0, f.air_f), pressure: Hourly.fromArray(f.t0, f.pressure_mb), last,
  };
}
const metObs = (o: ShoreFrame["last_obs"] | BuoyFrame["last_obs"]): MetObs | null =>
  o ? { time: o.time, wind_kt: o.wind_kt ?? null, gust_kt: o.gust_kt ?? null, dir_deg: o.dir_deg ?? null, air_f: o.air_f ?? null, pressure_mb: o.pressure_mb ?? null } : null;
/** A series' newest value and the hour it stands for (the newest reading can lack a variable the hour before had). */
function newest(f: Frame | undefined, v: Series | undefined): { time: string; value: number } | null {
  if (!f?.t0 || !v) return null;
  for (let i = v.length - 1; i >= 0; i--) if (v[i] != null) return { time: new Date(Date.parse(f.t0) + i * f.step * 1000).toISOString(), value: v[i] as number };
  return null;
}
/** The water reading per depth: the newest water temperature, with the salinity of the same hour. */
function waterObs(f: Frame | undefined, water: Series | undefined, sal?: Series): LastObs | null {
  const w = newest(f, water) ?? newest(f, sal);
  if (!w || !f?.t0) return null;
  const i = Math.round((Date.parse(w.time) - Date.parse(f.t0)) / 1000 / f.step);
  const [t, s] = [water?.[i], sal?.[i]];
  return { time: w.time, depth_m: null, temperature_c: t == null ? null : fToC(t), salinity: s ?? null, oxygen_mg_l: null };
}

type Entry = { id: string; name: string; operator?: string; lat: number; lon: number; place?: string; info_url?: string; note?: string };
const metaOf = (e: Entry, label: string, depthM: number | null, start: string | null, sources: { dataset: string; first_obs: string | null }[] = []): MetaStation => ({
  id: e.id, name: e.name, operator: WORDS.text[`op:${e.operator}`] ?? e.operator ?? "", lat: e.lat, lon: e.lon,
  note: e.note ?? null, info_url: e.info_url ?? null,
  series: [{ key: e.id, depth: "SFC", label, depth_m: depthM == null ? [] : [depthM], record_start: start, hours: 0, live: true, archived_last_obs: null,
    sources: sources.map((s) => ({ kind: "merlin", dataset: s.dataset, first_obs: s.first_obs, last_obs: null })) as MetaStation["series"][number]["sources"] }],
});

/** The parts every station shares, empty until its kind fills them. */
function base(kind: StationData["kind"], meta: MetaStation, temp: VarView = EMPTY): StationData {
  return {
    kind, meta, depths: ["SFC"], ...temp, temp, views: { temp }, obs: { SFC: null }, live: true, now: now(), anchor: now(),
    met: null, level: null, tides: [], levelNow: null, waves: null,
  };
}

/** A UNH buoy: one depth (its sensor's), water temperature and salinity, its weather. The views open on the live window
 * and take in the daily record when history.json arrives. */
function buoy(e: (typeof registry.buoys)[number], f: BuoyFrame | undefined): StationData {
  const temp = viewOf("SFC", Hourly.fromArray(f?.t0, f?.water_f));
  const d = base("buoy", metaOf(e, "Water", e.depth_m, e.record_start, [{ dataset: e.dataset, first_obs: e.record_start }]), temp);
  const o = f?.last_obs ?? null;
  d.views.salinity = viewOf("SFC", Hourly.fromArray(f?.t0, f?.salinity));
  const w = waterObs(f, f?.water_f, f?.salinity);
  d.obs = { SFC: w ? { ...w, depth_m: e.depth_m } : null }; // the sensor's depth, as the registry has it
  d.met = metOf(f, metObs(o));
  return d;
}

/** The NOAA shore station, or a level gauge: water level on its own datum with NOAA's highs and lows where it has them,
 * its water temperature and weather where it measures them. */
function shore(e: Entry, f: ShoreFrame | undefined, datum: string): StationData {
  const d = base("shore", metaOf(e, "Water", null, f?.t0 ?? null), viewOf("SFC", Hourly.fromArray(f?.t0, f?.water_f)));
  const o = f?.last_obs ?? null;
  d.obs = { SFC: waterObs(f, f?.water_f) };
  d.met = f?.air_f || f?.wind_kt ? metOf(f, metObs(o)) : null;
  d.level = Hourly.fromArray(f?.t0, f?.level_ft);
  d.levelNow = o?.level_ft != null ? { time: o.time, ft: o.level_ft } : null;
  d.levelReading = d.levelNow; // last_obs is a single reading, not the hour's mean
  d.tides = f?.tides ?? [];
  d.datum = datum;
  return d;
}

function airport(e: Entry, f: ShoreFrame | undefined): StationData {
  const d = base("airport", metaOf({ ...e, name: `${e.name}, ${e.place}` }, "Weather", null, f?.t0 ?? null));
  d.met = metOf(f, metObs(f?.last_obs ?? null));
  return d;
}

/** The PORTS meter's flood direction: the principal axis of its record (speed-weighted), pointed within 90 degrees of
 * the nearest prediction point's flood (the harbor entrance's), since NOAA publishes none for the meter. */
function floodAxis(f: MeterFrame, near: number): number {
  let sxx = 0, syy = 0, sxy = 0;
  (f.spd_cms ?? []).forEach((s, i) => {
    const dir = f.dir_deg?.[i];
    if (s == null || dir == null) return;
    const [x, y] = [s * Math.sin((dir * Math.PI) / 180), s * Math.cos((dir * Math.PI) / 180)];
    sxx += x * x; syy += y * y; sxy += x * y;
  });
  const axis = ((Math.atan2(2 * sxy, syy - sxx) / 2) * 180) / Math.PI; // degrees true, one end of the axis
  const a = (axis + 360) % 360;
  const off = Math.abs((((a - near) % 360) + 540) % 360 - 180);
  return off <= 90 ? a : (a + 180) % 360;
}

/** The current meter as the engine's one-bin meter: the current along and across its flood direction, knots. */
function meter(e: (typeof registry.currents.meters)[number], f: MeterFrame | undefined, near: number): StationData {
  const d = base("meter", metaOf(e, "Current", null, f?.t0 ?? null));
  if (!f?.t0) return d;
  const flood = floodAxis(f, near);
  const comp = (rot: number) => (f.spd_cms ?? []).map((s, i) => {
    const dir = f.dir_deg?.[i];
    return s == null || dir == null ? null : s * KT_PER_CMS * Math.cos(((dir - flood - rot) * Math.PI) / 180);
  });
  const o = f.last_obs;
  const m: MeterData = {
    coops: e.coops_id, place: e.place, flood, realtime: 1, binsM: [0], beam: null,
    bins: [Hourly.fromArray(f.t0, comp(0))], across: [Hourly.fromArray(f.t0, comp(90))],
    last: o ? { time: o.time, spd_kt: o.spd_cms * KT_PER_CMS, dir_deg: o.dir_deg, along_kt: o.spd_cms * KT_PER_CMS * Math.cos(((o.dir_deg - flood) * Math.PI) / 180) } : null,
    depthM: NaN, start: "", phase: false, // the registry has no deployment date; current-phase.json does not cover the region
  };
  d.meter = m;
  return d;
}

/** A prediction point: NOAA's half-hourly prediction (cm/s, flood positive) taken on the hour, in knots. */
function prediction(e: Entry, f: PredictionFrame | undefined): StationData {
  const d = base("prediction", metaOf({ ...e, operator: "NOAA CO-OPS" }, "Predicted current", f?.depth_m ?? null, f?.t0 ?? null));
  if (!f?.t0) return d;
  const per = Math.round(HOUR / f.step);
  const off = Math.round(((Math.ceil(Date.parse(f.t0) / 1000 / HOUR) * HOUR - Date.parse(f.t0) / 1000) / f.step)); // first sample on the hour
  const kt = (f.v ?? []).filter((_, i) => i >= off && (i - off) % per === 0).map((v) => (v == null ? null : v * KT_PER_CMS));
  const t0 = new Date((Date.parse(f.t0) / 1000 + off * f.step) * 1000).toISOString();
  const p: PredictionData = { kt: Hourly.fromArray(t0, kt), flood: f.flood_dir, ebb: f.ebb_dir, depthM: f.depth_m, source: "NOAA" };
  d.prediction = p;
  return d;
}

export async function load(): Promise<{ meta: Meta; live: Live; stations: StationData[] }> {
  // The live window and the daily records together, as the Sound's load reads its history: the opening view
  // (Temperature) draws the buoys' earlier years at once.
  const [L] = await Promise.all([getJson<RegionLive>(`${DATA}/live.json`), history()]);
  LIVE = L;
  const harbor = L.current_predictions?.[registry.currents.predictions[0]?.id]?.flood_dir ?? 0;
  const measuring = registry.shore.stations.filter((s) => s.products.length > 1); // the rest only predict (no gauge)
  const stations: StationData[] = [
    ...registry.buoys.map((b) => buoy(b, L.buoys?.[b.id])),
    ...measuring.map((s) => shore(s, L.shore?.stations[s.id], L.shore?.stations[s.id]?.datum ?? "MLLW")),
    ...registry.levels.map((g) => shore({ ...g, info_url: `https://data.neracoos.org/erddap/tabledap/${g.dataset}.html` }, L.levels?.[g.id], L.levels?.[g.id]?.datum ?? g.datum)),
    ...registry.currents.meters.map((m) => meter(m, L.current_meters?.[m.id], harbor)),
    ...registry.currents.predictions.map((p) => prediction(p, L.current_predictions?.[p.id])),
    ...registry.asos.stations.map((a) => airport(a, L.asos?.stations[a.id])),
  ];
  const meta: Meta = {
    generated_at: L.generated_at,
    waterway: { id: CFG.id, name: CFG.name },
    stations: stations.filter((d) => d.kind === "buoy").map((d) => d.meta),
    qc: "",
    server: "",
  };
  const live: Live = { generated_at: L.generated_at, series: {}, datasets: {} };
  await joinHistory(stations);
  return { meta, live, stations };
}

/** The buoys' daily records under their live windows, and their weather's, once history.json lands. */
async function joinHistory(stations: StationData[]): Promise<void> {
  const h = await history();
  for (const d of stations) {
    const f = d.kind === "buoy" ? h?.buoys?.[d.meta.id] : undefined;
    if (!f) continue;
    const merge = (k: "water_f" | "salinity", recent: Hourly | null | undefined) => Hourly.merge(daily(f, f[k]), recent ?? null);
    const temp = viewOf("SFC", merge("water_f", d.temp.hourly.SFC));
    d.temp = temp;
    d.views.temp = temp;
    d.views.salinity = viewOf("SFC", merge("salinity", d.views.salinity?.hourly.SFC));
    d.meta.series[0].record_start = f.t0;
    d.metLong = { wind: Hourly.merge(daily(f, f.wind_kt), d.met?.wind ?? null), air: Hourly.merge(daily(f, f.air_f), d.met?.air ?? null), pressure: Hourly.merge(daily(f, f.pressure_mb), d.met?.pressure ?? null) };
  }
}

const loaded = new Set<VarKey>();
export async function ensureVar(k: VarKey, _live: Live, _stations: StationData[], sources: (html: string) => void): Promise<void> {
  if (loaded.has(k)) return;
  loaded.add(k);
  if (k === "temp" || k === "salinity" || k === "wind") return; // joined in load()
  if (k === "rivers") {
    const h = await history();
    if (!h?.rivers || !LIVE?.rivers) return;
    RIVER_SECTIONS = riverSections(LIVE.rivers, h.rivers, CFG.rivers);
    sources(` Rivers: <a href="https://waterdata.usgs.gov/">USGS</a> stream gauges (${h.rivers.meta.gauges.map((g) => `${g.name}, ${g.usgs_id}`).join("; ")}). ${h.rivers.meta.qc}`);
  }
}

export function useVar(d: StationData, k: VarKey): void {
  const v = d.views[k] ?? (k === "temp" ? d.temp : EMPTY);
  Object.assign(d, { hourly: v.hourly, m36: v.m36, chg: v.chg, delta: v.delta, delta36: v.delta36 });
}

export function lastSeen(d: StationData): number {
  const t = (s: string | undefined) => (s ? Date.parse(s) / 1000 : -Infinity);
  if (d.kind === "airport") return t(d.met?.last?.time);
  if (d.kind === "meter") return t(d.meter?.last?.time);
  if (d.kind === "prediction") return -Infinity;
  return Math.max(t(d.obs.SFC?.time), t(d.levelNow?.time), t(d.met?.last?.time));
}

/** The NWS alerts in force over the region: live.json carries them (the jobs read NWS Gray's zone each hour). */
export async function alertsNow(): Promise<AlertsNow> {
  const L = LIVE ?? (await getJson<RegionLive>(`${DATA}/live.json`));
  if (!L.advisories) throw new Error("no advisories in live.json");
  return L.advisories;
}

export const SHORE = registry.shore.stations.filter((s) => s.products.length > 1).map((s) => ({ id: s.id }));
export const METERS = registry.currents.meters.map((m) => ({ id: m.id, lat: m.lat, lon: m.lon }));
export const infoUrl = (id: string): string | undefined => registry.buoys.find((b) => b.id === id)?.info_url;
