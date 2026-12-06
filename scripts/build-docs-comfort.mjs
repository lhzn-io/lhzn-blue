#!/usr/bin/env node
/**
 * Write the docs site's comfort index page (docs/src/layers/comfort-index.md) from the index's own constants and
 * rules in apps/web/src/comfort-thresholds.ts: the formula for each boat, and one hour at WLIS worked through it. The
 * example's result lines are comfortLevel's own, so the page and the map cannot disagree. Run after editing
 * comfort-thresholds.ts (Node 22.18 or later reads the .ts file directly):
 *
 *     node scripts/build-docs-comfort.mjs
 *
 * The page is committed, so the docs build needs no Node. /about/comfort-index/ redirects to it (worker/src/index.ts).
 */
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BOATS, BOAT_ORDER, COMFORT_WORDS, comfortLevel, stepLevel, stepScore } from "../apps/web/src/comfort-thresholds.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = "docs/src/layers/comfort-index.md";
const FT = 3.28084;
const r2 = (v) => (Math.round(v * 100) / 100).toFixed(2);

/** The formula for a boat: inputs, the step score, its factors with their steps, and how they combine. */
function formulaLines(boat) {
  const b = BOATS[boat];
  const kayak = boat === "kayak";
  const breakH = (0.3 * b.loa) / 1.8; // the Hs at which 1.8 Hs reaches 30% of the length
  return [
    `INPUTS, at a point and hour t`,
    `  W   HRRR sustained wind at 10 m, kt: the nearest 3 km cell, linear between hourly frames`,
    `  H   NWPS significant wave height, m: the nearest 1.8 km water cell within 2 km (none on shore cells)`,
    ...(b.current ? [`  C   NECOFS surface current speed, kt: the nearest element within 2 km, linear between 2-hourly steps`] : []),
    `  L   wind against tide, level 0 to 4, on the wave model's grid: the nearest 2-hourly frame within an hour`,
    `      (0 none, 1 steepening, 2 steep seas, 3 breaking seas, 4 waves blocked)`,
    `  A   NWS advisory for the point's zone at t: 0 none, 1 small craft, 2 gale or worse (a click's readout only)`,
    ...(kayak
      ? [`  Ta  HRRR air temperature at 2 m, F: the nearest forecast station`, `  Tw  MUR sea surface temperature, F: the point's 1 km pixel`]
      : []),
    ``,
    `STEP SCORE f(v), against steps s1 < s2 < s3`,
    `  v < s1        f = v / s1`,
    `  s1 <= v < s2  f = 1 + (v-s1)/(s2-s1)`,
    `  s2 <= v < s3  f = 2 + (v-s2)/(s3-s2)`,
    `  v >= s3       f = 3 + min(3.99, (v-s3)/(0.5 s3))`,
    `  level = floor(min(f, 3)): 0 Comfortable, 1 Moderate, 2 Uncomfortable, 3 Discomfort`,
    ``,
    `FACTORS for a ${b.name.toLowerCase()} (length ${b.loa} m, ${Math.round(b.loa * FT)} ft); a factor without data is left out`,
    `  wind      f(W), steps ${b.wind.join(", ")} kt`,
    `  waves     f(H), steps ${b.hs.join(", ")} m`,
    ...(b.current ? [`  current   f(C), steps ${b.current.join(", ")} kt`] : []),
    `  against   score = level = [${b.wat.join(", ")}][L]  (wind against tide)`,
    `  30% rule  3 when L >= 3 and 1.8 H >= 0.3 length (H >= ${r2(breakH)} m)`,
    ``,
    `COMBINE`,
    `  S = the largest factor score;  K = the largest factor level`,
    `  three or more factors at level 2 or more:  K = 3,  S = max(S, 3)`,
    `  advisory (readout only):  a = ${b.sca} for a small craft advisory, 3 for a gale or worse;  K = max(K, a),  S = max(S, a)`,
    ...(kayak
      ? [`  cold, the paddlers' 120 rule:  if Ta + Tw < 120 F (without Ta: Tw < 59 F; without Tw, no step) and K < 3:  K = K + 1,  S = S + 1`]
      : [`  water temperature is not an input for this boat (for a kayak, the paddlers' 120 rule adds a level)`]),
    `  index = min(S, 6.99),  read as [Comfortable, Moderate, Uncomfortable, Discomfort][K]`,
    `  the map shades S per wave cell, without the advisory; beyond HRRR's 48 hours, no index`,
  ];
}

