/** A waterway's data adapter (adapters/<id>.ts): what the engine (waterway/page.ts) reads from it. Adapters are ES
 * modules passed whole (`import * as adapter`), so a member exported with `let` reads live as the adapter updates it.
 * The first four are required; the rest are parts only some waterways have, and the engine does without each one when
 * it is absent. */
import type { Live, Meta, WaveHistory, WaveLive, WaveObs } from "@lhzn-io/timecharts/series";
import type { AlertsNow } from "../advisory";
import type { StationData, VarKey } from "./station-data";

/** Image panels on the operator's site for a station (LISICOS): the only recent view of series the data server does not
 * publish. */
export type Panels = { weather?: string; water_quality?: string; waves?: string };
/** Whether a buoy has a wave sensor, and the dataset its waves come from. */
export type WaveSensor = { sensor: boolean; dataset?: string };

export interface Adapter {
  /** The registry, the newest readings and the stations, built for the first view. */
  load(): Promise<{ meta: Meta; live: Live; stations: StationData[] }>;
  /** The time of a station's newest reading at any depth (epoch seconds; -Infinity if none). */
  lastSeen(d: StationData): number;
  /** Load a view's history for the stations, once; `sources` adds its credits to the page's notes. */
  ensureVar(k: VarKey, live: Live, stations: StationData[], sources: (html: string) => void): Promise<void>;
  /** Make a loaded view the station's current series. */
  useVar(d: StationData, k: VarKey): void;

  /** The NWS alerts in force, where the waterway's own files carry them (the banner otherwise reads the shared
   * advisories-now.json). Called again on each refresh. */
  alertsNow?(): Promise<AlertsNow>;
  /** Start loading a view's history early, before the page asks for it. */
  prefetchVar?(k: VarKey): void;
  /** Stations that join after the first ones (shore stations, gauges, airports): started before load(), joined to the
   * stations as their files arrive. `extras` is what startExtras returned. */
  startExtras?(): unknown;
  joinExtras?(
    stations: StationData[],
    extras: unknown,
    on: { changed(table: boolean): void; sources(html: string): void; usgs(u: unknown): void; history(): void },
  ): Promise<void>;
  /** Ask for the shore stations' long water records, which load only once a view shows them. */
  wantShoreHistory?(): void;
  /** Shore stations and current meters in the registry: a station page's kind before the data arrives, and a meter
   * page's map center. */
  readonly SHORE?: readonly { id: string }[];
  readonly METERS?: readonly { id: string; lat: number; lon: number }[];
  /** River sections (the Rivers view) and the turbidity section (the Turbidity view), once loaded. */
  readonly RIVER_SECTIONS?: StationData[];
  readonly TURB_SECTION?: StationData | null;
  /** A buoy's page at its operator. */
  infoUrl?(id: string): string | undefined;
  /** A station's image panels on the operator's site. */
  panelsOf?(id: string): Panels;
  /** Wave sensors: which buoys have one, its last reading, a sentence on its status, and the hourly check and record
   * metadata behind them. */
  wavesOf?(id: string): WaveSensor | null;
  lastWave?(id: string): WaveObs | null;
  wavesText?(id: string, short?: boolean): string;
  readonly WAVE_LIVE?: Record<string, WaveLive>;
  readonly WAVE_META?: WaveHistory["meta"];
}
