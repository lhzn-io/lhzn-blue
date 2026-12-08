/**
 * The Northeast U.S. Shelf's overview (/northeast-shelf/): cards for the shelf's pages and one table of its sources,
 * each with its newest run or reading as this site holds it and its age. No map: the page reads four small files.
 *
 * - Ocean models: the tile store's latest.json (shelf.py). NECOFS: when its forecast file was written; DOPPIO: when
 *   this site read it (its best time series names no single run). Through: the last time step.
 * - Wind models: the tile store's wind-latest.json (shelf_wind.py): each model's newest cycle among its time steps.
 * - NDBC buoys: v1/northeast-shelf/live.json (region.py); fleet bottom temperatures: fleet.json (region_fleet.py),
 *   its newest run's newest record per source.
 */
import "./site.css";
import "./away-links";
import "./models-page.css"; // the masthead and lede shared with the models pages
import "./shelf-portal.css";

const DATA = "/data/v1/northeast-shelf";
const TILES = import.meta.env.DEV ? "/tiles/shelf/v1/" : "https://tiles.lhzn.blue/shelf/v1/";
const $ = (id: string) => document.getElementById(id)!;
const HOUR_MS = 3_600_000;
const RECENT_H = 3; // a buoy counts as reporting with a reading in the last 3 hours

interface Row {
  source: string;
  kind: string;
  what: string; // "written", "read", "cycle", "newest"
  at: number | null; // ms
  through?: number | null; // ms, a forecast's last time step
  detail?: string;
  group: "ocean" | "wind" | "obs";
}

// ---------- Reading ----------

async function json<T>(url: string): Promise<T | null> {
  try {
    const r = await fetch(url);
    return r.ok ? ((await r.json()) as T) : null;
  } catch {
    return null;
  }
}

/** A time without a zone (NECOFS's netCDF history) is UTC. */
const ms = (s: string | null | undefined): number | null => {
  if (!s) return null;
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);
  return Number.isFinite(t) ? t : null;
};
const cycleMs = (c: string): number | null => ms(c.replace(/^(\d{4}-\d\d-\d\d)T(\d\d)Z$/, "$1T$2:00:00Z"));

interface OceanModel { t0: string; step: number; steps: number; prov?: { written?: string; run?: string }[] }
interface Ocean { generated_at: string; models: Record<string, OceanModel> }
interface WindModel { times: string[]; cycles?: [string, number][] }
interface Wind { models: Record<string, WindModel> }
interface Buoy { last_obs?: { time?: string } | null }
interface Live { ndbc_buoys?: Record<string, Buoy> }
interface Fleet {
  runs?: { at: string; newest: Record<string, string | null> }[];
  sources?: { id: string; name: string }[];
  source_ids?: string[];
  records?: { s?: number[] };
}

const OCEAN_NAMES: Record<string, [string, string]> = {
  necofs: ["NECOFS", "Ocean model, FVCOM triangular mesh"],
  doppio: ["DOPPIO", "Ocean model, ROMS 7 km grid"],
};
const WIND_NAMES: Record<string, [string, string]> = {
  hrrr: ["HRRR", "Wind model, 3 km grid"],
  gfs: ["GFS", "Wind model, 0.25 degree grid"],
};

function oceanRows(o: Ocean | null): Row[] {
  return Object.entries(OCEAN_NAMES).map(([id, [source, kind]]) => {
    const m = o?.models[id];
    if (!m) return { source, kind, what: "newest", at: null, group: "ocean" };
    const through = (ms(m.t0) ?? 0) + (m.steps - 1) * m.step * 1000;
    const written = m.prov?.map((p) => ms(p.written)).filter((t): t is number => t != null);
    return written?.length
      ? { source, kind, what: "written", at: Math.max(...written), through, group: "ocean" }
      : { source, kind, what: "read", at: ms(o!.generated_at), through, group: "ocean" };
  });
}

function windRows(w: Wind | null): Row[] {
  return Object.entries(WIND_NAMES).map(([id, [source, kind]]) => {
    const m = w?.models[id];
    if (!m) return { source, kind, what: "newest", at: null, group: "wind" };
    const cycles = (m.cycles ?? []).map(([c]) => cycleMs(c)).filter((t): t is number => t != null);
    return { source, kind, what: "cycle", at: cycles.length ? Math.max(...cycles) : null, through: ms(m.times.at(-1)), group: "wind" };
  });
}