/** The worked example's inputs: WLIS on 2026-11-14 at 4 PM EST (21:00 UTC), a marginally uncomfortable hour for a
 * center console. Model values as the index read them then (HRRR at the WLIS point; the map's cell may differ by a few
 * tenths). Wind against tide was 0 and no advisory was in force for the zone (ANZ335's last small craft advisory ended
 * 2026-11-13 at 23:00 UTC). The current and the water temperature are not needed: see the kayak's note. */
const EX = {
  where: "WLIS, the western Sound buoy (40.96 N, 73.58 W)",
  when: "Saturday, November 14, 2026, 4 PM EST (21:00 UTC)",
  W: 15.1, // kt, HRRR 20Z run, lead 1 h
  H: 0.35, // m, NWPS 12Z run, step 9 h (peak period 2.3 s)
  L: 0,
  A: 0,
  airF: 46.5, // F, HRRR 2 m
  sources: [
    ["W", "15.1 kt", "HRRR, the 20Z run at 1 hour (gusts 19.1 kt, which the index does not use)"],
    ["H", "0.35 m (1.1 ft)", "NWPS, the 12Z run at 9 hours; peak period 2.3 s"],
    ["L", "0", "the 21Z wind-against-tide frame: no wind against tide in the WLIS cell"],
    ["A", "0", "no advisory in force for zone ANZ335 (the last small craft advisory ended Nov 13, 23Z)"],
    ["Ta", "46.5 F", "HRRR air temperature at 2 m (a kayak's input only)"],
  ],
};

/** One factor's step score, with the branch it falls in and the arithmetic. */
function stepLine(label, sym, v, s, unit) {
  const f = stepScore(v, s);
  const lv = stepLevel(v, s);
  const fmt = (x) => `${+x.toFixed(2)}`;
  const arith =
    v < s[0] ? `${sym} < s1: f = ${fmt(v)} / ${fmt(s[0])}`
    : v < s[1] ? `s1 <= ${sym} < s2: f = 1 + (${fmt(v)} - ${fmt(s[0])}) / (${fmt(s[1])} - ${fmt(s[0])})`
    : v < s[2] ? `s2 <= ${sym} < s3: f = 2 + (${fmt(v)} - ${fmt(s[1])}) / (${fmt(s[2])} - ${fmt(s[1])})`
    : `${sym} >= s3: f = 3 + min(3.99, (${fmt(v)} - ${fmt(s[2])}) / (0.5 x ${fmt(s[2])}))`;
  return `  ${label.padEnd(9)} ${sym} = ${fmt(v)} ${unit}, steps ${s.join(", ")}:  ${arith} = ${r2(f)},  level ${lv} (${COMFORT_WORDS[lv]})`;
}

