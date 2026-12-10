/** The Northeast Shelf's buoys, read into the engine's station model (waterway/station-data.ts): each NDBC buoy's water
 * temperature, weather and waves for the last 30 days, from live.json under the shelf's prefix (jobs: region.py with
 * --region northeast-shelf), and its hourly water temperature for the last two years from ndbc-history.json (the
 * live window drawn over it). The stations and their words come from stations/northeast-shelf.json. The Bottom view's
 * file (fleet.json) is read by waterway/fleet-view.ts, not here: it has no stations. */
import registry from "../../../../stations/northeast-shelf.json";
import { getJson, HOUR, Hourly, fToC, type LastObs, type Live, type Meta, type MetaStation, type MetObs, type WaveObs } from "@lhzn-io/timecharts/series";
import type { AlertsNow } from "../advisory";
import { DATA } from "../waterway/data";
import type { WaveSensor } from "../waterway/adapter";
import type { Met, StationData, VarKey, VarView } from "../waterway/station-data";
import { NORTHEAST_SHELF as CFG, SHELF_WORDS as WORDS } from "../waterways/northeast-shelf";

type Series = (number | null)[];
interface BuoyFrame {
  t0: string | null;
  step: number;
  water_f?: Series; air_f?: Series; wind_kt?: Series; gust_kt?: Series; dir_deg?: Series; pressure_mb?: Series;
  wave_m?: Series; period_s?: Series; wave_dir?: Series;
  last_obs?: {
    time?: string; water_f?: number | null; air_f?: number | null; wind_kt?: number | null; gust_kt?: number | null;
    dir_deg?: number | null; pressure_mb?: number | null;
    wave?: { time: string; wave_m: number; period_s: number | null; wave_dir: number | null };
  } | null;
}
/** ndbc-history.json: per buoy, hourly water temperature (F) for the last `window_days`. */
interface ShelfHistory {
  generated_at: string;
  window_days: number;
  ndbc_buoys: Record<string, { t0: string | null; step: number; water_f?: Series }>;
}
interface ShelfLive {
  generated_at: string;
  ndbc_buoys?: Record<string, BuoyFrame>;
}

const now = () => Math.floor(Date.now() / 1000 / HOUR) * HOUR;
const EMPTY: VarView = { hourly: {}, m36: {}, chg: {}, delta: null, delta36: null };
const viewOf = (h: Hourly | null): VarView => {
  const m36 = h ? h.rolling(36, 24) : null;
  return { hourly: { SFC: h }, m36: { SFC: m36 }, chg: { SFC: m36?.change(168) ?? null }, delta: null, delta36: null };
};
const has = (v: Series | undefined) => !!v?.some((x) => x != null);

let LIVE: ShelfLive | null = null;

function metOf(f: BuoyFrame): Met | null {
  if (!f.t0 || !(has(f.wind_kt) || has(f.air_f) || has(f.pressure_mb))) return null;
  const o = f.last_obs;
  const last: MetObs | null = o?.time && (o.wind_kt != null || o.air_f != null || o.pressure_mb != null)
    ? { time: o.time, wind_kt: o.wind_kt ?? null, gust_kt: o.gust_kt ?? null, dir_deg: o.dir_deg ?? null, air_f: o.air_f ?? null, pressure_mb: o.pressure_mb ?? null }
    : null;
  return {
    wind: Hourly.fromArray(f.t0, f.wind_kt), gust: Hourly.fromArray(f.t0, f.gust_kt), dir: Hourly.fromArray(f.t0, f.dir_deg),
    air: Hourly.fromArray(f.t0, f.air_f), pressure: Hourly.fromArray(f.t0, f.pressure_mb), last,
  };
}

/** The newest hour with a water temperature, as the engine's per-depth reading. */
function waterObs(f: BuoyFrame): LastObs | null {
  const v = f.water_f;
  if (!f.t0 || !v) return null;
  for (let i = v.length - 1; i >= 0; i--)
    if (v[i] != null)
      return { time: new Date(Date.parse(f.t0) + i * f.step * 1000).toISOString(), depth_m: 1, temperature_c: fToC(v[i] as number), salinity: null, oxygen_mg_l: null };
  return null;
}