function buoyRow(l: Live | null): Row {
  const times = Object.values(l?.ndbc_buoys ?? {}).map((b) => ms(b.last_obs?.time ?? null));
  const known = times.filter((t): t is number => t != null);
  const recent = known.filter((t) => Date.now() - t <= RECENT_H * HOUR_MS).length;
  return {
    source: "NDBC buoys", kind: "Water temperature, wind, waves", what: "newest", group: "obs",
    at: known.length ? Math.max(...known) : null,
    detail: l ? `${recent} of ${times.length} with a reading in the last ${RECENT_H} h` : undefined,
  };
}

function fleetRows(f: Fleet | null): Row[] {
  const run = f?.runs?.at(-1);
  const count = (id: string) => {
    const i = f?.source_ids?.indexOf(id) ?? -1;
    return (f?.records?.s ?? []).filter((s) => s === i).length;
  };
  return (f?.sources ?? []).map((s) => {
    const n = count(s.id);
    return {
      source: s.name, kind: "Bottom temperature", what: "newest", group: "obs" as const,
      at: ms(run?.newest[s.id] ?? null),
      detail: `${n.toLocaleString("en-US")} site-day${n === 1 ? "" : "s"} in the last 30 days`,
    };
  });
}

// ---------- Drawing ----------

const fmt = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" });
const when = (t: number) => `${fmt.format(new Date(t))} UTC`;
function age(t: number): string {
  const h = (Date.now() - t) / HOUR_MS;
  if (h < 1) return "under 1 h";
  if (h < 48) return `${Math.round(h)} h`;
  return `${(h / 24).toFixed(1)} days`;
}
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

function table(rows: Row[]): void {
  const body = document.querySelector<HTMLTableSectionElement>("#sources-table tbody")!;
  body.innerHTML = rows
    .map((r) => {
      const latest = r.at == null ? `<span class="np-missing">not available</span>` : `${r.what} ${when(r.at)}`;
      const extra = r.through != null ? `through ${when(r.through)}` : (r.detail ?? "");
      return `<tr><th scope="row">${esc(r.source)}</th><td>${esc(r.kind)}</td><td class="num">${latest}</td>` +
        `<td class="num">${r.at == null ? "" : age(r.at)}</td><td>${esc(extra)}</td></tr>`;
    })
    .join("");
}

/** One line per card: how far ahead each model runs, or how many buoys are reporting. */
function cards(rows: Row[]): void {
  const set = (key: string, text: string) => {
    const el = document.querySelector<HTMLElement>(`[data-fresh="${key}"]`);
    if (el) el.textContent = text;
  };
  const ahead = rows
    .filter((r) => r.group === "ocean")
    .map((r) => (r.through == null ? `${r.source} not available` : `${r.source} through ${when(r.through)}`))
    .join(" · ");
  set("ocean", ahead);
  set(
    "wind",
    rows
      .filter((r) => r.group === "wind")
      .map((r) => (r.through == null ? `${r.source} not available` : `${r.source} through ${when(r.through)}`))
      .join(" · "),
  );
  set("ocean3d", ahead);
  set("obs", rows.find((r) => r.source === "NDBC buoys")?.detail?.replace(/^(\d+ of \d+)/, "$1 buoys") ?? "");
}

// ---------- Page ----------

function wireTheme(): void {
  const btn = $("theme-toggle");
  const MOON = `<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path d="M13.5 10.2A6 6 0 0 1 5.8 2.5a6 6 0 1 0 7.7 7.7z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>`;
  const SUN = `<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><circle cx="8" cy="8" r="3" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M8 1.2v1.6M8 13.2v1.6M1.2 8h1.6M13.2 8h1.6M3.2 3.2l1.1 1.1M11.7 11.7l1.1 1.1M3.2 12.8l1.1-1.1M11.7 4.3l1.1-1.1" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>`;
  const light = () => document.documentElement.dataset.theme === "light";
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
  });
}

function wireNotes(): void {
  for (const b of document.querySelectorAll<HTMLButtonElement>(".np-i")) {
    const note = document.getElementById(b.getAttribute("aria-controls") ?? "");
    if (!note) continue;
    b.addEventListener("click", () => {
      note.hidden = !note.hidden;
      b.setAttribute("aria-expanded", String(!note.hidden));
    });
  }
}

async function main(): Promise<void> {
  wireTheme();
  wireNotes();
  const [ocean, wind, live, fleet] = await Promise.all([
    json<Ocean>(`${TILES}latest.json`),
    json<Wind>(`${TILES}wind-latest.json`),
    json<Live>(`${DATA}/live.json`),
    json<Fleet>(`${DATA}/fleet.json`),
  ]);
  const rows = [...oceanRows(ocean), ...windRows(wind), buoyRow(live), ...fleetRows(fleet)];
  table(rows);
  cards(rows);
}

void main();
