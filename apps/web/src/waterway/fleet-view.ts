/** The Bottom view: bottom temperatures from fishing gear and gliders (fleet.json, jobs: region_fleet.py), shown as
 * coverage and timeliness before any model comparison. Three parts:
 * - the map: one dot per source and site, sized by the days observed in the window; below the file's exact_zoom the
 *   sites are gathered into grid cells (grid_deg) per source, so the wide view reads as coverage, not as gear sites;
 * - a time strip: rows are sources (and their providers), columns days, the shade the number of site-days; per row
 *   the newest reading's age and the median delay before a record reached this page;
 * - a depth strip: each record's depth per source, with what "bottom" means for that source.
 * The window is the last 30 days, or the last 7 (the link's span=7). Sources are never pooled: FIShBOT already
 * includes some of the others. Loaded on demand by the pages that offer the view (PageParts.fleet). */
import { getJson } from "@lhzn-io/timecharts/series";
import { DATA } from "./data";
import { escHtml } from "./format";

interface FleetSource { id: string; name: string; kind: string; operator: string; depth_meaning: string; cadence: string; note: string; overlaps: string[]; info_url: string }
interface FleetDoc {
  generated_at: string;
  window_start: string;
  started: string;
  exact_zoom: number;
  grid_deg: number;
  sources: FleetSource[];
  source_ids: string[];
  providers: string[];
  provider_names: Record<string, string>;
  records: { s: number[]; p: number[]; day: string[]; lat: number[]; lon: number[]; t: (number | null)[]; z: (number | null)[]; h: (number | null)[]; n: number[]; obs: number[]; seen: (number | null)[] };
  runs: { at: string; newest: Record<string, string | null>; records: Record<string, number> }[];
}
interface Rec { s: number; p: string; day: string; lat: number; lon: number; t: number | null; z: number | null; h: number | null; n: number; obs: number; seen: number | null }

/** One color per source, in the registry's order (no red, no green, no gold: those are the site's advisory, map and
 * measurement roles), light and dark. */
const COLORS = {
  light: ["#2f6db5", "#7b4f9e", "#1b8580", "#8a6a3a", "#a8497e"],
  dark: ["#7fb0ee", "#c3a1e6", "#5fcfc8", "#d0b07e", "#e79cc4"],
};
const color = (i: number) => (document.documentElement.dataset.theme === "light" ? COLORS.light : COLORS.dark)[i % 5];

let DOC: FleetDoc | null = null;
let RECS: Rec[] = [];
let LOADING: Promise<void> | null = null;
let SPAN = new URLSearchParams(location.search).get("span") === "7" ? 7 : 30;
let ON = false;
let HOST: { syncUrl(): void; redrawStatus(): void } | null = null;
let EL: HTMLElement | null = null;

/** The window in days (30, or 7 zoomed in), for the page's link. */
export const span = (): number => SPAN;

async function load(): Promise<void> {
  LOADING ??= getJson<FleetDoc>(`${DATA}/fleet.json`).then((doc) => {
    DOC = doc;
    const r = doc.records;
    RECS = r.s.map((s, i) => ({ s, p: doc.providers[r.p[i]] ?? "", day: r.day[i], lat: r.lat[i], lon: r.lon[i], t: r.t[i], z: r.z[i], h: r.h[i], n: r.n[i], obs: r.obs[i], seen: r.seen[i] }));
  });
  return LOADING;
}

const dayMs = 86400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** The days in the window, oldest first, ending on the file's day. */
function days(): string[] {
  const end = Date.parse(DOC!.generated_at.slice(0, 10));
  return Array.from({ length: SPAN }, (_, i) => isoDay(end - (SPAN - 1 - i) * dayMs));
}
const inWindow = (): Rec[] => {
  const first = days()[0];
  return RECS.filter((r) => r.day >= first);
};
const providerName = (p: string) => DOC?.provider_names[p] ?? p;

/* ---------- Map ---------- */

type Feature = { type: "Feature"; geometry: { type: "Point"; coordinates: [number, number] }; properties: Record<string, string | number | null> };
const fc = (features: Feature[]) => ({ type: "FeatureCollection" as const, features });

