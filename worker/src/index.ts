/**
 * longhorizon.blue edge: serves the static site and the page's data files from Workers KV, where
 * the ingest jobs write them. Its one computation is the wind mark (mark.ts): the last week's daily
 * peak wind, as the favicon and as /mark/wind.json.
 *
 * The data files exist for this site's pages; they are not a supported public API yet. They are
 * same-origin only (no CORS) and throttled per client address, so the free-plan request allowance
 * goes to people reading the page. /mark/wind.json is the exception: open to any site, cached an hour.
 */

import buoys from "../../stations/stations.json";
import shore from "../../stations/shore.json";
import usgsTidal from "../../stations/usgs-tidal.json";
import airports from "../../stations/asos.json";
import rivers from "../../stations/rivers.json";
import plotPages from "../../apps/web/src/waterway/plot-pages.json";
import { mark } from "./mark";

interface KV {
  get(key: string, options: { type: "stream"; cacheTtl?: number }): Promise<ReadableStream | null>;
  get(key: string, options: { type: "text"; cacheTtl?: number }): Promise<string | null>;
}

declare class HTMLRewriter {
  on(selector: string, handlers: { element(el: { setAttribute(name: string, value: string): void }): void }): HTMLRewriter;
  transform(res: Response): Response;
}

interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

interface Env {
  ASSETS: { fetch(req: Request): Promise<Response> };
  DATA: KV;
  LIMITER?: RateLimit;
}

// The only data the Worker serves, with edge and browser cache lifetimes in seconds.
const FILES: Record<string, number> = {
  "v1/live.json": 300,
  "v1/history.json": 300,
  "v1/history-salinity.json": 300,
  "v1/history-oxygen.json": 300,
  "v1/history-waves.json": 300,
  "v1/history-met.json": 300,
  "v1/forecast-hrrr.json": 300,
  "v1/forecast-verification.json": 300,
  "v1/history-turbidity.json": 300,
  "v1/shore.json": 300,
  "v1/shore-tides.json": 300,
  "v1/shore-history.json": 300,
  "v1/rivers.json": 300,
  "v1/rivers-history.json": 300,
  "v1/usgs-tidal.json": 300,
  "v1/waves-nwps.json": 1800,
  "v1/waves-necofs.json": 1800,
  "v1/advisories.json": 3600,
  "v1/advisories-now.json": 300,
  "v1/panels.json": 300,
  "v1/fields/sst.json": 3600,
  "v1/fields/chl.json": 3600,
  "v1/fields/kd490.json": 3600,
  "v1/fields/currents.bin": 3600,
  "v1/fields/hrrr-wind.json": 600,
  "v1/fields/hrrr-wind-near.json": 600, // the hours around now from hrrr-wind.json, for the map's first view
  "v1/fields/nwps-waves.json": 1800,
  "v1/fields/nwps-waves-near.json": 1800, // the hours around now from nwps-waves.json, for the map's first view
  "v1/fields/wind-against-tide.json": 1800,
  "v1/fields/rips.json": 3600,
  "v1/fields/hfradar.json": 1800, // HF radar surface currents, the last 72 hours (the jobs' hfradar.py)
  "v1/fields/necofs-at-radar.json": 3600, // NECOFS runs as issued at the HF radar cells (the jobs' hfradar.py)
  "v1/asos.json": 300,
  "v1/current-phase.json": 1800,
  "v1/forecast-gfs.json": 1800, // GFS at the stations past HRRR's 48 h (jobs: gfs.py)
  "v1/forecast-verification-gfs.json": 3600, // GFS scored at the buoys (jobs: verify.py)
  "v1/forecast-hrdps.json": 1800, // ECCC HRDPS at the stations (jobs: hrdps.py)
  "v1/forecast-verification-hrdps.json": 3600, // HRDPS scored at the buoys (jobs: verify.py)
  // HRRR's last forecast before each hour, per station (from 2024).
  ...Object.fromEntries(["WLIS", "EXRX", "ARTG", "CLIS", "KPTN", "BRPT", "NWHV", "NLON", "KBDR", "KHVN"].flatMap((id) => [[`v1/hrrr-history/${id}.json`, 3600], [`v1/hrrr-history/${id}-recent.json`, 3600]])),
  "v1/fields/model-grids.json": 3600,
  "v1/fields/wave-grids.json": 3600,
  "v1/fields/currents-mesh.json": 86400,
  "v1/fields/sst-90d.bin": 3600,
  "v1/fields/chl-90d.bin": 3600,
  "v1/fields/kd490-90d.bin": 3600,
  // The /long-island-sound/currents-3d/ page's 3D view, two places (the eastern Sound, and the whole Sound under
  // sound/): the model's rolling windows, rewritten daily (jobs: lis_pane.py).
  ...Object.fromEntries(
    ["", "sound/"].flatMap((p) => [[`v1/lis-pane/${p}window.bin`, 3600], [`v1/lis-pane/${p}mesh.json`, 3600],
      [`v1/lis-pane/${p}nodes.f32`, 86400], [`v1/lis-pane/${p}tri.u16`, 86400]]),
  ),
  "v1/lis-pane/sound/section.bin": 3600,
  // The /piscataqua-region/ waterway (jobs: region.py), under its own prefix.
  ...Object.fromEntries(
    ([["live.json", 300], ["history.json", 3600], ["fields/currents.bin", 3600], ["fields/currents-mesh.json", 86400],
      ["fields/sst.json", 3600], ["fields/sst-90d.bin", 3600], ["fields/hrrr-wind.json", 600], ["hrrr-history.json", 3600],
      ["fields/necofs-waves.json", 3600], ["fields/wind-against-tide.json", 3600], ["shore-tides.json", 3600], ["forecast-hrrr.json", 600]] as const).map(([f, s]) => [`v1/piscataqua-region/${f}`, s]),
  ),
  // The /northeast-shelf/observations/ page (jobs: region.py --region northeast-shelf, region_fleet.py).
  "v1/northeast-shelf/live.json": 300,
  "v1/northeast-shelf/fleet.json": 1800,
  "v1/northeast-shelf/forecast-hrrr.json": 600,
  "v1/northeast-shelf/ndbc-history.json": 3600, // two years of buoy water temperature, written once a day
};

