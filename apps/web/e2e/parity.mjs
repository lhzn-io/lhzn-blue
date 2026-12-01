// Feature parity across the waterway pages: the same checks on every waterway, so a feature added to one page and not
// the others shows as a failed row. A guard for moving the Piscataqua Region onto the waterway engine
// (waterway/page.ts); run it before and after each stage and before shipping a change to either page.
//
//   PLAYWRIGHT=/path/to/playwright/index.mjs node e2e/parity.mjs           # a dev server here, data from production
//   PLAYWRIGHT=... node e2e/parity.mjs --base https://longhorizon.blue     # production as it stands
//
// Headless Chromium with software GL (SwiftShader), so it runs without a GPU. A test advisory is injected into each
// waterway's alerts, so the banner is checked whatever the weather. Exit code 1 when any check fails.
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const WEB = resolve(import.meta.dirname, "..");
const arg = (k) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const pw = process.env.PLAYWRIGHT ? pathToFileURL(process.env.PLAYWRIGHT).href : "playwright";
const { chromium } = await import(pw);

/** Each waterway: its page, a buoy's station page (where both pages put a station's plots; the Sound's overview has
 * none, the region's has a card per station), the view in which a map click reads every model, and where its alerts
 * come from. */
const WATERWAYS = [
  {
    id: "long-island-sound", name: "Long Island Sound", station: "exrx", readoutView: "?view=wind", zone: ["ANZ335", "western Sound"],
    alerts: { url: "**/data/v1/advisories-now.json", wrap: (adv) => adv },
  },
  {
    id: "piscataqua-region", name: "Piscataqua Region", station: "gbb", readoutView: "", zone: ["ANZ154", "Cape Elizabeth to the Merrimack"],
    alerts: { url: "**/data/v1/piscataqua-region/live.json", wrap: (adv, live) => ({ ...live, advisories: adv }) },
  },
];
const CHIPS = ["Docs", "Forecasts", "Collect"];

/** Gaps known on main, by waterway and check: reported as "gap", not failures, until the page catches up. A known gap
 * that passes is reported too, so it can come off this list. */
const KNOWN_GAPS = {
  "piscataqua-region": {
    // The region's station page has one "+" per card (region.ts card()); the engine's has one per plot.
    "station page: + on plots": "a + per card, not per plot (closes when the region moves onto the engine)",
  },
};

// ---------- The server: a dev server on this checkout with /data and /tiles from production, unless --base ----------

let base = arg("--base");
let server = null;
if (!base) {
  const { createServer } = await import(pathToFileURL(resolve(WEB, "node_modules/vite/dist/node/index.js")).href);
  const headers = { "user-agent": "lhzn-parity/0.1" };
  server = await createServer({
    root: WEB,
    configFile: resolve(WEB, "vite.config.ts"),
    logLevel: "error",
    server: {
      host: "127.0.0.1",
      port: 0,
      proxy: {
        "/data/": { target: "https://longhorizon.blue", changeOrigin: true, secure: true, headers },
        "/tiles/": { target: "https://tiles.lhzn.blue", changeOrigin: true, secure: true, headers, rewrite: (p) => p.replace(/^\/tiles/, "") },
      },
    },
  });
  await server.listen();
  base = `http://127.0.0.1:${server.httpServer.address().port}`;
}

// ---------- The checks ----------

const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
const results = []; // { check, waterway, ok, note }
const record = (check, w, ok, note = "") => results.push({ check, waterway: w.id, ok: !!ok, note: String(note ?? "").slice(0, 90) });

function testAdvisory(w) {
  const t = (h) => new Date(Date.now() + h * 3600e3).toISOString();
  const [zone, label] = w.zone;
  return {
    generated_at: t(0),
    source: "Parity test, active alerts from api.weather.gov",
    zones: { [zone]: label },
    alerts: [{
      event: "Small Craft Advisory", kind: "SC.Y", zones: [zone], ends: t(9), updated: t(-2), issued: t(-5),
      by_zone: { [zone]: { issued: t(-5), from: t(-1), until: t(9) } },
    }],
  };
}