/** Sites (exact) and grid cells (wide): one feature per source and place, with the days observed. */
function features(): { exact: Feature[]; grid: Feature[] } {
  const g = DOC!.grid_deg;
  const sites = new Map<string, { s: number; lat: number; lon: number; days: Set<string>; n: number; last: Rec; providers: Set<string> }>();
  const cells = new Map<string, { s: number; lat: number; lon: number; days: Set<string>; sites: Set<string>; n: number }>();
  for (const r of inWindow()) {
    const sk = `${r.s}|${r.lat.toFixed(3)}|${r.lon.toFixed(3)}`;
    const site = sites.get(sk) ?? { s: r.s, lat: r.lat, lon: r.lon, days: new Set(), n: 0, last: r, providers: new Set() };
    site.days.add(r.day);
    site.n += r.n;
    site.providers.add(providerName(r.p));
    if (r.day >= site.last.day) site.last = r;
    sites.set(sk, site);
    const [cy, cx] = [Math.floor(r.lat / g), Math.floor(r.lon / g)];
    const ck = `${r.s}|${cy}|${cx}`;
    const cell = cells.get(ck) ?? { s: r.s, lat: (cy + 0.5) * g, lon: (cx + 0.5) * g, days: new Set(), sites: new Set(), n: 0 };
    cell.days.add(r.day);
    cell.sites.add(sk);
    cell.n += r.n;
    cells.set(ck, cell);
  }
  const src = (s: number) => DOC!.sources[s]?.name ?? "";
  return {
    exact: [...sites.values()].map((v) => ({
      type: "Feature", geometry: { type: "Point", coordinates: [v.lon, v.lat] },
      properties: { s: v.s, source: src(v.s), days: v.days.size, n: v.n, providers: [...v.providers].join(", "), lastDay: v.last.day, t: v.last.t, z: v.last.z },
    })),
    grid: [...cells.values()].map((v) => ({
      type: "Feature", geometry: { type: "Point", coordinates: [v.lon, v.lat] },
      properties: { s: v.s, source: src(v.s), days: v.days.size, sites: v.sites.size, n: v.n },
    })),
  };
}

const LAYERS = ["fleet-grid", "fleet-exact"] as const;
const colorExpr = () => ["match", ["get", "s"], ...[0, 1, 2, 3, 4].flatMap((i) => [i, color(i)]), color(0)];

async function syncMap(): Promise<void> {
  const mapMod = await import("../map");
  const map = await mapMod.mapReady();
  const add = (m: typeof map) => {
    if (!DOC) return;
    const f = features();
    const z = DOC.exact_zoom;
    for (const [id, data, min, max] of [["fleet-grid", f.grid, 0, z], ["fleet-exact", f.exact, z, 24]] as const) {
      const source = m.getSource(id) as { setData(d: unknown): void } | undefined;
      if (source) source.setData(fc(data as Feature[]));
      else m.addSource(id, { type: "geojson", data: fc(data as Feature[]) });
      if (!m.getLayer(id))
        m.addLayer({
          id, type: "circle", source: id, minzoom: min, maxzoom: max,
          paint: {
            "circle-color": colorExpr() as never,
            "circle-opacity": 0.75,
            "circle-radius": ["interpolate", ["linear"], ["get", "days"], 1, id === "fleet-grid" ? 3 : 2.5, 30, id === "fleet-grid" ? 9 : 7] as never,
            "circle-stroke-width": 0.6,
            "circle-stroke-color": document.documentElement.dataset.theme === "light" ? "#faf7f0" : "#111111",
          },
        });
      else m.setPaintProperty(id, "circle-color", colorExpr() as never);
      m.setLayoutProperty(id, "visibility", ON ? "visible" : "none");
    }
  };
  if (!HOOKED) {
    HOOKED = true;
    mapMod.onStyle((m) => add(m)); // again after a theme change replaces the style
    for (const id of LAYERS) {
      map.on("click", id, (e) => {
        const p = e.features?.[0]?.properties as Record<string, string | number | null> | undefined;
        if (!p) return;
        void popup(map, e.lngLat, id === "fleet-grid"
          ? `<b>${escHtml(String(p.source))}</b><br>${p.sites} site${p.sites === 1 ? "" : "s"} in this ${DOC!.grid_deg}&deg; cell; ${p.days} of the last ${SPAN} days observed. Zoom in for the sites.`
          : `<b>${escHtml(String(p.source))}</b>: ${escHtml(String(p.providers))}<br>${p.days} of the last ${SPAN} days observed; last ${p.lastDay}${p.t != null ? `, ${Number(p.t).toFixed(1)} &deg;C` : ""}${p.z != null ? ` at ${Math.round(Number(p.z))} m` : ""}.`);
      });
      map.on("mouseenter", id, () => (map.getCanvas().style.cursor = "pointer"));
      map.on("mouseleave", id, () => (map.getCanvas().style.cursor = ""));
    }
  }
  if (map.isStyleLoaded()) add(map);
}
let HOOKED = false;

