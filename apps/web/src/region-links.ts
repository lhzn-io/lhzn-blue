/** The Piscataqua Region's earlier links, rewritten before the engine reads the address: its theme names
 * (?view=water|weather, and Water's ?var=salinity) to the engine's views, hours from now (?h=-6) to the engine's time
 * (?t=-6h), and a river gauge's page (/piscataqua-region/exet/) to its section in the Rivers view. Imported ahead of
 * the engine, which reads the address as it loads. */
import registry from "../../../stations/piscataqua-region.json";

const BASE = "/piscataqua-region/";
const VIEWS: Record<string, string> = { water: "temp", weather: "wind" };
const q = new URLSearchParams(location.search);
let path = location.pathname;
let hash = location.hash;
let changed = false;
const v = q.get("view");
if (v && VIEWS[v]) {
  q.set("view", VIEWS[v]);
  changed = true;
}
if (q.has("var")) {
  if (q.get("view") === "temp" && q.get("var") === "salinity") q.set("view", "salinity");
  q.delete("var");
  changed = true;
}
const h = q.get("h");
if (h != null) {
  const n = Math.round(Number(h));
  if (!q.has("t") && Number.isFinite(n) && n !== 0) q.set("t", `${n > 0 ? "+" : ""}${n}h`);
  q.delete("h");
  changed = true;
}
// A gauge's page: the engine has a gauge's plot pages (<gauge>/flow/) but not a page of its own.
const seg = path.startsWith(BASE) ? path.slice(BASE.length).split("/") : [];
const gauge = registry.rivers.gauges.find((g) => g.id.toLowerCase() === seg[0]?.toLowerCase());
if (gauge && !seg[1]) {
  path = BASE;
  q.set("view", "rivers");
  hash = `#${gauge.id}`;
  changed = true;
}
if (changed) history.replaceState(history.state, "", `${path}${q.toString() ? `?${q}` : ""}${hash}`);