async function open(w, { width, height, theme = "light", query = "", path = "" }) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: width < 500 ? 2 : 1 });
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
  await ctx.addInitScript((th) => {
    try {
      localStorage.setItem("lhzn-blue-theme", th);
    } catch {
      /* private mode */
    }
  }, theme);
  await ctx.route(w.alerts.url, async (route) => {
    const r = await route.fetch();
    const live = r.ok() ? await r.json() : {};
    await route.fulfill({ response: r, json: w.alerts.wrap(testAdvisory(w), live) });
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text());
  });
  await page.goto(`${base}/${w.id}/${path}${query}`, { waitUntil: "domcontentloaded" });
  await page.locator("#places a, #places button").first().waitFor({ timeout: 90000, state: "attached" });
  await page.locator(".timeline").first().waitFor({ timeout: 90000, state: "attached" });
  await page.waitForTimeout(5000);
  return { ctx, page, errors };
}

/** A click on open water in the map's east half (both maps open with sea there), and the popup's text. */
async function readout(page) {
  const box = await page.locator("#map").boundingBox();
  for (const [fx, fy] of [[0.82, 0.62], [0.7, 0.75], [0.6, 0.5]]) {
    await page.mouse.click(box.x + box.width * fx, box.y + box.height * fy);
    await page.waitForTimeout(3000);
    const text = await page.evaluate(() => document.querySelector(".maplibregl-popup-content")?.innerText ?? "");
    if (/Wind/.test(text)) return text;
  }
  return "";
}

for (const w of WATERWAYS) {
  // Desktop, light: the top bar, the banner, the time bar, Collect.
  let { ctx, page, errors } = await open(w, { width: 1280, height: 900 });
  const chips = await page.evaluate(() => [...document.querySelectorAll(".topbar .ver-link, .topbar .collect-open")].map((a) => a.firstChild?.textContent?.trim()));
  record("top bar chips: Docs, Forecasts, Collect", w, CHIPS.every((c) => chips.includes(c)), chips.join(", "));
  const banner = await page.evaluate(() => document.querySelector(".mast-advisory")?.innerText.replace(/\s+/g, " ") ?? "");
  record("advisory banner", w, /SMALL CRAFT ADVISORY/i.test(banner), banner);
  record("places row", w, (await page.locator("#places a, #places button").count()) > 1);
  const geo = await page.evaluate(() => ({ timeline: document.querySelector(".timeline")?.getBoundingClientRect().bottom, map: document.querySelector("#map")?.getBoundingClientRect().top }));
  record("time bar above the map", w, geo.timeline != null && geo.map != null && geo.timeline <= geo.map, JSON.stringify(geo));
  await page.mouse.wheel(0, 2500);
  await page.waitForTimeout(1200);
  record("time bar pinned on scroll", w, await page.evaluate(() => !!document.querySelector(".tl-pin:not([hidden]) .timeline")));
  await page.evaluate(() => scrollTo(0, 0));
  await page.waitForTimeout(800);
  record("collect: map +", w, (await page.locator('.collect-btn[data-collect="map"]').count()) === 1);
  await page.locator("#collect-open").click();
  await page.waitForTimeout(500);
  await page.locator('.collect-btn[data-collect="map"]').click();
  await page.waitForTimeout(800);
  record("collect: count", w, (await page.locator("#collect-count").textContent())?.includes("1"));
  const ask = page.getByRole("button", { name: /Ask your AI/ });
  if (await ask.count()) {
    await ask.first().click();
    await page.waitForTimeout(500);
  }
  const copy = page.getByRole("button", { name: /Copy prompt/ });
  let prompt = "";
  if (await copy.count()) {
    await copy.first().click();
    await page.waitForTimeout(800);
    prompt = await page.evaluate(() => navigator.clipboard.readText()).catch(() => "");
  }
  record("collect: prompt names the waterway", w, prompt.includes(w.name) || prompt.includes(w.id), prompt.split("\n")[0]);
  record("no console errors (desktop)", w, !errors.length, errors[0]);
  await ctx.close();

  // A buoy's station page: its plots, each with a "+".
  ({ ctx, page, errors } = await open(w, { width: 1280, height: 900, path: `${w.station}/` }));
  const plus = await page.locator(".collect-btn[data-collect]:not([data-collect='map'])").count();
  record("station page: + on plots", w, plus >= 2, `${plus} buttons`);
  record("station page: time bar above the map", w, await page.evaluate(() => (document.querySelector(".timeline")?.getBoundingClientRect().bottom ?? 1e9) <= (document.querySelector("#map")?.getBoundingClientRect().top ?? 0)));
  record("no console errors (station page)", w, !errors.length, errors[0]);
  await ctx.close();

  // Desktop, the view in which a click reads every model.
  ({ ctx, page, errors } = await open(w, { width: 1280, height: 900, query: w.readoutView }));
  const text = await readout(page);
  record("map click readout", w, /Wind/.test(text) && /Cell detail/.test(text), text.split("\n")[0]);
  if (text) {
    await page.locator(".pop-detail").first().click().catch(() => undefined);
    await page.waitForTimeout(1200);
    record("readout: cell detail", w, await page.evaluate(() => !!document.querySelector("dialog.cell-dialog[open] .cell-row")));
  } else record("readout: cell detail", w, false, "no readout");
  record("no console errors (readout)", w, !errors.length, errors[0]);
  await ctx.close();

  // Phone, dark.
  ({ ctx, page, errors } = await open(w, { width: 390, height: 844, theme: "dark" }));
  const sw = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
  record("phone: no horizontal scroll", w, sw[0] <= sw[1], sw.join(" / "));
  record("phone: Collect chip shown", w, await page.locator("#collect-open").isVisible());
  record("phone: banner", w, (await page.locator(".mast-advisory").count()) === 1);
  await page.locator("#more-menu").click();
  await page.waitForTimeout(500);
  await page.locator('#more-pop [data-more="collect"]').click().catch(() => undefined);
  await page.waitForTimeout(800);
  record("phone: menu opens Collect", w, (await page.locator("#collect-open").getAttribute("aria-expanded")) === "true");
  record("dark theme applied", w, await page.evaluate(() => document.documentElement.dataset.theme !== "light"));
  record("no console errors (phone, dark)", w, !errors.length, errors[0]);
  await ctx.close();
}