async function popup(map: import("maplibre-gl").Map, at: import("maplibre-gl").LngLat, html: string): Promise<void> {
  const { default: maplibregl } = await import("maplibre-gl");
  new maplibregl.Popup({ closeButton: true, maxWidth: "260px", className: "fleet-pop" }).setLngLat(at).setHTML(html).addTo(map);
}

/* ---------- Panel ---------- */

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const hoursText = (h: number) => (h < 48 ? `${Math.round(h)} h` : `${(h / 24).toFixed(h < 240 ? 1 : 0)} days`);

/** Per source: the newest reading's age (the latest run's), and the median delay of the records first held after
 * the file began (a backlog held by the first run has no arrival time). */
function timeliness(i: number): { newest: string; delay: string } {
  const id = DOC!.source_ids[i];
  const run = DOC!.runs[DOC!.runs.length - 1];
  const t = run?.newest[id];
  const newest = t ? `newest ${hoursText((Date.parse(DOC!.generated_at) - Date.parse(t)) / 3.6e6)} old` : "no records";
  const lags = RECS.filter((r) => r.s === i && r.seen != null).map((r) => (r.seen as number) - r.obs);
  const m = median(lags);
  const delay = m != null && lags.length >= 5
    ? `median delay ${hoursText(m)} (${lags.length} records)`
    : `delay measured from ${new Date(DOC!.started).toLocaleDateString("en-US", { month: "short", day: "numeric" })}`;
  return { newest, delay };
}

/** Rows: each source, then its providers where it has more than one. */
function rows(recs: Rec[]): { s: number; p: string | null; label: string }[] {
  const out: { s: number; p: string | null; label: string }[] = [];
  DOC!.sources.forEach((src, s) => {
    out.push({ s, p: null, label: src.name });
    const provs = [...new Set(recs.filter((r) => r.s === s).map((r) => r.p))].sort();
    if (provs.length > 1) for (const p of provs) out.push({ s, p, label: providerName(p) });
  });
  return out;
}