type Entry = (typeof registry.ndbc_buoys)[number];
function buoy(e: Entry, f: BuoyFrame | undefined, h: ShelfHistory["ndbc_buoys"][string] | undefined): StationData {
  const frame: BuoyFrame = f ?? { t0: null, step: HOUR };
  const long = h?.t0 ? Hourly.fromArray(h.t0, h.water_f) : null;
  const temp = viewOf(Hourly.merge(long, Hourly.fromArray(frame.t0, frame.water_f)));
  const meta: MetaStation = {
    id: e.id, name: e.name, operator: WORDS.text[`op:${e.operator}`] ?? e.operator, lat: e.lat, lon: e.lon,
    note: e.place, info_url: `https://www.ndbc.noaa.gov/station_page.php?station=${e.ndbc_id}`,
    series: [{ key: e.id, depth: "SFC", label: "Water", depth_m: [1], record_start: (long ? h?.t0 : null) ?? frame.t0, hours: 0, live: true, archived_last_obs: null, sources: [] }],
  };
  return {
    kind: "buoy", meta, depths: ["SFC"], ...temp, temp, views: { temp }, obs: { SFC: waterObs(frame) }, live: true, now: now(), anchor: now(),
    met: metOf(frame), level: null, tides: [], levelNow: null,
    waves: has(frame.wave_m) ? { hs: Hourly.fromArray(frame.t0, frame.wave_m), hmax: null, tp: Hourly.fromArray(frame.t0, frame.period_s) } : null,
  };
}

export async function load(): Promise<{ meta: Meta; live: Live; stations: StationData[] }> {
  // The two-year file is the larger; without it the page still has the live window.
  const [L, H] = await Promise.all([getJson<ShelfLive>(`${DATA}/live.json`), getJson<ShelfHistory>(`${DATA}/ndbc-history.json`).catch(() => null)]);
  LIVE = L;
  const stations = registry.ndbc_buoys.map((b) => buoy(b, L.ndbc_buoys?.[b.id], H?.ndbc_buoys?.[b.id]));
  const meta: Meta = { generated_at: L.generated_at, waterway: { id: CFG.id, name: CFG.name }, stations: stations.map((d) => d.meta), qc: "", server: "" };
  // The newest reading per buoy and each buoy's fetch status, for the freshness note in the top bar (waterway/freshness.ts).
  const series = Object.fromEntries(stations.map((d) => [d.meta.id, { last_obs: d.obs.SFC ?? (d.met?.last ? { time: d.met.last.time } : null) }]));
  const datasets = Object.fromEntries(Object.entries(L.ndbc_buoys ?? {}).map(([id, f]) => [id, (f as { status?: object }).status ?? {}]));
  return { meta, live: { generated_at: L.generated_at, series, datasets } as unknown as Live, stations };
}

export async function ensureVar(_k: VarKey, _live: Live, _stations: StationData[], _sources: (html: string) => void): Promise<void> {
  // Every station view is in live.json; the Bottom view reads its own file (waterway/fleet-view.ts).
}

export function useVar(d: StationData, k: VarKey): void {
  const v = d.views[k] ?? (k === "temp" ? d.temp : EMPTY);
  Object.assign(d, { hourly: v.hourly, m36: v.m36, chg: v.chg, delta: v.delta, delta36: v.delta36 });
}

export function lastSeen(d: StationData): number {
  const t = (s: string | undefined) => (s ? Date.parse(s) / 1000 : -Infinity);
  return Math.max(t(d.obs.SFC?.time), t(d.met?.last?.time), t(LIVE?.ndbc_buoys?.[d.meta.id]?.last_obs?.wave?.time));
}

/** Waves: a buoy has a sensor where its window holds a wave height. */
export const wavesOf = (id: string): WaveSensor | null => ({ sensor: has(LIVE?.ndbc_buoys?.[id]?.wave_m) });

export function lastWave(id: string): WaveObs | null {
  const w = LIVE?.ndbc_buoys?.[id]?.last_obs?.wave;
  return w ? { time: w.time, hs_m: w.wave_m, hmax_m: null, tp_s: w.period_s, ta_s: null } : null;
}

export function wavesText(id: string, short = false): string {
  if (!wavesOf(id)?.sensor) return short ? "no sensor" : "Waves: no wave reading from this buoy in the last 30 days.";
  const w = lastWave(id);
  if (!w) return short ? "no reading" : "Waves: no recent reading.";
  const hours = (Date.now() - Date.parse(w.time)) / 3.6e6;
  if (hours <= 3) return short ? "published" : "Waves: significant height and dominant period, as NDBC publishes them.";
  const when = new Date(w.time).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  return short ? `offline, last reading ${when}` : `Waves: no reading since ${when}.`;
}

/** No NWS marine zones on this page yet: an empty set, so the banner never reads another waterway's alerts. */
export async function alertsNow(): Promise<AlertsNow> {
  return { generated_at: LIVE?.generated_at ?? new Date().toISOString(), zones: {}, alerts: [] };
}

export const infoUrl = (id: string): string | undefined => {
  const b = registry.ndbc_buoys.find((x) => x.id === id);
  return b ? `https://www.ndbc.noaa.gov/station_page.php?station=${b.ndbc_id}` : undefined;
};
