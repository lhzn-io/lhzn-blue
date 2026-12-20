import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { defineConfig, loadEnv, type Plugin } from "vite";
import plotPages from "./src/waterway/plot-pages.json";
import sections from "./src/waterway/sections.json";

const REPO = resolve(import.meta.dirname, "../..");

/** Each waterway page's nav, the same on all of them: <!--wnav:<waterway>:<id>--> in the page's HTML becomes the
 * waterway's pages as links (src/waterway/sections.json), the page's own marked current. A group ([id, label, pages])
 * is a <details> menu, its label marked when it holds the page. Static HTML, so the links are there for readers
 * without JavaScript and for crawlers; a small inline script only closes an open menu on a click elsewhere or Escape. */
type NavPage = [string, string, string, string];
type NavGroup = [string, string, NavPage[]];
const NAV_CLOSE =
  `<script>(function(){function c(e){document.querySelectorAll("details.wnav-group[open]").forEach(function(d){` +
  `if(e.type==="keydown"?e.key==="Escape":!d.contains(e.target))d.open=false})}` +
  `document.addEventListener("click",c);document.addEventListener("keydown",c)})()</script>`;
function waterwayNav(): Plugin {
  const table = sections as unknown as Record<string, (NavPage | NavGroup)[]>;
  const isGroup = (e: NavPage | NavGroup): e is NavGroup => Array.isArray(e[2]);
  const link = ([id, label, path, title]: NavPage, here: string) =>
    `<a class="wnav-link" href="${path}" title="${title}"${id === here ? ' aria-current="page"' : ""}>${label}</a>`;
  return {
    name: "waterway-nav",
    transformIndexHtml(html) {
      let grouped = false;
      const out = html.replace(/<!--wnav:([a-z0-9-]+):([a-z0-9-]+)-->/g, (_, w: string, here: string) => {
        const list = table[w];
        const pages = (list ?? []).flatMap((e) => (isGroup(e) ? e[2] : [e]));
        if (!pages.some(([id]) => id === here)) throw new Error(`waterway nav: no section ${w}:${here}`);
        return list
          .map((e) => {
            if (!isGroup(e)) return link(e, here);
            grouped = true;
            const [, label, members] = e;
            const holds = members.some(([id]) => id === here);
            return (
              `<details class="wnav-group${holds ? " wnav-here" : ""}"><summary class="wnav-link">${label}</summary>` +
              `<span class="wnav-menu">${members.map((m) => link(m, here)).join("")}</span></details>`
            );
          })
          .join("\n        ");
      });
      return grouped ? out.replace("</body>", `${NAV_CLOSE}\n  </body>`) : out;
    },
  };
}

// In development, serve /data/v1/* from the jobs' local output (`lhzn-blue-jobs ... --out out`).
// In production the Worker proxies /data/v1/* from the public data bucket.
function localData(stationPages: string[]): Plugin {
  return {
    name: "local-data",
    configureServer(server) {
      // A waterway's station pages (<base><station>/) and their plot pages (<base><station>/wind/) are its own
      // page, as the Worker serves them; a path with a page of its own (the Sound's forecast, tides and models) stays
      // that page. A page's address without its trailing slash is redirected to it, as in production.
      const hasPage = (path: string) => existsSync(resolve(import.meta.dirname, `.${path}`, "index.html"));
      const station = new RegExp(`^(?:meters/[a-z0-9-]{2,24}/|[a-z0-9-]{2,20}/(?:(?:${Object.keys(plotPages).join("|")})/)?|at/-?[0-9.]+,-?[0-9.]+/(?:wind/|next-48h/)?)$`);
      const stationBase = (path: string) => !hasPage(path) && stationPages.find((b) => path.startsWith(b) && station.test(path.slice(b.length)));
      server.middlewares.use((req, res, next) => {
        const [path, query] = (req.url ?? "").split("?");
        if (!path.endsWith("/") && (hasPage(`${path}/`) || stationBase(`${path}/`))) {
          res.writeHead(301, { location: `${path}/${query ? `?${query}` : ""}` });
          res.end();
          return;
        }
        const base = stationBase(path);
        if (base) req.url = base + (query ? `?${query}` : "");
        next();
      });
      // The tile store's local copy (`lhzn-blue-jobs shelf --out out` writes out/tiles/), with byte ranges, as R2 serves it.
      server.middlewares.use("/tiles/", async (req, res, next) => {
        try {
          const path = (req.url ?? "").replace(/^\/+/, "").split("?")[0];
          const body = await readFile(resolve(REPO, "out/tiles", path));
          res.setHeader("content-type", path.endsWith(".json") ? "application/json" : "application/octet-stream");
          const range = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ""));
          if (range) {
            const [a, b] = [Number(range[1]), Math.min(Number(range[2]), body.length - 1)];
            res.statusCode = 206;
            res.setHeader("content-range", `bytes ${a}-${b}/${body.length}`);
            res.end(body.subarray(a, b + 1));
          } else res.end(body);
        } catch {
          // With LHZN_DEV_TILES=remote, a file missing from the local copy comes from the live tile store.
          if (process.env.LHZN_DEV_TILES !== "remote") return next();
          try {
            const path = (req.url ?? "").replace(/^\/+/, "");
            const r = await fetch(`https://tiles.lhzn.blue/${path}`, { headers: req.headers.range ? { range: String(req.headers.range) } : {} });
            if (!r.ok) return next();
            res.statusCode = r.status;
            for (const h of ["content-type", "content-range"]) if (r.headers.get(h)) res.setHeader(h, r.headers.get(h)!);
            res.end(Buffer.from(await r.arrayBuffer()));
          } catch {
            next();
          }
        }
      });
      server.middlewares.use("/data/", async (req, res, next) => {
        try {
          const body = await readFile(resolve(REPO, "out", (req.url ?? "").replace(/^\/+/, "").split("?")[0]));
          res.setHeader("content-type", "application/json");
          res.end(body);
        } catch {
          next();
        }
      });
    },
  };
}