async function data(req: Request, env: Env, path: string): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
  const key = path.slice("/data/".length);
  const seconds = FILES[key];
  if (seconds === undefined) return new Response("Not found", { status: 404 });
  if (env.LIMITER) {
    const ip = req.headers.get("cf-connecting-ip") ?? "unknown";
    const { success } = await env.LIMITER.limit({ key: ip });
    if (!success) {
      return new Response("Too many requests. These files serve the longhorizon.blue pages and are not a public API.", {
        status: 429,
        headers: { "retry-after": "60" },
      });
    }
  }
  // Keep the edge copy of the KV value short (60 s, the minimum), so a new upload shows within a minute;
  // the browser still caches for `seconds`.
  const body = await env.DATA.get(key, { type: "stream", cacheTtl: 60 });
  if (body === null) return new Response("Not found", { status: 404 });
  return new Response(req.method === "HEAD" ? null : body, {
    status: 200,
    headers: {
      // JSON, or binary the page reads itself (the gzipped histories, the 3D view's typed arrays).
      "content-type": key.endsWith(".json") ? "application/json; charset=utf-8" : "application/octet-stream",
      "cache-control": `public, max-age=${seconds}`,
      "x-robots-tag": "noindex",
    },
  });
}

// Waterway pages with a page per station: /<waterway>/<station>/ is the waterway's own page, which reads the station
// from the path (so a station's address can be shared and Back works without page code). The Sound has pages of its
// own at that depth (forecast, tides, models), so its station paths are its stations; elsewhere the page sends an
// unknown station back to the overview. A waterway's page may sit below another page (the Northeast Shelf's
// observations).
const ids = (...files: { stations: { id: string }[] }[]) => new Set(files.flatMap((f) => f.stations.map((s) => s.id.toLowerCase())));
const WATERWAYS: Record<string, Set<string> | null> = {
  "long-island-sound": ids(buoys, shore, airports, { stations: shore.meters }, { stations: usgsTidal.gauges }),
  "piscataqua-region": null,
  "northeast-shelf/observations": null,
};
/** River gauges: their plots have pages (/long-island-sound/conn/flow/), but a gauge has no station page. */
const PLOT_ONLY: Record<string, Set<string>> = {
  "long-island-sound": new Set(rivers.gauges.map((g) => g.id.toLowerCase())),
};
/** A station's page, or one of its plots' pages (the plot alone, with the time bar: waterway/embed.ts); the plots are
 * the page's own list. */
const STATION_PATH = new RegExp(
  `^/(${Object.keys(WATERWAYS).sort((a, b) => b.length - a.length).join("|")})/([a-z0-9-]{2,20})(?:/(${Object.keys(plotPages).join("|")}))?/?$`,
  "i",
);

/** A virtual buoy's page (/long-island-sound/at/41.050,-72.900/: the point read from the models only, see the page's
 * waterway/virtual.ts), or its wind plot's page (.../wind/): the waterway's page, kept out of search results, with the
 * waterway as its canonical address. */
const POINT_PATH = /^\/([a-z0-9-]+)\/at\/(-?\d{1,2}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?)(?:\/(?:wind|next-48h))?\/?$/i;
const POINT_PAGES = new Set(["long-island-sound", "piscataqua-region"]);

/** A current meter's full station view (/northeast-shelf/observations/meters/coops-n03020/): the observations page,
 * which opens the meter from its path (waterway/page.ts). The page sends an id it does not hold to the Current meters
 * view. */
const METER_PATH = /^\/(northeast-shelf\/observations)\/meters\/([a-z0-9-]{2,24})\/?$/i;

/** Waterways kept out of search results: what the Worker serves under them carries the noindex that _headers gives
 * their static files. */
const UNLISTED = ["/piscataqua-region/", "/northeast-shelf/observations/"];

