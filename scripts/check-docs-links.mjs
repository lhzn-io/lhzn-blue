#!/usr/bin/env node
/**
 * Check that every link from the site into the docs lands: each /docs/<page>/#<anchor> written in the web app's pages,
 * sources and public files must name a built docs page (docs/_build/html/<page>/index.html) holding that id.
 * scripts/build-docs.sh runs it after the Sphinx build; it exits 1 and lists the misses.
 *
 *     node scripts/check-docs-links.mjs
 *
 * Addresses built at run time (docsHref's `#method-${k}`) are checked by build-docs-methods.mjs instead; a link whose
 * path or anchor holds a template expression is skipped here.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HTML = join(REPO, "docs/_build/html");
const ROOTS = ["apps/web"];
const SKIP_DIRS = new Set(["node_modules", "dist", "e2e"]);
const EXT = /\.(html|ts|js|mjs)$/;

function* files(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (!SKIP_DIRS.has(name)) yield* files(p);
    } else if (EXT.test(name)) yield p;
  }
}

if (!existsSync(HTML)) {
  console.error("check-docs-links: no docs build at docs/_build/html; run scripts/build-docs.sh first.");
  process.exit(1);
}

const LINK = /\/docs\/([a-z0-9/_-]*)(#[A-Za-z0-9_-]+)?/g;
const ids = new Map(); // page -> its ids
const misses = [];
let count = 0;
for (const root of ROOTS) {
  for (const f of files(join(REPO, root))) {
    const text = readFileSync(f, "utf8");
    for (const m of text.matchAll(LINK)) {
      const after = text[m.index + m[0].length];
      if (after === "$" || (after === "{" && text[m.index + m[0].length - 1] === "$")) continue; // a template
      const page = m[1].replace(/\/?$/, "/");
      const index = join(HTML, page, "index.html");
      count++;
      if (!existsSync(index)) {
        misses.push(`${relative(REPO, f)}: /docs/${page} has no page`);
        continue;
      }
      if (!m[2]) continue;
      if (!ids.has(page)) ids.set(page, new Set([...readFileSync(index, "utf8").matchAll(/\sid="([^"]+)"/g)].map((x) => x[1])));
      if (!ids.get(page).has(m[2].slice(1))) misses.push(`${relative(REPO, f)}: /docs/${page}${m[2]} has no such anchor`);
    }
  }
}
if (misses.length) {
  console.error(`check-docs-links: ${misses.length} of ${count} links into the docs miss:\n  ${misses.join("\n  ")}`);
  process.exit(1);
}
console.log(`check-docs-links: ${count} links into the docs land`);
