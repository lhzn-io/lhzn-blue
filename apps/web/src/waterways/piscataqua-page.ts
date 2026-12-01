/** The Piscataqua Region's own parts of its page: each station's About and each river gauge's (from the registry's
 * words), and the Method list and credits under the stations. The engine (waterway/page.ts) includes them. */
import { escHtml, fmtDate, sqmi } from "../waterway/format";
import type { StationData } from "../waterway/station-data";
import { lastSeen } from "../adapters/piscataqua";
import { PISCATAQUA_REGION as WORDS } from "./piscataqua-region";

const row = (label: string, html: string) => `<dt>${label}</dt><dd>${html}</dd>`;
const PROVISIONAL = "Values are provisional until the operator reviews them.";
const FOOT = `<p class="about-foot">Times are stored in UTC and labelled in New York time. All data are provisional and may be revised.</p>`;

/** A buoy, shore station, gauge, meter, prediction point or airport's About: what it is, its record and its note. */
export function stationAboutHtml(d: StationData, page: { recordLine(d: StationData, perDepth: string): string; isQuiet(d: StationData): boolean }): string {
  const st = d.meta;
  const kind = { buoy: "Buoy", meter: "Current meter", prediction: "Prediction point", airport: "Weather station" }[d.kind as string] ?? "Station";
  let rows = row(kind, `${escHtml(st.name)} (${st.id}), ${escHtml(st.operator)}; ${st.lat.toFixed(2)}&deg;N ${Math.abs(st.lon).toFixed(2)}&deg;W${st.info_url ? ` (<a href="${st.info_url}">${d.kind === "buoy" ? "about this buoy" : "station page"}</a>)` : ""}.`);
  const start = st.series[0]?.record_start?.slice(0, 4);
  const record = page.recordLine(d, start ? `from ${start}` : "");
  rows += row("Record", `${record.replace(/^(.)/, (c) => c.toUpperCase())}.`);
  const note = WORDS.text[st.id] ?? (d.kind === "meter" ? WORDS.text.meter : d.kind === "airport" ? WORDS.text.airport : d.kind === "buoy" ? WORDS.text.buoys : "") ?? "";
  if (note) rows += row("Notes", note);
  if (d.kind === "shore" && d.datum && d.datum !== "MLLW") rows += row("Datum", `Levels are feet above ${escHtml(d.datum)}, as the gauge publishes them: compare their swings, not their levels, with gauges on MLLW.`);
  if (page.isQuiet(d)) rows += row("Status", `No reading since ${fmtDate.format(new Date(lastSeen(d) * 1000))}.`);
  return `<dl class="about-list">${rows}</dl>${FOOT}`;
}

/** A river section's About: the gauge (or, for All rivers, every gauge), as labelled rows. */
export function gaugeAboutHtml(d: StationData): string {
  const gauges = d.river?.gauges ?? [];
  let rows: string;
  if (d.kind === "rivers") {
    const area = gauges.reduce((a, g) => a + g.drainage_sqmi, 0);
    rows =
      row("Gauges", `${gauges.length} USGS stream gauges, largest basin first:<ul class="about-sensors">${gauges
        .map((g) => `<li><a href="#${g.id}">${escHtml(g.river)}</a>: ${sqmi(g.drainage_sqmi)}</li>`).join("")}</ul>`) +
      row("Drains", `${sqmi(Math.round(area))} in all, above each gauge.`) +
      row("Caveats", PROVISIONAL);
  } else {
    const g = d.gauge!;
    rows =
      row("Gauge", `${escHtml(g.name)}, USGS ${g.usgs_id}; ${g.lat.toFixed(2)}&deg;N ${Math.abs(g.lon).toFixed(2)}&deg;W.`) +
      row("Drains", `${sqmi(g.drainage_sqmi)} above the gauge; the river reaches ${escHtml(g.mouth)}.`) +
      (g.record_start ? row("Record", `Daily flow from ${g.record_start.slice(0, 4)}; recent flow hourly.`) : "") +
      row("Caveats", PROVISIONAL);
  }
  return `<dl class="about-list">${rows}</dl>${FOOT}`;
}

/** The Method list and the credits, under the stations. */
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
