/** The NWS marine warnings and advisories in force on a waterway, in its pages' masthead: the advisory in capitals
 * in brick red, the zones it covers, and when it ends. A link, not an alarm of our own: on the Sound it switches to
 * the Wind view (without scrolling), where the advisories run along "Wind across the Sound"; on the Piscataqua page
 * to its Weather view. Shown only while one is in force; the alerts are refreshed hourly from api.weather.gov (the
 * Sound's in their own file, the Piscataqua Region's in its live.json). */

import { getJson } from "@lhzn-io/timecharts/series";

interface ZoneSpan { issued: string | null; from: string | null; until: string | null }
export interface Alert {
  event: string; kind: string; zones: string[]; ends: string | null;
  updated?: string | null; // NWS's latest message for it
  issued?: string; // first issued for these zones (IEM's record of the event)
  by_zone?: Record<string, ZoneSpan>;
}
export interface AlertsNow { generated_at: string; source?: string; zones: Record<string, string>; alerts: Alert[] }
/** Where the banner leads (`onOpen` handles the click on the page itself), and the NWS office named in its hint. */
export interface BannerOptions { href: string; office: string; onOpen?: () => void }
let latest: AlertsNow | null = null;
/** The alerts file as last fetched (null before the first fetch, or when it failed). */
export const alertsNow = (): AlertsNow | null => latest;

const fmtEnd = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", minute: "2-digit" });
// Most severe first, so a gale warning leads a small craft advisory.
const RANK = ["HF.W", "HU.W", "TR.W", "SR.W", "GL.W", "SE.W", "SC.Y", "MA.W", "MF.Y", "UP.Y", "LO.Y"];
export const WIND_STRIP_HASH = "#wind-strip";
export const WIND_VIEW_URL = "/long-island-sound/?view=wind";

/** NWS's marine forecast page for a zone (ANZ335 -> forecast.weather.gov/shmrn.php?mz=anz335). */
export const zoneForecastUrl = (zone: string) => `https://forecast.weather.gov/shmrn.php?mz=${zone.toLowerCase()}`;

/** Fetch the alerts in force and show them in the masthead; `onOpen` handles the click on a waterway page itself
 * (switch to the Wind view), elsewhere the link navigates. A waterway page passes where its alerts come from, its Wind
 * view and its NWS office; the defaults are the Sound's. */
export async function mountAdvisories(
  mast: Element,
  onOpen?: () => void,
  o: { load?: () => Promise<AlertsNow>; href?: string; office?: string } = {},
): Promise<void> {
  let now: AlertsNow;
  try {
    now = await (o.load ? o.load() : getJson<AlertsNow>("/data/v1/advisories-now.json"));
    latest = now;
  } catch {
    return; // no file (or no network): no banner, never a guess
  }
  showAdvisories(mast, now, { href: o.href ?? WIND_VIEW_URL, office: o.office ?? "New York", onOpen });
}

/** Show the alerts in force in the masthead (or remove the banner when none is). */
export function showAdvisories(mast: Element, now: AlertsNow, o: BannerOptions): void {
  const t = Date.now();
  const live = now.alerts.filter((a) => !a.ends || Date.parse(a.ends) > t);
  mast.querySelector(".mast-advisory")?.remove();
  if (!live.length) return;
  // One line per event and end time; the zones it covers named west to east.
  const order = Object.keys(now.zones);
  const lines = new Map<string, { a: Alert; zones: Set<string>; issued: string[]; updated: string[]; spans: [string, ZoneSpan][] }>();
  for (const a of live) {
    const key = `${a.event}|${a.ends}`;
    if (!lines.has(key)) lines.set(key, { a, zones: new Set(), issued: [], updated: [], spans: [] });
    const l = lines.get(key)!;
    a.zones.forEach((z) => l.zones.add(z));
    if (a.issued) l.issued.push(a.issued);
    if (a.updated) l.updated.push(a.updated);
    for (const [z, sp] of Object.entries(a.by_zone ?? {})) l.spans.push([z, sp]);
  }
  const first = (ts: string[]) => ts.reduce((m, t) => (Date.parse(t) < Date.parse(m) ? t : m));
  const last = (ts: string[]) => ts.reduce((m, t) => (Date.parse(t) > Date.parse(m) ? t : m));
  const rows = [...lines.values()].sort((x, y) => RANK.indexOf(x.a.kind) - RANK.indexOf(y.a.kind));
  // A box, not a link, so it can hold the NWS forecast links; it still opens the Wind view (click or Enter).
  const link = document.createElement("div");
  link.className = "mast-advisory";
  link.tabIndex = 0;
  link.setAttribute("role", "link");
  link.dataset.href = o.href;
  link.innerHTML = rows
    .map(({ a, zones, issued, updated }) => {
      const parts = order.filter((z) => zones.has(z));
      const until = a.ends ? `until ${fmtEnd.format(new Date(a.ends))}` : "";
      const when = [
        issued.length ? `issued ${fmtEnd.format(new Date(first(issued)))}` : "",
        updated.length ? `updated ${fmtEnd.format(new Date(last(updated)))}` : "",
      ].filter(Boolean).join(" &middot; ");
      const nws = parts.map((z) => `<a href="${zoneForecastUrl(z)}" target="_blank" rel="noopener" title="NWS marine forecast, ${now.zones[z]} (${z})">${now.zones[z].replace(/ Sound$/, "")}</a>`).join(" &middot; ");
      // The zones in force, each a link to its NWS marine forecast, in place of a "where" phrase.
      return `<span class="ma-row"><b>${a.event}</b><span class="ma-sub">${nws}${until ? ` &middot; ${until}` : ""}</span>` +
        `<span class="ma-when">${when}</span></span>`;
    })
    .join("");
  // The tooltip: each zone's own span (an advisory can start at different times along the Sound).
  const detail = [...lines.values()].flatMap(({ a, spans }) =>
    order.flatMap((z) => spans.filter(([zz]) => zz === z).map(([, sp]) =>
      `${a.event}, ${now.zones[z]} (${z}): issued ${sp.issued ? fmtEnd.format(new Date(sp.issued)) : "?"}, in force ${sp.from ? fmtEnd.format(new Date(sp.from)) : "?"} to ${sp.until ? fmtEnd.format(new Date(sp.until)) : "?"}`)));
  link.title = [`Issued by the National Weather Service (${o.office}).`, ...detail].join("\n");
  const open = () => (o.onOpen ? o.onOpen() : location.assign(o.href));
  link.addEventListener("click", (e) => {
    if ((e.target as Element).closest("a")) return; // an NWS forecast link: let it open
    if (e.metaKey || e.ctrlKey) return void window.open(o.href, "_blank");
    open();
  });
  link.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !(e.target as Element).closest("a")) open();
  });
  mast.append(link);
}