/** The example worked through for one boat, step by step; the result line is comfortLevel's own. */
function exampleLines(boat) {
  const b = BOATS[boat];
  const out = [`${b.name.toUpperCase()}`];
  const scores = [];
  out.push(stepLine("wind", "W", EX.W, b.wind, "kt"));
  scores.push(["wind", stepScore(EX.W, b.wind), stepLevel(EX.W, b.wind)]);
  out.push(stepLine("waves", "H", EX.H, b.hs, "m"));
  scores.push(["waves", stepScore(EX.H, b.hs), stepLevel(EX.H, b.hs)]);
  if (b.current) out.push(`  current   C: not read for this example (see below)`);
  out.push(EX.L > 0 ? `  against   L = ${EX.L}:  [${b.wat.join(", ")}][${EX.L}] = ${b.wat[EX.L]}` : `  against   L = 0: no wind against tide, so not a factor`);
  if (EX.L > 0) scores.push(["against", b.wat[EX.L], b.wat[EX.L]]);
  out.push(`  30% rule  L = ${EX.L} < 3: does not apply`);
  const S = Math.max(...scores.map((x) => x[1]));
  const K = Math.max(...scores.map((x) => x[2]));
  out.push(``, `  S = max(${scores.map((x) => r2(x[1])).join(", ")}) = ${r2(S)};  K = max(${scores.map((x) => x[2]).join(", ")}) = ${K}`);
  const hi = scores.filter((x) => x[2] >= 2).length;
  out.push(`  factors at level 2 or more: ${hi}${hi >= 3 ? ": K = 3" : ", fewer than three: no change"}`);
  out.push(`  advisory: A = ${EX.A}: no floor`);
  if (boat === "kayak") out.push(K >= 3 ? `  cold (120 rule): K is already 3: no step, whatever the air and water` : `  cold (120 rule): needs Tw (not read for this example)`);
  else out.push(`  water temperature: not an input for this boat`);
  // The index's own function, on the same inputs: the line below is its result, not this script's.
  const c = comfortLevel({ kt: EX.W, hs: EX.H, curKt: NaN, wl: EX.L, sst: NaN, airF: EX.airF }, boat);
  if (c) out.push(``, `  index = ${r2(c.score)}:  ${COMFORT_WORDS[c.level]}, set by the ${scores.reduce((a, x) => (x[1] > a[1] ? x : a))[0]}`);
  return out;
}

const block = (lines) => ["```text", ...lines, "```"].join("\n");
const feet = (k) => Math.round(BOATS[k].loa * FT);

const md = [
  "<!-- Generated by scripts/build-docs-comfort.mjs from apps/web/src/comfort-thresholds.ts; edit that file, not this one. -->",
  "",
  "# How the comfort index is computed",
  "",
  "The comfort index places an hour on the water between Comfortable and Discomfort for a type of boat, from forecast " +
    "wind, waves, wind against tide and, for kayaks, the current and the cold. This page gives the formula for each " +
    "boat and works one hour through it. The short version: {ref}`Comfort for small craft <method-comfort>`. The " +
    "site's [limitations](https://longhorizon.blue/about/#limits) apply: an indicative index derived from forecasts, " +
    "not a determination of whether to go.",
  "",
  "(formula)=",
  "## The formula",
  "",
  "The steps are judgments for typical boats of each length, not a standard.",
  "",
  ...BOAT_ORDER.flatMap((k) => [`(formula-${k})=`, `### ${BOATS[k].name}, about ${feet(k)} ft`, "", block(formulaLines(k)), ""]),
  "(example)=",
  "## Worked example: a marginally uncomfortable hour",
  "",
  `${EX.where}, ${EX.when}. A wind just past 15 kt with a short, low chop: for a center console, the wind sits just ` +
    "over its Uncomfortable step and the waves in Moderate. The inputs, as the index read them at that hour:",
  "",
  "| Input | Value | Source |",
  "| :--- | :--- | :--- |",
  ...EX.sources.map(([k, v, s]) => `| ${k} | ${v} | ${s} |`),
  "",
  block(exampleLines("console")),
  "",
  "The same hour for a kayak: the wind alone is past its Discomfort step (15 kt), so the index is Discomfort before the " +
    "current or the cold is looked at. A current would raise the score only above 2 kt, and the 120 rule adds a level " +
    "only below Discomfort, so neither is read here.",
  "",
  block(exampleLines("kayak")),
  "",
  "The same hour for the other two boats:",
  "",
  block(exampleLines("skiff")),
  "",
  block(exampleLines("big")),
  "",
  "The result lines are computed by the index's own rules on these inputs, so the page and the map cannot disagree. " +
    "Code: [comfort-thresholds.ts](https://github.com/lhzn-io/lhzn-blue/blob/main/apps/web/src/comfort-thresholds.ts).",
  "",
].join("\n");

writeFileSync(resolve(REPO, OUT), md);
console.log(`wrote ${OUT}`);