function stripSvg(recs: Rec[]): string {
  const ds = days();
  const rs = rows(recs);
  const [labelW, cell, rowH, top] = [190, Math.max(6, Math.min(64, 560 / ds.length)), 15, 16];
  const w = labelW + ds.length * cell + 4;
  const h = top + rs.length * rowH + 4;
  const count = new Map<string, number>();
  for (const r of recs) {
    for (const k of [`${r.s}||${r.day}`, `${r.s}|${r.p}|${r.day}`]) count.set(k, (count.get(k) ?? 0) + 1);
  }
  const max = Math.max(1, ...count.values());
  const shade = (n: number) => 0.18 + (0.82 * Math.log1p(n)) / Math.log1p(max);
  let svg = "";
  ds.forEach((d, j) => {
    const x = labelW + j * cell;
    const dt = new Date(`${d}T12:00:00Z`);
    if (SPAN === 7 || j === 0 || dt.getUTCDay() === 1) // every day zoomed in; Mondays across the month
      svg += `<text x="${x + cell / 2}" y="10" text-anchor="middle" class="fleet-tick">${dt.getUTCMonth() + 1}/${dt.getUTCDate()}</text>`;
  });
  rs.forEach((row, k) => {
    const y = top + k * rowH;
    svg += `<text x="${row.p ? 12 : 0}" y="${y + rowH - 4}" class="${row.p ? "fleet-sub" : "fleet-row"}">${escHtml(row.label)}</text>`;
    svg += `<line x1="${labelW}" x2="${labelW + ds.length * cell}" y1="${y + rowH - 0.5}" y2="${y + rowH - 0.5}" class="fleet-rule"/>`;
    ds.forEach((d, j) => {
      const n = count.get(`${row.s}|${row.p ?? ""}|${d}`) ?? 0;
      if (!n) return;
      svg += `<rect x="${labelW + j * cell + 0.5}" y="${y + 2}" width="${cell - 1}" height="${rowH - 4}" fill="${color(row.s)}" fill-opacity="${shade(n).toFixed(2)}"><title>${escHtml(row.label)}, ${d}: ${n} site-day${n === 1 ? "" : "s"}</title></rect>`;
    });
  });
  return `<svg class="fleet-strip" viewBox="0 0 ${w} ${h}" width="${w}" role="img" aria-label="Records per source and day">${svg}</svg>`;
}

function depthSvg(recs: Rec[]): string {
  const src = DOC!.sources;
  const zs = recs.map((r) => r.z).filter((z): z is number => z != null);
  const zmax = Math.max(50, ...zs);
  const [labelW, plotW, rowH, top] = [190, 560, 22, 6];
  const x = (z: number) => labelW + (Math.sqrt(z) / Math.sqrt(zmax)) * plotW;
  const h = top + src.length * rowH + 22;
  let svg = "";
  const ticks = [0, 10, 25, 50, 100, 200, 400, 800, 1600].filter((t) => t <= zmax);
  for (const t of ticks) svg += `<line x1="${x(t)}" x2="${x(t)}" y1="${top}" y2="${h - 16}" class="fleet-rule"/><text x="${x(t)}" y="${h - 4}" text-anchor="middle" class="fleet-tick">${t}</text>`;
  src.forEach((s, i) => {
    const y = top + i * rowH;
    svg += `<text x="0" y="${y + rowH / 2 + 4}" class="fleet-row">${escHtml(s.name)}</text>`;
    let k = 0;
    for (const r of recs) {
      if (r.s !== i || r.z == null) continue;
      const jitter = ((k++ * 7919) % 13) / 13 - 0.5; // a fixed spread, so a redraw does not move the dots
      svg += `<circle cx="${x(r.z).toFixed(1)}" cy="${(y + rowH / 2 + jitter * (rowH - 8)).toFixed(1)}" r="1.8" fill="${color(i)}" fill-opacity="0.45"/>`;
    }
  });
  return `<svg class="fleet-depth" viewBox="0 0 ${labelW + plotW + 10} ${h}" width="${labelW + plotW + 10}" role="img" aria-label="Depth of each record, meters, by source">${svg}</svg>`;
}

function tableHtml(recs: Rec[]): string {
  const body = DOC!.sources.map((s, i) => {
    const mine = recs.filter((r) => r.s === i);
    const sites = new Set(mine.map((r) => `${r.lat.toFixed(3)}|${r.lon.toFixed(3)}`)).size;
    const daysSeen = new Set(mine.map((r) => r.day)).size;
    const t = timeliness(i);
    return `<tr><th scope="row"><span class="fleet-key" style="background:${color(i)}"></span>${escHtml(s.name)}<br><small>${escHtml(s.operator)}; ${escHtml(s.cadence)}</small></th>` +
      `<td>${mine.length.toLocaleString("en-US")}</td><td>${sites.toLocaleString("en-US")}</td><td>${daysSeen} of ${SPAN}</td>` +
      `<td>${t.newest}<br><small>${t.delay}</small></td></tr>`;
  }).join("");
  return `<table class="fleet-table"><caption>Bottom observations, last ${SPAN} days: records per source and site, and how current each source is</caption>` +
    `<thead><tr><th>Source</th><th>Site-days</th><th>Sites</th><th>Days</th><th>Timeliness</th></tr></thead><tbody>${body}</tbody></table>`;
}

