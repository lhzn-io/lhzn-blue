/** The Northeast Shelf observations page's own parts: each buoy's About, and the Method list and credits under the
 * stations. The engine (waterway/page.ts) includes them. */
import { escHtml, fmtDate } from "../waterway/format";
import type { StationData } from "../waterway/station-data";
import { lastSeen } from "../adapters/northeast-shelf";
import { SHELF_WORDS as WORDS } from "./northeast-shelf";

const row = (label: string, html: string) => `<dt>${label}</dt><dd>${html}</dd>`;
const FOOT = `<p class="about-foot">Times are stored in UTC and labeled in New York time. All data are provisional and may be revised.</p>`;

export function stationAboutHtml(d: StationData, page: { recordLine(d: StationData, perDepth: string): string; isQuiet(d: StationData): boolean }): string {
  const st = d.meta;
  let rows = row("Buoy", `${escHtml(st.name)} (${st.id}), ${escHtml(st.operator)}; ${escHtml(st.note ?? "")}; ${st.lat.toFixed(2)}&deg;N ${Math.abs(st.lon).toFixed(2)}&deg;W${st.info_url ? ` (<a href="${st.info_url}">station page</a>)` : ""}.`);
  const start = st.series[0]?.record_start;
  const water = start ? `water temperature hourly from ${fmtDate.format(new Date(start))}; weather and waves the last 30 days` : "the last 30 days";
  rows += row("Record", `${page.recordLine(d, water).replace(/^(.)/, (c) => c.toUpperCase())}.`);
  rows += row("Notes", WORDS.text.buoy);
  if (page.isQuiet(d)) rows += row("Status", `No reading since ${fmtDate.format(new Date(lastSeen(d) * 1000))}.`);
  return `<dl class="about-list">${rows}</dl>${FOOT}`;
}

export function mountMethod(): void {
  const dl = document.getElementById("method");
  if (dl) dl.innerHTML = WORDS.method.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("");
  const credits = document.getElementById("credits");
  if (credits)
    credits.innerHTML =
      `<p><b>Data:</b> ${WORDS.credits.map(escHtml).join("; ")}. Thank you to all of them.</p>` +
      `<p><b>Provisional data, not for navigation.</b> Use of this site is subject to the <a href="/terms/">Terms</a>.</p>` +
      `<p>A <a href="/">longhorizon.blue</a> page by <a href="https://longhorizon.eco/observatory">Long Horizon Observatory</a>. Open source under the MIT license: <a href="https://github.com/lhzn-io/lhzn-blue">code</a>.</p>`;
}