export default {
  async fetch(req: Request, env: Env, ctx?: { waitUntil(p: Promise<unknown>): void }): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/data/")) return data(req, env, url.pathname);
    const m = await mark(req, env, url, ctx); // /mark/wind.json and /favicon.svg
    if (m) return m;
    const res = await page(req, env, url);
    if (!UNLISTED.some((p) => url.pathname.startsWith(p))) return res;
    const out = new Response(res.body, res);
    out.headers.set("X-Robots-Tag", "noindex, nofollow");
    return out;
  },
};

/** The UNH buoy page's old addresses (/piscataqua/, /portsmouth-harbor/ and its currents page): the buoy has its own
 * site now. The query (a time and view) goes along, and the browser keeps a #map hash. */
const MOVED = "https://aquafort.longhorizon.blue";
const MOVED_PATH = /^\/(?:piscataqua|portsmouth-harbor)(\/currents)?(?:\/.*)?$/;

/** The Northeast U.S. Shelf's own address is its overview (2026-12). "Ocean models compared" was there before it moved
 * to a page of its own: a link with a query (a period, an hour, a box, a depth) was that page's, so it still goes
 * there (302), the query along; the browser keeps any hash. */
const SHELF_PATH = /^\/northeast-shelf\/?$/;
const SHELF_MODELS = "/northeast-shelf/ocean-models/";

/** Pages that moved on the site: the old address (any case, with or without its trailing slash) to the new,
 * permanently, the query along; the browser keeps a #hash. "Forecast verification" became "Forecast scores" under
 * Forecasts (2026-12). The references and the comfort index method moved into the docs (2026-12); the docs'
 * references page keeps each entry's anchor by key, so /references/#key still lands on the entry. */
const MOVED_PAGES: Record<string, string> = {
  "/long-island-sound/forecast": "/long-island-sound/forecasts/scores/",
  "/references": "/docs/references/",
  "/about/comfort-index": "/docs/layers/comfort-index/",
};

/** A page: a station's address serves its waterway's page; anything else, the static assets. */
async function page(req: Request, env: Env, url: URL): Promise<Response> {
  const to = MOVED_PAGES[url.pathname.toLowerCase().replace(/\/+$/, "")];
  if (to) return Response.redirect(`${url.origin}${to}${url.search}`, 301);
  if (SHELF_PATH.test(url.pathname) && url.search) return Response.redirect(`${url.origin}${SHELF_MODELS}${url.search}`, 302);
  const moved = MOVED_PATH.exec(url.pathname.toLowerCase());
  if (moved) return Response.redirect(`${MOVED}${moved[1] ? "/currents/" : "/"}${url.search}`, 301);
  const pt = POINT_PATH.exec(url.pathname);
  if (pt && POINT_PAGES.has(pt[1])) {
    if (!url.pathname.endsWith("/")) return Response.redirect(`${url.origin}${url.pathname}/${url.search}`, 301);
    const home = new URL(url);
    home.pathname = `/${pt[1]}/`;
    const res = await env.ASSETS.fetch(new Request(home, req));
    const out = new Response(res.body, res);
    out.headers.set("X-Robots-Tag", "noindex, nofollow");
    return out;
  }
  const meter = METER_PATH.exec(url.pathname);
  if (meter) {
    // One address per meter: lower case, with the trailing slash.
    const path = `/${meter[1]}/meters/${meter[2].toLowerCase()}/`;
    if (url.pathname !== path) return Response.redirect(`${url.origin}${path}${url.search}`, 301);
    const home = new URL(url);
    home.pathname = `/${meter[1]}/`;
    const res = await env.ASSETS.fetch(new Request(home, req));
    return new HTMLRewriter()
      .on('link[rel="canonical"]', { element: (el) => el.setAttribute("href", `https://longhorizon.blue${path}`) })
      .transform(res);
  }
  const m = STATION_PATH.exec(url.pathname);
  const stations = m && Object.hasOwn(WATERWAYS, m[1]) ? WATERWAYS[m[1]] : undefined;
  const gauge = !!m?.[3] && !!PLOT_ONLY[m[1]]?.has(m[2].toLowerCase());
  if (m && stations !== undefined && (!stations || stations.has(m[2].toLowerCase()) || gauge)) {
    // One address per station (and plot): lower case, with the trailing slash.
    const station = `/${m[1]}/${m[2].toLowerCase()}/`;
    const path = m[3] ? `${station}${m[3].toLowerCase()}/` : station;
    if (url.pathname !== path) return Response.redirect(`${url.origin}${path}${url.search}`, 301);
    const home = new URL(url);
    home.pathname = `/${m[1]}/`;
    const res = await env.ASSETS.fetch(new Request(home, req));
    // The station's own address as the canonical one (the page's says the waterway's); a plot page points to its
    // station's (a gauge's, to the waterway's) and stays out of search results, so search sees one page per station.
    const out = new HTMLRewriter()
      .on('link[rel="canonical"]', { element: (el) => el.setAttribute("href", `https://longhorizon.blue${gauge ? `/${m[1]}/` : station}`) })
      .transform(res);
    if (!m[3]) return out;
    const plot = new Response(out.body, out);
    plot.headers.set("X-Robots-Tag", "noindex");
    return plot;
  }
  return env.ASSETS.fetch(req);
}