/** What each source is, and what its depth means. */
function sourcesHtml(): string {
  const meaning: Record<string, string> = {
    grid: "the grid cell's depth (a daily mean of the readings in it)",
    seabed: "the sensor's pressure: on the seabed",
    "deepest point": "the deepest reading, which may sit above the seabed",
  };
  return `<ul class="fleet-sources">${DOC!.sources.map((s, i) => {
    const over = s.overlaps.length ? ` Includes the ${s.overlaps.map((o) => DOC!.sources.find((x) => x.id === o)?.name ?? o).join(" and the ")}; counted apart.` : "";
    return `<li><span class="fleet-key" style="background:${color(i)}"></span><a href="${s.info_url}">${escHtml(s.name)}</a> (${escHtml(s.operator)}). ${escHtml(s.note)} Depth: ${meaning[s.depth_meaning] ?? escHtml(s.depth_meaning)}.${over}</li>`;
  }).join("")}</ul>`;
}

function render(): void {
  if (!EL || !DOC) return;
  const recs = inWindow();
  const ds = days();
  EL.innerHTML =
    `<h2 class="station-group">Bottom temperature from fishing gear and gliders</h2>` +
    `<div class="fleet-bar"><p class="note">Where and when each source reported over the last ${SPAN} days (${ds[0]} to ${ds[ds.length - 1]}, UTC), and how long its records took to reach this page. Coverage only: no comparison with the models here.</p>` +
    `<span class="tabs" role="group" aria-label="Window"><button class="tab" type="button" data-span="30" aria-pressed="${SPAN === 30}">30 days</button><button class="tab" type="button" data-span="7" aria-pressed="${SPAN === 7}">7 days</button></span></div>` +
    `<figure class="fleet-fig"><figcaption>Site-days per source and day (darker: more)</figcaption><div class="fleet-scroll">${stripSvg(recs)}</div></figure>` +
    `<figure class="fleet-fig"><figcaption>Depth of each record, meters (square-root scale)</figcaption><div class="fleet-scroll">${depthSvg(recs)}</div></figure>` +
    `<p class="note">On the map: one dot per source and site, larger for more days observed; zoomed out, sites are gathered into ${DOC.grid_deg}&deg; cells per source. Positions as each source serves them.</p>` +
    sourcesHtml();
  EL.querySelectorAll<HTMLButtonElement>("[data-span]").forEach((b) =>
    b.addEventListener("click", (ev) => {
      ev.stopPropagation(); // the sections' own tab handler expects a station around a tab
      SPAN = Number(b.dataset.span) === 7 ? 7 : 30;
      render();
      void syncMap();
      HOST?.syncUrl();
    }),
  );
  HOST?.redrawStatus();
}

/** The status column in the Bottom view: the sources, their counts in the window and their timeliness. */
export function statusHtml(): string {
  if (!DOC) return `<p class="note">Loading the bottom observations.</p>`;
  return `<div class="fleet-scroll">${tableHtml(inWindow())}</div>`;
}

/** Show or hide the view: its panel in `el` (the page's section area) and its map layers. */
export async function show(on: boolean, el: HTMLElement | null, host: { syncUrl(): void; redrawStatus(): void }): Promise<void> {
  ON = on;
  HOST = host;
  if (!on) {
    if (DOC) void syncMap();
    return;
  }
  EL = el;
  if (EL && !DOC) EL.innerHTML = `<h2 class="station-group">Bottom temperature from fishing gear and gliders</h2><p class="note">Loading.</p>`;
  try {
    await load();
  } catch (err) {
    console.error(err);
    if (EL) EL.innerHTML = `<h2 class="station-group">Bottom temperature from fishing gear and gliders</h2><p class="note">The bottom observations file is unavailable.</p>`;
    return;
  }
  if (!ON) return;
  render();
  await syncMap();
}