await browser.close();
await server?.close();

// ---------- The table: one row per check, one column per waterway ----------

const known = (r) => KNOWN_GAPS[r.waterway]?.[r.check];
const checks = [...new Set(results.map((r) => r.check))];
const col = 20;
console.log(`parity at ${base}\n`);
console.log("check".padEnd(44) + WATERWAYS.map((w) => w.id.padEnd(col)).join(""));
for (const c of checks) {
  const cells = WATERWAYS.map((w) => {
    const r = results.find((x) => x.check === c && x.waterway === w.id);
    return (r ? (r.ok ? (known(r) ? "ok (was a gap)" : "ok") : known(r) ? "gap" : "FAIL") : "-").padEnd(col);
  });
  console.log(c.padEnd(44) + cells.join(""));
}
const failed = results.filter((r) => !r.ok && !known(r));
const gaps = results.filter((r) => !r.ok && known(r));
const closed = results.filter((r) => r.ok && known(r));
for (const f of failed) console.log(`\nFAIL ${f.waterway}: ${f.check}${f.note ? `\n  ${f.note}` : ""}`);
for (const g of gaps) console.log(`\ngap ${g.waterway}: ${g.check}: ${known(g)}${g.note ? ` (${g.note})` : ""}`);
for (const k of closed) console.log(`\nclosed ${k.waterway}: ${k.check} now passes; take it off KNOWN_GAPS`);
console.log(`\n${results.filter((r) => r.ok).length} of ${results.length} passed, ${gaps.length} known gap(s), ${failed.length} failure(s)`);
process.exit(failed.length ? 1 : 0);