// In development, a page's stylesheets linked in its <head>, as the build links them: the dev server otherwise adds them
// from JavaScript once every module has loaded, and a page (slowest on a phone over the LAN) first paints unstyled.
// The stylesheets are the ones the page's script imports, followed through its local imports. The modules' own
// imports still add the same rules after, which changes nothing. The build is untouched.
function devStyles(): Plugin {
  const SRC = resolve(import.meta.dirname, "src");
  const cssOf = async (file: string, seen: Set<string>, out: Set<string>): Promise<void> => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = await readFile(file, "utf8").catch(() => "");
    for (const [, spec] of text.matchAll(/^\s*import\s+(?:[^"';]*?\s+from\s+)?["'](\.{1,2}\/[^"']+)["']/gm)) {
      const path = resolve(file, "..", spec);
      if (path.endsWith(".css")) out.add(path);
      else if (spec.endsWith(".ts") || !/\.\w+$/.test(spec)) await cssOf(path.endsWith(".ts") ? path : `${path}.ts`, seen, out);
    }
  };
  return {
    name: "dev-styles",
    apply: "serve",
    async transformIndexHtml(html, ctx) {
      // The page's script, written from the site's root ("/src/lis.ts") or from the page's own folder ("../../src/...").
      const src = html.match(/<script type="module" src="([^"]+\.ts)"/)?.[1];
      if (!src) return html;
      const entry = src.startsWith("/") ? resolve(import.meta.dirname, `.${src}`) : resolve(ctx.filename, "..", src);
      const css = new Set<string>();
      await cssOf(entry, new Set(), css);
      // "?direct": the stylesheet itself, whatever the request accepts (a bare /src/x.css can be served as a module).
      const links = [...css].map((p) => `<link rel="stylesheet" href="/src/${p.slice(SRC.length + 1).replace(/\\/g, "/")}?direct" />`).join("\n    ");
      return html.replace("</head>", `    ${links}\n  </head>`);
    },
  };
}

// Pages: the landing page, one page per waterway, the about page, the terms and the references. Station pages are served
// under /long-island-sound/ and /piscataqua-region/; more bases for local work come from LHZN_STATION_PAGES
// (comma-separated) in a git-ignored .env.local.
export default defineConfig(({ mode }) => ({
  base: "/",
  plugins: [devStyles(), waterwayNav(), localData(["/long-island-sound/", "/piscataqua-region/", "/northeast-shelf/observations/", ...(loadEnv(mode, import.meta.dirname, "").LHZN_STATION_PAGES ?? "").split(",").map((s) => s.trim()).filter(Boolean)])],
  server: { fs: { allow: [REPO] } },
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 1100, // the MapLibre chunk, loaded on demand by the locator map only
    rollupOptions: {
      input: {
        index: resolve(import.meta.dirname, "index.html"),
        lis: resolve(import.meta.dirname, "long-island-sound/index.html"),
        terms: resolve(import.meta.dirname, "terms/index.html"),
        about: resolve(import.meta.dirname, "about/index.html"),
        "northeast-shelf": resolve(import.meta.dirname, "northeast-shelf/index.html"),
        "northeast-shelf/ocean-models": resolve(import.meta.dirname, "northeast-shelf/ocean-models/index.html"),
        "northeast-shelf/wind-models": resolve(import.meta.dirname, "northeast-shelf/wind-models/index.html"),
        "northeast-shelf/ocean-models/3d": resolve(import.meta.dirname, "northeast-shelf/ocean-models/3d/index.html"), // unlisted: noindex, no link yet
        "forecasts/scores": resolve(import.meta.dirname, "long-island-sound/forecasts/scores/index.html"),
        forecasts: resolve(import.meta.dirname, "long-island-sound/forecasts/index.html"),
        tides: resolve(import.meta.dirname, "long-island-sound/tides/index.html"),
        models: resolve(import.meta.dirname, "long-island-sound/models/index.html"),
        "currents-3d": resolve(import.meta.dirname, "long-island-sound/currents-3d/index.html"),
        "piscataqua-region": resolve(import.meta.dirname, "piscataqua-region/index.html"), // unlisted: noindex, kept out of the sitemap and the nav
        "northeast-shelf/observations": resolve(import.meta.dirname, "northeast-shelf/observations/index.html"), // unlisted: noindex, kept out of the sitemap and the nav
      },
    },
  },
}));
