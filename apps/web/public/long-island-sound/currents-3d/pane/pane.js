// Long Island Sound, 3D: NECOFS currents on their native FVCOM mesh, with the model's profile at the Groton current
// meter (NOAA CO-OPS nl0101). The page mounts one place at a time (`place` in mountPane's options): the eastern
// Sound at every layer, or the whole Sound's surface and bottom layers with a full-depth section along its axis.
// A survey seabed, particle tracks and a measured profile are drawn only when the page passes `dem`, `tracks` or
// `measured` (see mountPane); none is published for the Sound yet.
//
// mountPane(el, { dataBase, title, controls, onReady }) => { setTime(t), setTheme(light), timeRange(), dispose() }
//   t is epoch seconds UTC. The page owns the clock: the pane never advances time itself and has
//   no time controls. Each source is shown at its latest record at or before t and held until its
//   next record; nothing is interpolated in time. onReady({ t0, t1 }), if given, is called once the
//   data have loaded, with the model's first and last hours (timeRange() returns the same, or null
//   before then), so the page can offer a jump into the window. title: false drops the heading
//   (the page's caption names the view); controls: false drops the Controls panel.
//
// Other places (the Northeast Shelf's boxes) pass `place.model`, `mast: false`, `curtains: {}`, `demDepth`,
// `bedDiff` and their own notes: see mountPane. Without them the pane is the Sound's, as before. `volume` adds Model cells
// "Volume" (translucent prisms, the default there); data with w.bin and siglay.f32 add Streamlines traced in 3D.
// `view` may name the opening view's center (cx, cy: east and north meters), look-at height (ty, scene units) and
// fitAspect (see resetView), so two panes on different grids open on the same view, or openOnMeter (with place.meter.focus:
// open on the meter, as the focus button does); resetView() returns to it, and setTrack([[east, north], ...])
// draws a line over the survey seabed and on the surface (a section's line; null removes it).
// `moorings` (an archived week's moorings.json, the shelf job's shelf_pane.moorings_doc): measured profiles at several
// moorings in the box, each at its own position and on its own bins, with the model's profile at the element holding
// it and their difference (the panel's Moorings menu); `place.arrowMPerMs` and `place.arrowWidth` size the profile
// arrows for a box larger than the Sound's. Streamlines' data (w.bin, siglay.f32) load when Streamlines is first on;
// `place.lines: false` opens with them off.
// `place.meter` (a station page's 3D tab): the station's own current meter at the frame's origin, its bins from the
// page's `buoy` records: `orientation` 'down' (a profiler: `depths`, each bin's depth below the surface) or 'side'
// (a side-looking meter: `dists`, each bin's distance out along `beam`, degrees true, at `depth`), with `label`,
// `modelLabel`, `bed` (m below MSL at the meter, the mast's foot), `focus` ({ bearing, dist, el }: Focus meter's view),
// `maxAge` (s a record holds; past it the hour shows no measurement) and the About paragraph `about`.
// `place.level` (a tide gauge's page): the gauge at the origin, with `label`, `modelLabel`, `focus` and `about`. The page
// gives the levels with setLevel({ obs, pred }) (m, local mean sea level, or null) for the time it sets: the observed
// level as a gold surface and its waterline on the survey, the predicted level as a second waterline. The model's
// surface is then interpolated to the time set, so all three stand at one instant; its currents hold their hour.
//
// Frame: east and north metres from the Groton meter (41.39180 N, 72.09230 W); scene x = east,
// scene -z = north, scene y = elevation in metres times the vertical exaggeration.

import { RAMP_DARK, RAMP_LIGHT } from './ramp.js';

const THREE_URL = 'https://cdn.jsdelivr.net/npm/three@0.170.0/+esm';
// Navigation: vantagekit (Long Horizon Observatory's shared viewer navigation) on camera-controls; it imports neither
// three.js nor camera-controls, so the pane passes both.
const CC_URL = 'https://cdn.jsdelivr.net/npm/camera-controls@3.1.2/dist/camera-controls.module.min.js';
const VK_URL = 'https://cdn.jsdelivr.net/gh/lhzn-io/vantagekit@v0.8.3/vantagekit-three.js';
let threeLoad = null;
function loadThree() {
    if (!threeLoad) {
        threeLoad = Promise.all([import(THREE_URL), import(CC_URL), import(VK_URL)]).then(([T, C, V]) => ({
            THREE: T,
            CameraControls: C.default,
            createVantage: V.createVantage,
        }));
    }
    return threeLoad;
}

// ---- constants -------------------------------------------------------------------------------

const SPEED_MIN = 0.02, SPEED_MAX = 3.1; // m/s, the currents ramp's log axis
// Volume (place.volume): each element-band one translucent prism, its opacity rising with speed on a log axis from
// VOL_S0 (clear) to VOL_S1 (VOL_ALPHA), so slack water stays clear and fast water reads as a shape.
const VOL_S0 = 0.05, VOL_S1 = 1.0, VOL_ALPHA = 0.35, VOL_GAMMA = 2;
// Streamlines (data with w): long lines traced in 3D at one record, evenly spaced in plan view; see setupLines.
const SL_SEP_DIV = 30;                 // one seed depth: lines about the box's width / SL_SEP_DIV apart
const SL_SEP_DIV_ALL = 20;             // all three seed depths at once: wider, so the three sets together stay legible
const SL_TEST = 0.5;                   // a line stops within SL_TEST x the spacing of another line at its seed depth
const SL_STEP_MIN = 100, SL_STEP_MAX = 800; // m: one midpoint step is a third of the local cell's size, within these
const SL_DT_MAX = 3600;                // s: the longest step in time, so slow water does not carry w far in one step
const SL_STEPS = 4000;                 // steps per line, both ways together
const SL_DEPTHS = [0.15, 0.5, 0.85];   // seeds at these fractions of the column's depth
const SL_PLANE_MS = 150;              // Levels or Depth moved: the lines re-traced this long after the last move
const SL_LIFT = 0.5;                  // lines in a plane drawn this many meters above it, clear of its faces
const SL_FLOOR = 0.005;                // m/s: a line stops in slacker horizontal flow
const SL_W_FULL = 0.001;               // m/s: the up and down colors' full strength, on a signed square-root scale
const SL_ANIM = 1800;                  // model seconds per second of animation
const SL_MARKS = 3;                    // streamlets this many line spacings apart at the lines' median speed
const SL_TAIL = 1 / 3;                 // a streamlet's tail, as a fraction of the gap behind its head
const SL_OPACITY = 0.5;                // the lines' opacity between streamlets (the panel's Line opacity)
const SL_FADE_MS = 500;                // a new record's lines fade in over the old ones' fading out
const MESH_OPACITY = 0.2;              // the panel's Mesh opacity at the theme's own edge alpha (THEMES edgeAlpha)
// A measured profile (drawn only when the page passes one): the profiler's first cell depth and cell size (m), the cells
// worth drawing, and the seabed beneath it (m MSL). Placeholders until the Sound has a measured profile.
const BUOY_CELL_TOP = 0.35, BUOY_CELL_SIZE = 1.0, BUOY_GOOD_CELLS = 10, BUOY_BED = -10.1;
// Heights are metres. FVCOM's h and zeta are relative to the model's own mean sea level and are drawn as they are.
const ARROW_M_PER_MS = 2500;             // horizontal metres of arrow per m/s (the box is 21 by 28 km)
// Curtains: a vertical slice along a line through `at` (east, north metres) at bearing `line`, coloured by the current
// toward bearing `comp`. The bearings are the model's own principal axes of depth-mean flow over the window's hours
// at each line's middle element (see the README). A curtain with `section` is the window's own full-depth section
// (mesh.json's `section`), coloured by the current along the section's line, positive toward its start.
const CURTAINS = {
    race: { at: [2694, -17435], line: 19, comp: 289, name: 'Across The Race', pos: 'flood', neg: 'ebb' },
    thames: { at: [0, 0], line: 337, comp: 337, name: 'Along the Thames', pos: 'flood', neg: 'ebb' },
};
// Land is exaggerated less than water: above LAND_KNEE (m MSL, above the first window's highest model
// surface, 1.03 m) heights are drawn at LAND_RELIEF of the water's exaggeration until the panel's Land slider sets
// their own. place.shore { top, bottom } (m MSL, a tide gauge's page) puts the change under water instead: land's
// scale above `top` (the lowest tides), easing to the water's at `bottom`, so the bank is not drawn as a cliff.
const LAND_KNEE = 2.5;
// Curtain: signed current toward its flood bearing on a diverging scale, symmetric, fixed at +-CURTAIN_MAX m/s.
// Blue for negative (ebb), brown for positive (flood), a pale butter at zero.
const CURTAIN_MAX = 1.25; // just above the 1.21 m/s 99th percentile of |flow| through the Race section in the first window
const CURTAIN_ALPHA = 0.8;
const DIVERGING_LIGHT = ['#1d4a8a', '#5a8fc0', '#e8d781', '#b08a62', '#6b4a2b'];
const DIVERGING_DARK = ['#4f8fd0', '#8db8dc', '#f3e49b', '#d6b388', '#a87f58'];
// Difference arrows: a rose-to-plum sequential scale by |model minus measured|, linear from 0 to
// DIFF_TOP m/s and clamped above, translucent. The plum end stays warm and reddish, clear of the
// site's violet (wind). Light: lightness falling with the error; dark: rising.
const DIFF_TOP = 0.3;
// The lab's delta ramp for signed differences (DESIGN.md in lhzn-io/lhzn-docs-themes): teal, a pale zero, plum.
const DELTA_LIGHT = ['#2a8582', '#67b3ae', '#aedfda', '#fbf4c5', '#c9b6e0', '#9a83b8', '#644d82'];
const DELTA_DARK = ['#6bd6cd', '#1d968e', '#144945', '#1f2433', '#352947', '#7d63a2', '#ba9fe3'];
const DIFF_ALPHA = 0.55;
const DIFF_LIGHT = ['#f2c9d2', '#d98ea0', '#b8566f', '#8a2f52', '#5c1a3d'];
const DIFF_DARK = ['#4a1f34', '#7a2d4f', '#a8476a', '#d2788f', '#f2b8c6'];
function diffColour(ms, light) {
    const ramp = (light ? DIFF_LIGHT : DIFF_DARK).map((h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)));
    const f = Math.min(1, Math.max(0, ms / DIFF_TOP)) * (ramp.length - 1);
    const i = Math.min(ramp.length - 2, Math.floor(f)), t = f - i;
    return `rgb(${ramp[i].map((x, k) => Math.round(x + (ramp[i + 1][k] - x) * t)).join(',')})`;
}
function divergingLut(stops) {
    // 256 linear-RGB entries from -CURTAIN_MAX (index 0) to +CURTAIN_MAX (255), RGB-interpolated in sRGB.
    const rgb = stops.map((h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)));
    const lut = new Float32Array(256 * 3);
    for (let i = 0; i < 256; i++) {
        const f = (i / 255) * (rgb.length - 1), j = Math.min(rgb.length - 2, Math.floor(f)), t = f - j;
        for (let c = 0; c < 3; c++) lut[i * 3 + c] = srgbToLinear((rgb[j][c] + (rgb[j + 1][c] - rgb[j][c]) * t) / 255);
    }
    return lut;
}
const LAND_RELIEF = 0.1;
// Tracer speed scales (the particle variants of the teal ramps, kept in a lightness band clear of
// the relief), [m/s, sRGB] at the ramps' knots, interpolated in log speed.
const hexRow = (s, h) => [s, ...[1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16))];
const TRACER_DARK = [[0.02, '#1f5e63'], [0.1, '#227a7a'], [0.494, '#2c9a94'], [2.418, '#4fc4b8'], [3.1, '#a4f1e6']].map((r) => hexRow(...r));
const TRACER_LIGHT = [[0.02, '#68a8a2'], [0.1, '#3f9a93'], [0.494, '#15807a'], [2.418, '#09635f'], [3.1, '#023f44']].map((r) => hexRow(...r));

const THEMES = {
    dark: {
        bg: '#0d1418', ink: '#ffffff', inkSoft: 'rgba(255,255,255,0.85)', dim: '#9aa8b3',
        faint: '#6f7c86', rule: 'rgba(255,255,255,0.18)', accent: '#decf03', panel: 'rgba(26,31,36,0.92)',
        buttonInk: '#111111', edge: [1, 1, 1], edgeAlpha: 0.13, arrow: '#decf03', label: '#ffffff',
        sea: [[44, 56, 64], [70, 84, 92], [104, 116, 122]], // survey bed: deep, mid, shallow (L* about 23 to 48)
        land: [[46, 43, 38], [70, 66, 58]],                  // low, high
        nbed: [[52, 55, 58], [150, 155, 159]],              // the bed difference's gray midpoint (their mean)
        ramp: RAMP_DARK, tracer: TRACER_DARK, diverging: DIVERGING_DARK,
    },
    light: {
        bg: '#efebe2', ink: '#1c2a48', inkSoft: '#24345a', dim: '#56657f', faint: '#7b8496',
        rule: 'rgba(28,42,72,0.16)', accent: '#15338a', panel: 'rgba(250,247,240,0.95)',
        buttonInk: '#fdfbf6', edge: [0.11, 0.16, 0.28], edgeAlpha: 0.2, arrow: '#a37b00', label: '#1c2a48',
        sea: [[196, 206, 212], [214, 221, 224], [230, 233, 230]],
        land: [[236, 226, 198], [222, 207, 168]],
        nbed: [[150, 154, 158], [222, 224, 226]],
        ramp: RAMP_LIGHT, tracer: TRACER_LIGHT, diverging: DIVERGING_LIGHT,
    },
};

// Measured currents (a page-supplied profile) are gold; the model's cells take the site's currents scale (after cmocean
// tempo, reversed on the dark ground), the tracers their teal scales; the model bed is plain gray. One fixed linear scale, 0 to 0.5 m/s, as on longhorizon.blue.
export const MEASURED_TOP = 0.5; // m/s
const MEASURED_LIGHT = ['#f7f0d8', '#ead28a', '#d0a930', '#a37b00', '#5f4600'];
const MEASURED_DARK = ['#2b2410', '#5e4b10', '#9c7c0c', '#d6b30a', '#fde047'];
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

/** The colour of a measured speed (m/s) on the light or dark theme, as a CSS rgb() string. */
export function measuredColour(ms, light) {
    const ramp = light ? MEASURED_LIGHT : MEASURED_DARK;
    const f = Math.min(1, Math.max(0, ms / MEASURED_TOP)) * (ramp.length - 1);
    const i = Math.min(ramp.length - 2, Math.floor(f));
    const a = hexRgb(ramp[i]), b = hexRgb(ramp[i + 1]), t = f - i;
    return `rgb(${a.map((x, k) => Math.round(x + (b[k] - x) * t)).join(',')})`;
}

// ---- small helpers ----------------------------------------------------------------------------

function srgbToLinear(x) { return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }
function speedLut(ramp) {
    // 256 entries on log(speed) from SPEED_MIN to SPEED_MAX, interpolated in log speed between knots.
    const lut = new Float32Array(256 * 3);
    const lk = ramp.map((r) => Math.log(r[0]));
    const a = Math.log(SPEED_MIN), b = Math.log(SPEED_MAX);
    for (let i = 0; i < 256; i++) {
        const ls = a + (b - a) * (i / 255);
        let j = 0;
        while (j < ramp.length - 2 && lk[j + 1] < ls) j++;
        const f = Math.min(1, Math.max(0, (ls - lk[j]) / (lk[j + 1] - lk[j])));
        // Stored linear: three.js treats vertex colours as linear and encodes the output to sRGB.
        for (let c = 0; c < 3; c++) lut[i * 3 + c] = srgbToLinear(((1 - f) * ramp[j][c + 1] + f * ramp[j + 1][c + 1]) / 255);
    }
    return lut;
}
function lutIndex(speed) {
    const s = Math.min(SPEED_MAX, Math.max(SPEED_MIN, speed));
    return Math.round((Math.log(s) - Math.log(SPEED_MIN)) / (Math.log(SPEED_MAX) - Math.log(SPEED_MIN)) * 255);
}
function latestAtOrBefore(times, t) {
    // Index of the last element of the sorted array `times` that is <= t, or -1.
    let lo = 0, hi = times.length - 1, k = -1;
    while (lo <= hi) {
        const m = (lo + hi) >> 1;
        if (times[m] <= t) { k = m; lo = m + 1; } else hi = m - 1;
    }
    return k;
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function fmtUtc(t) {
    const d = new Date(t * 1000);
    const p = (x) => String(x).padStart(2, '0');
    return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`;
}
function rgbCss(c) { return `rgb(${c[0]},${c[1]},${c[2]})`; }
function joinUrl(base, name) { return base.endsWith('/') ? base + name : base + '/' + name; }
async function getJson(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    return r.json();
}
async function getBin(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    return r.arrayBuffer();
}
// The rolling window (window.bin, written by the site's jobs): gzipped "LHZF", a uint32 header length, a JSON header,
// then per hour u and v as int8 (layer, element) in steps of uv_step_mm_s, and zeta as int16 mm per node. Returns
// the arrays this pane draws from: u and v in mm/s (time, layer, element), zeta in mm (time, node).
async function getWindow(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    const raw = new Uint8Array(await new Response(r.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
    if (String.fromCharCode(...raw.subarray(0, 4)) !== 'LHZF') throw new Error(`${url}: not a window file`);
    const n = new DataView(raw.buffer, raw.byteOffset).getUint32(4, true);
    const head = JSON.parse(new TextDecoder().decode(raw.subarray(8, 8 + n)));
    const L = head.layers, E = head.elements, N = head.nodes, T = head.times.length, k = head.uv_step_mm_s;
    const per = 2 * L * E + 2 * N;
    const u = new Int16Array(T * L * E), v = new Int16Array(T * L * E), zeta = new Int16Array(T * N);
    for (let r = 0; r < T; r++) {
        const at = 8 + n + r * per;
        const qu = new Int8Array(raw.buffer, raw.byteOffset + at, L * E);
        const qv = new Int8Array(raw.buffer, raw.byteOffset + at + L * E, L * E);
        for (let i = 0; i < L * E; i++) { u[r * L * E + i] = qu[i] * k; v[r * L * E + i] = qv[i] * k; }
        zeta.set(new Int16Array(raw.slice(at + 2 * L * E, at + per).buffer), r * N); // little-endian, as every browser
    }
    return { u, v, zeta };
}
async function getWBin(url) {
    // w.bin (the shelf job's shelf_pane.encode_w): "LHZW", the header's length, a JSON header, then per record w int16
    // (layer, element) in steps of w_step_um_s.
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    const raw = new Uint8Array(await new Response(r.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
    if (String.fromCharCode(...raw.subarray(0, 4)) !== 'LHZW') throw new Error(`${url}: not a w file`);
    const n = new DataView(raw.buffer, raw.byteOffset).getUint32(4, true);
    const head = JSON.parse(new TextDecoder().decode(raw.subarray(8, 8 + n)));
    return { step: head.w_step_um_s * 1e-6, w: new Int16Array(raw.slice(8 + n).buffer) };
}

// ---- styles (scoped to .pqp) -----------------------------------------------------------------

const CSS = `
.pqp { position: relative; width: 100%; height: 100%; overflow: hidden; background: var(--pqp-bg);
  color: var(--pqp-ink); font-family: "Josefin Sans", "Futura", "Century Gothic", sans-serif; font-size: 13px;
  line-height: 1.35; -webkit-tap-highlight-color: transparent; }
.pqp canvas { display: block; width: 100%; height: 100%; touch-action: none; outline: none; }
.pqp-touch-hint { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); z-index: 3; pointer-events: none;
  padding: 8px 14px; border-radius: 3px; background: rgba(0, 0, 0, 0.62); color: #fff; font-size: 14px; white-space: nowrap; }
.pqp-touch-hint[hidden] { display: none; }
.pqp canvas:focus-visible:not(.pqp-pointer-focus) { outline: 2px solid var(--pqp-accent); outline-offset: -2px; }
.pqp-hud { position: absolute; pointer-events: none; }
.pqp-hud > * { pointer-events: auto; }
.pqp-top { left: 10px; top: 8px; right: 10px; display: flex; flex-direction: column; gap: 2px; pointer-events: none; }
.pqp-title { font-size: 15px; font-weight: 600; letter-spacing: 0.02em; color: var(--pqp-ink); pointer-events: none; }
.pqp-status { font-family: "Martian Mono", ui-monospace, Menlo, monospace; font-size: 11px; color: var(--pqp-dim);
  pointer-events: none; }
.pqp-status b { color: var(--pqp-ink-soft); font-weight: 500; }
.pqp-top { right: 56px; } /* clear of the panel's icon button */
.pqp-panelwrap { right: 10px; top: 8px; display: flex; flex-direction: column; align-items: flex-end; gap: 6px;
  max-height: calc(100% - 16px); }
.pqp-iconbtn { display: grid; place-items: center; width: 34px; height: 34px; padding: 0; cursor: pointer; color: var(--pqp-ink);
  background: var(--pqp-panel); border: 1px solid var(--pqp-rule); border-radius: 3px; }
.pqp-iconbtn:hover { border-color: var(--pqp-accent); }
.pqp-iconbtn[aria-expanded="true"] { background: var(--pqp-accent); color: var(--pqp-button-ink); border-color: var(--pqp-accent); }
.pqp-btn { min-height: 28px; padding: 0 10px; font: 600 9.5px/1 "Josefin Sans", "Futura", "Century Gothic", sans-serif;
  letter-spacing: 0.14em; text-transform: uppercase; color: var(--pqp-ink-soft); background: var(--pqp-panel);
  border: 1px solid var(--pqp-rule); border-radius: 3px; cursor: pointer; white-space: nowrap; }
.pqp-btn:hover { color: var(--pqp-ink); border-color: var(--pqp-accent); }
.pqp-btn[aria-pressed="true"], .pqp-btn[aria-expanded="true"] { background: var(--pqp-accent); color: var(--pqp-button-ink); border-color: var(--pqp-accent); }
.pqp-panel { background: var(--pqp-panel); border: 1px solid var(--pqp-rule); border-radius: 3px; padding: 6px 10px 10px;
  width: 212px; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; font-size: 12px; }
.pqp-panel[hidden] { display: none; }
.pqp-panel h4 { margin: 6px 0 0; padding-top: 6px; border-top: 1px solid var(--pqp-rule); font-size: 8.5px; font-weight: 700;
  letter-spacing: 0.22em; text-transform: uppercase; color: var(--pqp-faint); }
.pqp-panel h4:first-child { margin-top: 0; padding-top: 0; border-top: 0; }
.pqp [data-sl][hidden], .pqp [data-cm][hidden] { display: none; }
.pqp-row { display: flex; align-items: center; gap: 6px; justify-content: space-between; }
.pqp-row label { display: flex; align-items: center; gap: 6px; cursor: pointer; }
.pqp-panel select, .pqp-panel input[type=range] { font: inherit; font-size: 11.5px; color: var(--pqp-ink);
  background: transparent; border: 1px solid var(--pqp-rule); border-radius: 3px; max-width: 118px; }
.pqp-panel select option { color: var(--pqp-ink); background: var(--pqp-bg); }
.pqp-panel input[type=range] { width: 100px; accent-color: var(--pqp-accent); border: none; }
.pqp-panel input[type=checkbox] { accent-color: var(--pqp-accent); }
.pqp-panel .pqp-btn { min-height: 26px; padding: 0 8px; }
.pqp-sent { margin: 0; line-height: 2; }
.pqp-sent label { cursor: pointer; white-space: nowrap; }
.pqp-sent input[type=checkbox] { margin: 0 6px 0 0; vertical-align: -2px; }
.pqp-panel .pqp-sent select { max-width: none; margin: 0 1px; }
.pqp-adjust { border-top: 1px solid var(--pqp-rule); padding-top: 6px; }
.pqp-adjust summary { cursor: pointer; font-size: 8.5px; font-weight: 700; letter-spacing: 0.22em; text-transform: uppercase;
  color: var(--pqp-faint); }
.pqp-adjust summary:hover { color: var(--pqp-ink-soft); }
.pqp-adjust > .pqp-row { margin-top: 6px; }
.pqp-acts { justify-content: flex-start; margin-top: 2px; padding-top: 8px; border-top: 1px solid var(--pqp-rule); }
.pqp-note { font-size: 11px; color: var(--pqp-dim); }
.pqp-legend { left: 10px; bottom: 26px; background: var(--pqp-panel); border: 1px solid var(--pqp-rule); border-radius: 4px;
  padding: 7px 9px; max-width: 300px; display: flex; flex-direction: column; gap: 5px; font-size: 11px; }
.pqp-legend .pqp-k { color: var(--pqp-dim); }
.pqp-legbody { display: flex; flex-direction: column; gap: 5px; max-height: 46vh; overflow-y: auto; }
.pqp-sw { display: inline-block; width: 16px; height: 5px; border-radius: 1px; vertical-align: middle; }
.pqp-legend [data-leg="gauge"] .pqp-k { display: block; }
.pqp-bar { height: 9px; border-radius: 2px; border: 1px solid var(--pqp-rule); }
.pqp-ticks { display: flex; justify-content: space-between; color: var(--pqp-dim); font-size: 10px;
  font-family: "Martian Mono", ui-monospace, Menlo, monospace; }
/* The credit keeps clear of the Legend and (i) buttons, so a two-line credit (a week with measured currents) wraps
   beside them, not under them. */
.pqp-credits { right: 10px; bottom: 6px; left: 124px; text-align: right; font-size: 10px; line-height: 1.3;
  color: var(--pqp-faint); pointer-events: none; }
.pqp-msg { left: 50%; top: 50%; transform: translate(-50%, -50%); background: var(--pqp-panel); border: 1px solid var(--pqp-rule);
  border-radius: 4px; padding: 10px 14px; text-align: center; max-width: 80%; }
.pqp-msg[hidden] { display: none; }
/* A mooring's name, beside the pointer while it is over the mooring's line (a tap on a touch screen). */
.pqp-tip { z-index: 4; padding: 3px 7px; background: var(--pqp-panel); border: 1px solid var(--pqp-rule); border-radius: 3px;
  font-size: 11px; color: var(--pqp-ink); white-space: nowrap; pointer-events: none; transform: translate(12px, -50%); }
.pqp-tip[hidden] { display: none; }
.pqp-out { color: var(--pqp-ink-soft); }
/* The legend starts closed to its button, at every width; the (i) beside it opens the notes. */
.pqp-legbtns { display: flex; gap: 6px; align-items: center; }
.pqp-legbtns .pqp-iconbtn { width: 28px; height: 28px; }
/* The (i): a card the size of its text, centred over the pane, so the view stays in sight around it; it scrolls only
   when the pane is shorter than the text. */
.pqp-about { left: 50%; top: 50%; transform: translate(-50%, -50%); width: min(560px, calc(100% - 32px)); max-height: calc(100% - 32px);
  z-index: 3; overflow-y: auto; padding: 10px 14px 12px; background: var(--pqp-bg); border: 1px solid var(--pqp-rule);
  border-radius: 3px; box-shadow: 0 6px 24px rgba(0, 0, 0, 0.18); font-size: 12px; line-height: 1.45; color: var(--pqp-ink-soft); }
.pqp-about[hidden] { display: none; }
.pqp-about-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 4px; color: var(--pqp-ink); font-size: 13px; }
.pqp-about h5 { margin: 10px 0 2px; font-size: 8.5px; font-weight: 700; letter-spacing: 0.22em; text-transform: uppercase; color: var(--pqp-faint); }
.pqp-about p { margin: 0; max-width: 72ch; }
.pqp-about .pqp-docs { color: var(--pqp-accent); white-space: nowrap; }
.pqp-legend[data-collapsed="true"] { padding: 0; background: none; border: 0; }
.pqp-legend[data-collapsed="true"] .pqp-legbody { display: none; }
.pqp-exag { font-size: 11px; color: var(--pqp-dim); pointer-events: none; }
.pqp-exag b { color: var(--pqp-ink-soft); font-weight: 600; }
.pqp-more { font-size: 11px; color: var(--pqp-dim); }
.pqp-more summary { cursor: pointer; color: var(--pqp-ink-soft); list-style-position: inside; }
.pqp-more p { margin: 4px 0 2px; }
.pqp-table { border-collapse: collapse; width: 100%; margin-top: 3px; font-family: "Martian Mono", ui-monospace, Menlo, monospace; font-size: 10px; }
.pqp-table th, .pqp-table td { text-align: right; padding: 1px 4px; border-bottom: 1px solid var(--pqp-rule); }
.pqp-table th { font-weight: 500; color: var(--pqp-ink-soft); }
.pqp-row.pqp-checks { justify-content: flex-start; gap: 8px; flex-wrap: wrap; }
@media (max-width: 560px) {
  .pqp-checks { flex-wrap: wrap; justify-content: flex-start; gap: 10px; }
  .pqp-legbody { max-height: none; }
  .pqp-title { font-size: 13px; }
  .pqp-status { font-size: 10px; }
  .pqp-panelwrap { right: 8px; max-height: calc(100% - 60px); }
  .pqp-panel { width: min(212px, calc(100vw - 40px)); }
  .pqp-btn { min-height: 36px; }
  .pqp-legend { left: 8px; bottom: 52px; max-width: calc(100% - 110px); }
  .pqp-credits { left: 8px; right: 8px; }
}
`;

function themeVars(th) {
    // On longhorizon.blue the panel's text and controls take the site's own colours (read after the page has set its
    // theme); the pane's values stand in elsewhere. The scene's background stays the pane's.
    const css = getComputedStyle(document.documentElement);
    const site = (name, fallback) => css.getPropertyValue(name).trim() || fallback;
    return {
        '--pqp-bg': th.bg, '--pqp-ink': site('--ink', th.ink), '--pqp-ink-soft': site('--ink-soft', th.inkSoft),
        '--pqp-dim': site('--dim', th.dim), '--pqp-faint': site('--faint', th.faint), '--pqp-rule': site('--rule', th.rule),
        '--pqp-accent': site('--accent', th.accent), '--pqp-panel': th.panel, '--pqp-button-ink': site('--bg', th.buttonInk),
    };
}

// ---- the pane --------------------------------------------------------------------------------

export function mountPane(el, opts = {}) {
    const dataBase = opts.dataBase || './data/';
    const demBase = opts.demBase || dataBase; // the survey seabed may sit beside several models' data
    // The buoy's record, from the page (the shape of buoy.json); without it the pane reads buoy.json.
    const buoyIn = opts.buoy && Array.isArray(opts.buoy.t) ? opts.buoy : null;
    // An archived week's moorings (moorings.json's shape), from the page.
    const moorIn = opts.moorings && Array.isArray(opts.moorings.moorings) && opts.moorings.moorings.length ? opts.moorings : null;
    const onReady = typeof opts.onReady === 'function' ? opts.onReady : null;
    const onChange = typeof opts.onChange === 'function' ? opts.onChange : null; // a control or the camera moved
    // The section line's ends moved by a drag in the view: onTrackEdit([[e, n], [e, n]], final), final on release.
    const onTrackEdit = typeof opts.onTrackEdit === 'function' ? opts.onTrackEdit : null;
    const showTitle = opts.title !== false;
    // On a touch screen, one finger scrolls the page past the view and two fingers turn and zoom it (a hint says so).
    const touchScroll = !!opts.touchScroll && typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
    const showControls = opts.controls !== false;
    // Optional layers, off unless asked for: the survey seabed (dem.*), particle tracks (tracks.*) and a measured
    // profile (buoy.json's shape, or `buoy`). The Sound's view publishes none of them yet.
    const HAS = { dem: !!opts.dem, tracks: !!opts.tracks, meas: !!(opts.measured || buoyIn), moor: !!moorIn };
    // The place: its curtains, its default exaggeration and view, and whether its window holds every layer.
    const place = opts.place || {};
    const CURTAIN_SET = place.curtains || CURTAINS;
    const EXAG = place.exag || 40, EXAG_MAX = place.exagMax || 80;
    const VIEW = { bearing: 285, horiz: 27000, height: 15500, far: 250000, narrow: 1.7, ...(place.view || {}) };
    const ALL_LAYERS = place.allLayers !== false;
    // volume: Model cells "Volume", each element-band one translucent prism (the default where offered).
    const VOLUME = !!place.volume;
    // Another place's model and notes: its name (legend, status), credit line, aria label and About paragraphs.
    const MODEL = place.model || 'NECOFS';
    // mast: false: no meter at the origin (no profile, mast, Focus button or profile notes).
    const MAST = place.mast !== false;
    const HAS_CURTAINS = Object.keys(CURTAIN_SET).length > 0;
    // Both seabeds' shading, darker with depth: linear to 25 m (the Sound), or on a log scale to `demDepth` m when given.
    const DEM_DEPTH = place.demDepth || 25, DEM_LOG = !!place.demDepth;
    // bedDiff (m): with Seabed 'Both', the model bed colored by its depth minus the survey's under each element,
    // saturating at this many meters either way.
    const BED_DIFF = HAS.dem && place.bedDiff ? Number(place.bedDiff) : 0;
    const BED_STEP = BED_DIFF / 4; // delta-ramp class width: 50 m for a 200 m bedDiff
    // quads: each cell is two triangles on four nodes of its own (DOPPIO); the mesh lines leave out the diagonal.
    const QUADS = !!place.quads;
    // Profile arrows: horizontal meters per m/s, and a factor on their widths, for a box larger than the Sound's.
    const ARROW_M = place.arrowMPerMs || ARROW_M_PER_MS, ARROW_W = place.arrowWidth || 1;
    const PROFILES = HAS.meas || HAS.moor; // a measured profile to compare the model with
    // meter: a station's own current meter at the origin (see the header). Its bins replace the buoy's placeholders.
    const METER = place.meter && (place.meter.orientation === 'down' || place.meter.orientation === 'side') ? place.meter : null;
    const LEVEL = !METER && place.level ? place.level : null; // a tide gauge at the origin
    const FOCUS = (METER && METER.focus) || (LEVEL && LEVEL.focus) || null;
    const SPOT = LEVEL ? 'gauge' : 'meter';
    const SHORE = HAS.dem && place.shore && place.shore.top > place.shore.bottom ? place.shore : null; // see LAND_KNEE
    const SIDE = !!METER && METER.orientation === 'side';
    const METER_BINS = METER ? (SIDE ? (METER.dists || []).length : (METER.depths || []).length) : 0;
    const N_CELLS = METER ? Math.min(20, METER_BINS) : 20;
    const GOOD_CELLS = METER ? N_CELLS : BUOY_GOOD_CELLS;
    const MEAS_WORD = METER ? 'meter' : 'buoy';
    // panelLayers: false: the page draws the layer choices itself (setState); the panel keeps the vertical
    // exaggeration, the Adjust sliders and Reset. levelNote: an element the Levels band's note is written into.
    const PANEL_LAYERS = place.panelLayers !== false;
    // docs: { cells, lines, profile, moorings, curtains, bed, exag }: the address of each About section's full method,
    // added as a "Docs" link at the section's end; a section without one has no link.
    const DOCS = place.docs || {};
    const docsLink = (k) => (DOCS[k] ? ` <a class="pqp-docs" href="${DOCS[k]}">Docs</a>` : '');
    const levelNoteEl = opts.levelNote && opts.levelNote.nodeType === 1 ? opts.levelNote : null;

    const state = {
        t: null, light: false, exag: EXAG, disposed: false, ready: false,
        cells: VOLUME ? 'volume' : 'level', layer: 1, level: 0, depth: 100, lines: place.lines !== false, lineColor: 'w', cellOpacity: 0.65, curtain: false, curtainAz: Object.keys(CURTAIN_SET)[0], edges: true,
        lineOpacity: place.lineOpacity || SL_OPACITY, lineDepth: 'all', meshOpacity: MESH_OPACITY, secLine: true, cellScale: 1, demLight: 1,
        bed: HAS.dem ? 'dem' : 'necofs', tracers: HAS.tracks, trailH: 3, buoy: MAST, buoyDeep: false,
        showMeas: PROFILES, showModel: true, showDiff: false, opacityTouched: false,
        land: 0, // land's exaggeration; 0 until chosen: LAND_RELIEF of the water's
        gauge: 'both', // the tide gauge's levels drawn: 'both', 'obs', 'pred' or 'none'
        profiles: PROFILES ? 'both' : 'model', curtainMode: 'off', // the panel's two combined choices (onControl maps them onto the flags above)
    };

    // DOM
    if (!document.getElementById('pqp-style')) {
        const st = document.createElement('style');
        st.id = 'pqp-style';
        st.textContent = CSS;
        document.head.appendChild(st);
    }
    // Where land's exaggeration applies, for the readout: everywhere above water, or above LAND_KNEE.
    const LAND_WORD = SHORE ? 'land' : 'land above 2.5 m MSL';
    const EXAG_ROWS = `<details class="pqp-adjust" open><summary>Vertical exaggeration</summary>
            ${HAS.dem ? `<div class="pqp-row"><span>${SHORE ? 'Land' : 'Land above 2.5 m'} <b data-v="land"></b>x</span>
              <input type="range" data-k="land" step="0.1" aria-label="Vertical exaggeration of ${LAND_WORD}"></div>` : ''}
            <div class="pqp-row"><span>Water <b data-v="exag">${EXAG}</b>x</span>
              <input type="range" data-k="exag" min="1" max="${EXAG_MAX}" step="1" value="${EXAG}" aria-label="Vertical exaggeration of the water and seabed"></div>
          </details>`;
    const root = document.createElement('div');
    root.className = showTitle ? 'pqp' : 'pqp pqp-notitle';
    root.innerHTML = `
      <div class="pqp-hud pqp-top">
        ${showTitle ? `<div class="pqp-title">${place.title || 'Long Island Sound, 3D'}</div>` : ''}
        <div class="pqp-status" aria-live="polite">Loading</div>
        <div class="pqp-exag">Vertical exaggeration ${HAS.dem ? 'water ' : ''}<b data-v="exagTop">${EXAG}</b>x<span${HAS.dem ? '' : ' hidden'}>, ${LAND_WORD} <b data-v="landTop">4</b>x</span></div>
      </div>
      <div class="pqp-hud pqp-panelwrap"${showControls ? '' : ' hidden'}>
        <button class="pqp-iconbtn pqp-toggle" aria-expanded="false" aria-label="${PANEL_LAYERS ? 'Layers and view' : 'Adjust the view'}" title="${PANEL_LAYERS ? 'Layers and view' : 'Adjust the view'}">
          ${PANEL_LAYERS ? '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M8 2 1.5 5.5 8 9l6.5-3.5L8 2Z M1.5 8.5 8 12l6.5-3.5 M1.5 11 8 14.5l6.5-3.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>'
            : '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M2 4h12M2 8h12M2 12h12" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><circle cx="5" cy="4" r="1.6" fill="var(--pqp-panel)" stroke="currentColor" stroke-width="1.3"/><circle cx="11" cy="8" r="1.6" fill="var(--pqp-panel)" stroke="currentColor" stroke-width="1.3"/><circle cx="7" cy="12" r="1.6" fill="var(--pqp-panel)" stroke="currentColor" stroke-width="1.3"/></svg>'}</button>
        <div class="pqp-panel" hidden>
          <div data-layers${PANEL_LAYERS ? '' : ' hidden'}>
          ${LEVEL ? `<div class="pqp-row"><span>Water level</span><select data-k="gauge">
            <option value="both">Observed and predicted</option><option value="obs">Observed</option>
            <option value="pred">Predicted</option><option value="none">None</option></select></div>` : ''}
          ${MAST || HAS.moor ? `<div class="pqp-row"><span>${HAS.moor ? 'Moorings' : `Profile at ${SPOT}`}</span><select data-k="profiles">
            ${PROFILES ? '<option value="both">Both</option><option value="meas">Measured</option>' : ''}
            <option value="model">Model</option>${PROFILES ? '<option value="diff">Difference</option>' : ''}<option value="none">None</option></select></div>` : ''}
          <div class="pqp-row"><span>Model cells</span><select data-k="cells">
            ${VOLUME ? '<option value="volume">Volume</option>' : ''}<option value="level">Levels</option><option value="depth">Depth</option>${ALL_LAYERS ? '<option value="all">All layers</option>' : ''}<option value="none">None</option></select></div>
          <div data-cm="level" hidden><div class="pqp-row"><span>Level <b data-v="levelPct">0</b>%</span>
            <input type="range" data-k="level" min="0" max="100" step="1" value="0" aria-label="Level, percent of the water column from the surface"></div>
            <div class="pqp-note" data-v="levelTxt"></div></div>
          <div data-cm="depth" hidden><div class="pqp-row"><span>Depth <b data-v="depthTxt">100</b> m</span>
            <input type="range" data-k="depth" min="0" max="3000" step="5" value="100" aria-label="Depth of the level plane, meters below mean sea level"></div></div>
          ${HAS_CURTAINS ? `<div class="pqp-row"><span>Curtain</span><select data-k="curtainMode">
            <option value="off">Off</option>${Object.entries(CURTAIN_SET).map(([k, c]) => `<option value="${k}">${c.name}</option>`).join('')}</select></div>` : ''}
          <div class="pqp-row"><span>Seabed</span><select data-k="bed">
            ${HAS.dem ? '<option value="dem">Survey</option>' : ''}<option value="necofs">Model</option>
            ${HAS.dem ? '<option value="both">Both</option>' : ''}<option value="none">None</option></select></div>
          <div class="pqp-row pqp-checks"><label${HAS.tracks ? '' : ' hidden'}><input type="checkbox" data-k="tracers"${HAS.tracks ? ' checked' : ''}>Tracers</label>
            <label><input type="checkbox" data-k="edges" checked>Mesh</label>
            <label data-trk hidden><input type="checkbox" data-k="secLine" checked>Section line</label></div>
          <p class="pqp-sent" data-sl hidden><label><input type="checkbox" data-k="lines"${state.lines ? ' checked' : ''}>Streamlines</label>,
            colored by <select data-k="lineColor" aria-label="Streamline color"><option value="w">up or down</option><option value="speed">speed</option></select>
            <span data-sl-at>at <select data-k="lineDepth" aria-label="Streamline seed depth"><option value="all">all depths</option><option value="0">15% of depth</option><option value="1">50% of depth</option><option value="2">85% of depth</option></select></span><span data-sl-plane hidden></span></p>
          </div>
          ${EXAG_ROWS}
          <details class="pqp-adjust"${PANEL_LAYERS ? '' : ' open'}><summary>Adjust</summary>
            <div class="pqp-row" data-sl hidden><span>Line opacity</span>
              <input type="range" data-k="lineOpacity" min="0.05" max="1" step="0.05" value="${state.lineOpacity}" aria-label="Streamline opacity"></div>
            <div class="pqp-row"><span>Mesh opacity</span>
              <input type="range" data-k="meshOpacity" min="0.05" max="1" step="0.05" value="${MESH_OPACITY}" aria-label="Mesh opacity"></div>
            <div class="pqp-row"><span>Cell opacity</span>
              <input type="range" data-k="cellScale" min="0.2" max="1.5" step="0.05" value="1" aria-label="Model cell opacity, relative to the default"></div>
            ${HAS.dem ? `<div class="pqp-row"><span>Survey light</span>
              <input type="range" data-k="demLight" min="0.5" max="3" step="0.1" value="1" aria-label="Survey seabed lightness"></div>` : ''}
          </details>
          <div class="pqp-row pqp-acts">${MAST ? `<button class="pqp-btn" data-act="focus">Focus ${SPOT}</button>` : ''}
            <button class="pqp-btn" data-act="reset">Reset view</button></div>
        </div>
      </div>
      <div class="pqp-hud pqp-legend" data-collapsed="true">
        <div class="pqp-legbtns"><button class="pqp-btn pqp-legtoggle" aria-expanded="false">Legend</button>
          <button class="pqp-iconbtn pqp-info" data-act="about" aria-expanded="false" aria-label="About the 3D view" title="About the 3D view">
            <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><circle cx="8" cy="8" r="6.6" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M8 7.2v4.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="8" cy="4.8" r="0.9" fill="currentColor"/></svg></button></div>
        <div class="pqp-legbody">
          <div><span class="pqp-k"><b>Model (${MODEL})</b> speed, <span data-u>m/s</span> (log)</span>
            <div class="pqp-bar" data-bar="speed"></div>
            <div class="pqp-ticks" data-ticks="speed"><span>0.02</span><span>0.1</span><span>0.5</span><span>1</span><span>3.1</span></div></div>
          <div data-leg="beddiff" style="display:none"><span class="pqp-k"><b>Model bed minus survey</b>, m</span>
            <div class="pqp-bar" data-bar="beddiff"></div>
            <div class="pqp-ticks" data-ticks="beddiff"><span data-ms="-">-${BED_DIFF}</span><span data-ms="-">0</span><span data-ms="-">+${BED_DIFF}</span></div>
            <div class="pqp-ticks"><span>shallower</span><span>deeper</span></div></div>
          <div data-leg="lines" style="display:none"><span class="pqp-k"><b>Streamlines</b>, vertical velocity, mm/s</span>
            <div class="pqp-bar" data-bar="lines"></div>
            <div class="pqp-ticks" data-ticks="lines"><span data-ms="-">-1 down</span><span data-ms="-">-0.25</span><span data-ms="-">0</span><span data-ms="-">+0.25</span><span data-ms="-">+1 up</span></div></div>
          <div data-leg="meas"${PROFILES ? '' : ' hidden'}><span class="pqp-k"><b>Measured</b> speed, <span data-u>m/s</span></span>
            <div class="pqp-bar" data-bar="measured"></div>
            <div class="pqp-ticks" data-ticks="measured"><span>0</span><span>0.1</span><span>0.2</span><span>0.3</span><span>0.4</span><span>0.5+</span></div></div>
          ${LEVEL ? `<div data-leg="gauge"><span class="pqp-k"><b>Water level</b> at the gauge, drawn flat across the box:</span>
            <span class="pqp-k" data-gk="obs"><i class="pqp-sw" data-sw="obs"></i> observed</span>
            <span class="pqp-k" data-gk="pred"><i class="pqp-sw" data-sw="pred"></i> predicted (its waterline)</span></div>` : ''}
          <div data-leg="curtain" style="display:none"><span class="pqp-k"><b>Curtain</b>: <span data-v="curtainTxt"></span></span>
            <div class="pqp-bar" data-bar="curtain"></div>
            <div class="pqp-ticks" data-ticks="curtain"><span>-1.25</span><span>0</span><span>+1.25</span></div></div>
          <div data-leg="buoy"><span class="pqp-k">Profile arrows</span> <svg width="56" height="10" viewBox="0 0 64 10" style="vertical-align:middle">
            <path data-arrow d="M0 4 H50 V1 L64 5 L50 9 V6 H0 Z"/></svg> <span data-v="arrowscale"></span></div>
          <div data-diff style="display:none"><span class="pqp-k"><b>Model minus measured</b>, <span data-u>m/s</span></span>
            <div class="pqp-bar" data-bar="diff"></div>
            <div class="pqp-ticks" data-ticks="diff"><span>0</span><span>0.1</span><span>0.2</span><span>0.3+</span></div>
            <span class="pqp-k">${HAS.moor ? "Each bin drawn less the model's band holding its depth, at the element holding the mooring; the mooring's hourly mean at the model's hour."
                : METER ? "Each bin less the model layer holding its depth at the meter's element; the meter's hourly mean labeled at the model's hour."
                : 'Nearest model layer, buoy record within 5 min of the model hour.'}</span>
            <details class="pqp-more"${HAS.moor ? ' hidden' : ''}><summary>Difference by ${METER ? 'bin' : 'cell'}</summary>
              <table class="pqp-table"><thead><tr><th>${METER ? 'Bin' : 'Cell'}</th><th>Layer</th><th>|diff| <span data-u>m/s</span></th><th>Angle deg</th></tr></thead><tbody></tbody></table>
              <p>Angle: model direction minus measured, positive clockwise. Directions true.${METER ? '' : ' Flagged buoy records are excluded.'}</p></details></div>
        </div>
      </div>
      <div class="pqp-hud pqp-about" role="dialog" aria-modal="false" aria-label="About the 3D view" hidden>
        <div class="pqp-about-head"><b>About the 3D view</b><button class="pqp-btn" data-act="about-close">Close</button></div>
        <h5>Model cells</h5>
        <p>${place.aboutCells || `FVCOM GOM7 currents on the model's own triangles, colored by horizontal speed (log scale, cmocean
        tempo). ${ALL_LAYERS ? 'Levels: one sigma layer. Depth: a flat plane at a set depth. All layers: all 45.' : 'The surface layer.'}
        Hourly records.`}${docsLink('cells')}</p>
        <h5 data-sl hidden>Streamlines</h5>
        <p data-sl hidden>${place.aboutLines || ''}${docsLink('lines')}</p>
        ${MAST ? `<h5>Model profile</h5>
        <p>${place.aboutProfile || `NECOFS u, v at the Groton current meter (NOAA CO-OPS nl0101), every third of its 45 layers, on the teal
        scale.`}${docsLink('profile')}</p>` : ''}
        ${METER && METER.about ? `<h5>Measured</h5>
        <p>${METER.about}</p>` : ''}
        ${LEVEL && LEVEL.about ? `<h5>Water level</h5>
        <p>${LEVEL.about}</p>` : ''}
        ${HAS.moor && place.aboutMoorings ? `<h5>Moorings</h5>
        <p>${place.aboutMoorings}${docsLink('moorings')}</p>` : ''}
        ${HAS_CURTAINS ? `<h5>Curtains</h5>
        <p>A vertical slice of the model cells, colored by the current toward the flood, plus or minus 1.25 m/s.
        ${place.curtainNote || ''}${docsLink('curtains')}</p>` : ''}
        <h5>Seabed and heights</h5>
        <p>${place.aboutBed || `The model's own bed, in gray, relative to its mean sea level.`}${docsLink('bed')}</p>
        <h5>Exaggeration</h5>
        <p>Water and seabed at <span data-v="exag2">${EXAG}</span>x<span${HAS.dem ? '' : ' hidden'}>, ${LAND_WORD} at <span data-v="landx2">4</span>x</span>.${SHORE ? ` The scale
          eases from land's to the water's between ${-SHORE.top} and ${-SHORE.bottom} m below mean sea level, for everything drawn, so a waterline is
          at its true place on the shore.` : ''}
        ${place.boxNote || ''}${docsLink('exag')}</p>
      </div>
      <div class="pqp-hud pqp-tip" role="tooltip" hidden></div>
      <div class="pqp-hud pqp-credits">${place.credit || 'Currents model: NECOFS/UMASSD (FVCOM GOM7, UMass Dartmouth SMAST).'}</div>
      <div class="pqp-hud pqp-msg" hidden></div>`;
    el.appendChild(root);
    const $ = (s) => root.querySelector(s);
    const statusEl = $('.pqp-status');
    const msgEl = $('.pqp-msg');
    const panel = $('.pqp-panel');
    const toggleBtn = $('.pqp-toggle');
    const legend = $('.pqp-legend');

    const narrow = () => root.clientWidth <= 560;
    function setPanelOpen(open) {
        panel.hidden = !open;
        toggleBtn.setAttribute('aria-expanded', String(open));
    }
    setPanelOpen(false); // the panel and the legend start closed, so the scene has the box
    // On a narrow pane the controls and the legend share the space, so opening one closes the other.
    function setLegendOpen(open) {
        legend.dataset.collapsed = String(!open);
        $('.pqp-legtoggle').setAttribute('aria-expanded', String(open));
    }
    toggleBtn.addEventListener('click', () => {
        const open = panel.hidden;
        setPanelOpen(open);
        if (open && narrow()) setLegendOpen(false);
    });
    $('.pqp-legtoggle').addEventListener('click', () => {
        const open = legend.dataset.collapsed === 'true';
        setLegendOpen(open);
        if (open && narrow()) setPanelOpen(false);
    });

    function applyThemeCss() {
        const th = THEMES[state.light ? 'light' : 'dark'];
        for (const [k, v] of Object.entries(themeVars(th))) root.style.setProperty(k, v);
        const lut = th.ramp;
        const stops = [];
        const a = Math.log(SPEED_MIN), b = Math.log(SPEED_MAX);
        for (const r of lut) stops.push(`${rgbCss(r.slice(1))} ${(((Math.log(r[0]) - a) / (b - a)) * 100).toFixed(1)}%`);
        $('[data-bar="speed"]').style.background = `linear-gradient(90deg, ${stops.join(', ')})`;
        const ms = [];
        for (let i = 0; i <= 20; i++) ms.push(`${measuredColour(MEASURED_TOP * (i / 20), state.light)} ${i * 5}%`);
        $('[data-bar="measured"]').style.background = `linear-gradient(90deg, ${ms.join(', ')})`;
        $('[data-arrow]').setAttribute('fill', measuredColour(0.5, state.light));
        root.querySelectorAll('[data-sw]').forEach((x) => { x.style.background = x.dataset.sw === 'obs' ? th.arrow : th.ink; });
        if (BED_DIFF) {
            // Hard-edged classes: each class's color from its lower edge to its upper, across -BED_DIFF..+BED_DIFF.
            const bd = [], pct = (v) => ((v / BED_DIFF + 1) * 50).toFixed(2);
            for (let k = -3; k <= 3; k++) {
                const a = k === -3 ? -BED_DIFF : (k - 0.5) * BED_STEP, b = k === 3 ? BED_DIFF : (k + 0.5) * BED_STEP;
                const c = `rgb(${bedDiffColor(k * BED_STEP).join(',')})`;
                bd.push(`${c} ${pct(a)}%`, `${c} ${pct(b)}%`);
            }
            $('[data-bar="beddiff"]').style.background = `linear-gradient(90deg, ${bd.join(', ')})`;
        }
        // Tick positions: log axis for the model ramp, square-root axis for the measured one.
        const place = (sel, vals, pos) => {
            const box = $(sel);
            box.style.position = 'relative';
            box.style.height = '12px';
            box.querySelectorAll('span').forEach((s, i) => {
                s.style.position = 'absolute';
                s.style.left = `${(pos(vals[i]) * 100).toFixed(1)}%`;
                s.style.transform = i === 0 ? 'none' : i === vals.length - 1 ? 'translateX(-100%)' : 'translateX(-50%)';
            });
        };
        place('[data-ticks="speed"]', [0.02, 0.1, 0.5, 1, 3.1], (v) => (Math.log(v) - a) / (b - a));
        place('[data-ticks="measured"]', [0, 0.1, 0.2, 0.3, 0.4, 0.5], (v) => v / MEASURED_TOP);
        $('[data-bar="curtain"]').style.background = `linear-gradient(90deg, ${th.diverging.join(', ')})`;
        place('[data-ticks="curtain"]', [-0.8, 0, 0.8], (v) => (v + CURTAIN_MAX) / (2 * CURTAIN_MAX));
        $('[data-bar="lines"]').style.background = `linear-gradient(90deg, ${th.diverging.join(', ')})`;
        place('[data-ticks="lines"]', [-1, -0.25, 0, 0.25, 1], (v) => (Math.sign(v) * Math.sqrt(Math.abs(v)) + 1) / 2);
        $('[data-bar="diff"]').style.background = `linear-gradient(90deg, ${(state.light ? DIFF_LIGHT : DIFF_DARK).join(', ')})`;
        place('[data-ticks="diff"]', [0, 0.1, 0.2, 0.3], (v) => v / DIFF_TOP);
    }
    applyThemeCss();
    // Speeds in the page's unit (setUnits): the legend's words, its tick labels and the difference table. The scales
    // themselves stay where they are in m/s; only their labels change.
    const UNITS = { ms: { f: 1, label: 'm/s' }, kt: { f: 1.943844, label: 'kt' }, mph: { f: 2.236936, label: 'mph' } };
    let unit = 'ms';
    const unitOf = () => UNITS[unit];
    function applyUnits() {
        const u = unitOf();
        root.querySelectorAll('[data-u]').forEach((s) => { s.textContent = u.label; });
        root.querySelectorAll('[data-ticks] span').forEach((s) => {
            if (!s.dataset.ms) s.dataset.ms = s.textContent; // the m/s label, kept to convert from
            const m = s.dataset.ms.match(/^([+-]?)([\d.]+)(\+?)$/);
            if (!m) return;
            const v = Number(m[2]) * u.f;
            s.textContent = `${m[1]}${v === 0 ? '0' : Number(v.toPrecision(2))}${m[3]}`;
        });
        $('[data-v="arrowscale"]').textContent = `${Number((0.5 * u.f).toPrecision(2))} ${u.label} = ${(0.5 * ARROW_M).toLocaleString('en-US')} m on the ground`;
        const cu = CURTAIN_SET[state.curtainAz];
        if (cu) $('[data-v="curtainTxt"]').textContent = cu.section
            ? `${cu.name}, current along the section, ${u.label}; blue ${cu.neg} (${cu.negTo}), brown ${cu.pos} (${cu.posTo})`
            : `${cu.name}, current toward ${cu.comp} deg, ${u.label}; `
                + `blue ${cu.neg} (toward ${(cu.comp + 180) % 360} deg), brown ${cu.pos} (toward ${cu.comp} deg)`;
    }
    applyUnits();

    // Scene objects, filled in by init().
    let THREE = null, renderer = null, scene = null, camera = null, nav = null, world = null;
    let raf = 0, needsRender = true, ro = null;
    let mesh = null, nec = null, dem = null, trk = null, buoy = null, profile = null;
    let sl = null, sortTimer = 0; // streamlines' index (setupLines); the volume's pending re-sort
    let linesSrc = null, linesLoading = false; // streamlines' files ([w, siglay] URLs), fetched when first drawn
    const STILL = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    const objs = {};
    const disposables = [];
    const track = (o) => { disposables.push(o); return o; };

    function showMsg(text) {
        msgEl.hidden = !text;
        msgEl.textContent = text || '';
    }
    showMsg('Loading 3D view');

    // ---- controls wiring ----
    root.querySelectorAll('[data-k]').forEach((inp) => {
        const k = inp.dataset.k;
        const ev = inp.type === 'range' ? 'input' : 'change';
        inp.addEventListener(ev, () => {
            if (inp.type === 'checkbox') state[k] = inp.checked;
            else if (inp.type === 'range') state[k] = Number(inp.value);
            else state[k] = isNaN(Number(inp.value)) ? inp.value : Number(inp.value);
            onControl(k);
            if (onChange) onChange();
        });
    });
    // The panel's choices and the camera, for a shared link (getState / setState).
    const PANEL_KEYS = [...(LEVEL ? ['gauge'] : []), ...(HAS.dem ? ['land'] : []), 'profiles', 'cells', 'level', 'depth', 'curtainMode', 'bed', 'tracers', 'edges', 'exag', 'lines', 'lineColor', 'lineDepth', 'lineOpacity', 'meshOpacity', 'secLine', 'cellScale', 'demLight'];
    let pendingCam = null; // a camera asked for before the scene exists
    let camMoved = false; // the camera is in a link only once moved from the default (orbit, Focus buoy, a link)
    function applyCam(c) {
        camMoved = true;
        nav.setLookAt([c[0], c[1], c[2]], [c[3], c[4], c[5]]);
        needsRender = true;
    }
    root.querySelector('[data-act="reset"]').addEventListener('click', () => { resetView(); camMoved = false; if (onChange) onChange(); });
    root.querySelector('[data-act="focus"]')?.addEventListener('click', () => { if (state.ready) { focusBuoy(); camMoved = true; if (onChange) onChange(); } });
    // The notes on each layer, in one panel over the scene (the (i) beside Legend opens it; Close or Escape shuts it).
    const about = $('.pqp-about'), aboutBtn = $('[data-act="about"]');
    const setAbout = (open) => { about.hidden = !open; aboutBtn.setAttribute('aria-expanded', String(open)); };
    aboutBtn.addEventListener('click', () => setAbout(about.hidden));
    $('[data-act="about-close"]').addEventListener('click', () => { setAbout(false); aboutBtn.focus(); });
    about.addEventListener('keydown', (e) => { if (e.key === 'Escape') { setAbout(false); aboutBtn.focus(); } });

    function onControl(k) {
        // Combined choices: one menu each for the buoy's profiles and the curtain.
        if (k === 'profiles') {
            const p = state.profiles;
            [state.showMeas, state.showModel, state.showDiff] = [p === 'both' || p === 'meas', p === 'both' || p === 'model', p === 'diff'];
            k = 'showMeas';
        } else if (k === 'curtainMode') {
            const turned = state.curtainMode !== 'off' && state.curtainMode !== state.curtainAz;
            state.curtain = state.curtainMode !== 'off';
            if (state.curtain) state.curtainAz = state.curtainMode;
            k = turned ? 'curtainAz' : 'curtain';
        }
        $('[data-v="exag"]').textContent = String(state.exag);
        $('[data-v="exag2"]').textContent = String(state.exag);
        $('[data-v="exagTop"]').textContent = String(state.exag);
        const landx = String(+landExag().toFixed(1));
        const landIn = root.querySelector('[data-k="land"]');
        if (landIn) {
            landIn.min = String(Math.min(1, state.exag * LAND_RELIEF));
            landIn.max = String(state.exag);
            landIn.value = String(landExag());
            $('[data-v="land"]').textContent = landx;
        }
        $('[data-v="landTop"]').textContent = landx;
        $('[data-v="landx2"]').textContent = landx;
        root.querySelectorAll('[data-leg="curtain"]').forEach((x) => { x.style.display = state.curtain ? '' : 'none'; });
        applyUnits(); // the curtain's line of text names its bearing
        root.querySelectorAll('[data-leg="buoy"]').forEach((x) => {
            x.style.display = (state.buoy && state.showModel) || (HAS.moor && state.profiles !== 'none') ? '' : 'none';
        });
        cellModeText();
        root.querySelectorAll('[data-leg="beddiff"]').forEach((x) => { x.style.display = BED_DIFF && state.bed === 'both' ? '' : 'none'; });
        root.querySelectorAll('[data-leg="lines"]').forEach((x) => { x.style.display = sl && state.lines && state.lineColor === 'w' ? '' : 'none'; });
        if (!state.ready) return;
        if (k === 'exag') {
            // The orbit point stays on the water or bed it was at: eye and point move with the new exaggeration.
            const prev = world.scale.y;
            world.scale.y = state.exag;
            nav.rescaleVertical(prev, state.exag, nav.getTarget().y);
            updateLand();
            if (objs.dem && objs.dem.visible) demNormals();
            updateBuoy();
            sortVolume();
        }
        else if (k === 'cells' || k === 'layer' || k === 'level' || k === 'depth' || k === 'cellOpacity' || k === 'cellScale' || k === 'edges') updateCells();
        else if (k === 'demLight') { if (objs.dem) demColours(); }
        else if (k === 'curtain' || k === 'curtainAz') { if (k === 'curtainAz') buildCurtainCrossings(); updateCurtain(); }
        else if (k === 'bed') updateBeds();
        else if (k === 'gauge') updateLevel();
        else if (k === 'land') updateLand();
        else if (k === 'tracers' || k === 'trailH') updateTracks();
        else if (k === 'lines' || k === 'lineColor' || k === 'lineDepth') updateLines();
        else if (k === 'lineOpacity') { for (const o of [objs.lines, objs.linesOld]) if (o) lineUniforms(o.material); }
        else if (k === 'meshOpacity') edgeOpacity();
        else if (k === 'secLine') { for (const o of [objs.secLine, objs.secEnds]) if (o) o.visible = state.secLine; }
        else if (k === 'buoy' || k === 'buoyDeep') updateBuoy();
        else if (k === 'showMeas' || k === 'showModel' || k === 'showDiff') applyTime();
        if (k === 'edges') { updateCurtain(); updateBeds(); } // the bed's mesh lines as well as the cells'
        if ((k === 'cells' || k === 'level' || k === 'depth') && state.lines && sl) linesSoon();
        needsRender = true;
    }
    onControl('');

    // ---- init ----
    (async () => {
        try {
            const none = Promise.resolve(null);
            const [lib, meshJ, demJ, buoyJ, trkJ] = await Promise.all([
                loadThree(),
                getJson(joinUrl(dataBase, 'mesh.json')),
                HAS.dem ? getJson(joinUrl(demBase, 'dem.json')) : none,
                buoyIn ? Promise.resolve(buoyIn) : HAS.meas ? getJson(joinUrl(dataBase, 'buoy.json')) : none,
                HAS.tracks ? getJson(joinUrl(dataBase, 'tracks.json')) : none,
            ]);
            if (state.disposed) return;
            const f = meshJ.files;
            linesSrc = f.w && f.siglay ? [joinUrl(dataBase, f.w), joinUrl(dataBase, f.siglay)] : null;
            const linesNow = !!linesSrc && state.lines; // otherwise fetched when Streamlines is first turned on
            // A rolling window carries every hour in one file and the model's profile at the buoy within it; a fixed
            // window has a file per field and its own profile.json.
            const [nodesB, triB, fields, profJ, demB, trkB, sigB, wD, layB] = await Promise.all([
                getBin(joinUrl(dataBase, f.nodes)), getBin(joinUrl(dataBase, f.tri)),
                f.window ? getWindow(joinUrl(dataBase, f.window))
                    : Promise.all([getBin(joinUrl(dataBase, f.zeta)), getBin(joinUrl(dataBase, f.u)), getBin(joinUrl(dataBase, f.v))])
                        .then(([z, u, v]) => ({ zeta: new Int16Array(z), u: new Int16Array(u), v: new Int16Array(v) })),
                f.window ? Promise.resolve(null) : getJson(joinUrl(dataBase, 'profile.json')),
                HAS.dem ? getBin(joinUrl(demBase, 'dem.bin')) : none, HAS.tracks ? getBin(joinUrl(dataBase, 'tracks.f32')) : none,
                f.siglev ? getBin(joinUrl(dataBase, f.siglev)) : Promise.resolve(null),
                // Streamlines' data; without them the pane draws none (and says nothing).
                linesNow ? getWBin(linesSrc[0]).catch(() => null) : none,
                linesNow ? getBin(linesSrc[1]).catch(() => null) : none,
            ]);
            const secF = f.section && meshJ.section ? await getWindow(joinUrl(dataBase, f.section)) : null;
            if (state.disposed) return;
            THREE = lib.THREE;
            setupData(meshJ, nodesB, triB, fields, sigB, demJ, demB, buoyJ, trkJ, trkB);
            const dIn = root.querySelector('[data-k="depth"]');
            if (dIn) {
                let hm = 0;
                for (let i = 0; i < mesh.N; i++) hm = Math.max(hm, mesh.h[i]);
                dIn.max = String(Math.max(50, Math.ceil(hm / 50) * 50));
                state.depth = Math.min(state.depth, Number(dIn.max));
                dIn.value = String(state.depth);
            }
            setupLines(wD, layB);
            if (linesNow && !sl) linesSrc = null; // asked for and missing: no Streamlines, as before
            if (sl || linesSrc) root.querySelectorAll('[data-sl]').forEach((x) => { x.hidden = false; });
            if (secF) setupSection(meshJ, secF);
            profile = profJ || windowProfile(meshJ);
            setupScene(lib);
            setupMoorings();
            state.ready = true;
            showMsg('');
            onControl('');
            updateCells(); updateCurtain(); updateBeds(); updateTracks(); updateBuoy();
            applyTime();
            updateLines();
            loop();
            if (onReady) onReady({ t0: mesh.times[0], t1: mesh.times[mesh.times.length - 1] });
        } catch (err) {
            console.error(err);
            showMsg(`The 3D view could not load: ${err.message || err}`);
        }
    })();

    // ---- data ----
    function setupData(meshJ, nodesB, triB, fields, sigB, demJ, demB, buoyJ, trkJ, trkB) {
        const nd = new Float32Array(nodesB);
        const N = meshJ.nodes, E = meshJ.elements, L = meshJ.layers, T = meshJ.times.length;
        const ex = new Float32Array(N), ny = new Float32Array(N), h = new Float32Array(N);
        for (let i = 0; i < N; i++) { ex[i] = nd[3 * i]; ny[i] = nd[3 * i + 1]; h[i] = nd[3 * i + 2]; }
        let siglev, sigArr = null;
        if (meshJ.sigma_uniform) {
            const s = meshJ.siglev;
            siglev = (k) => s[k];
        } else {
            const s = new Float32Array(sigB);
            sigArr = s;
            siglev = (k, i) => s[k * N + i];
        }
        // quads (DOPPIO, ROMS): the file gives each cell's corners its own depth h at the cell's center (rho point).
        // The model's bed is continuous: between centers ROMS takes means of the neighbors' depths, and the corners
        // here are its psi points (the means of the four surrounding centers). So each corner takes the mean depth of
        // the water cells around it (and the mean of their s-levels), and the bed is drawn through the centers too
        // (bedFacets): four triangles per cell, the center at the cell's own depth.
        let hCell = null;
        if (QUADS) {
            const C = N >> 2;
            hCell = new Float32Array(C);
            for (let c = 0; c < C; c++) hCell[c] = h[4 * c];
            const at = new Map(), grp = new Int32Array(N);
            for (let i = 0; i < N; i++) {
                const k = `${Math.round(ex[i])},${Math.round(ny[i])}`;
                let g = at.get(k);
                if (g === undefined) { g = at.size; at.set(k, g); }
                grp[i] = g;
            }
            const G = at.size, cnt = new Float32Array(G), sh = new Float64Array(G);
            const Lv = sigArr ? sigArr.length / N : 0, ss = new Float64Array(G * Lv);
            for (let i = 0; i < N; i++) {
                const g = grp[i];
                cnt[g]++; sh[g] += h[i];
                for (let k = 0; k < Lv; k++) ss[g * Lv + k] += sigArr[k * N + i];
            }
            for (let i = 0; i < N; i++) {
                const g = grp[i];
                h[i] = sh[g] / cnt[g];
                for (let k = 0; k < Lv; k++) sigArr[k * N + i] = ss[g * Lv + k] / cnt[g];
            }
        }
        mesh = {
            N, E, L, T, ex, ny, h, hCell, siglev, uniform: meshJ.sigma_uniform, levels: meshJ.siglev,
            tri: new Uint16Array(triB), zeta: fields.zeta, u: fields.u, v: fields.v,
            times: meshJ.times, stats: meshJ.stats,
            // The model layer at each drawn band's top, and the model's layer count (the shelf boxes' mesh.json).
            layerIndex: meshJ.layer_index || null, modelLayers: meshJ.model_layers || 0,
            // Layer-centre sigma for the profile (uniform here; otherwise the mid-level of node 0's column).
            siglay: meshJ.siglay || Array.from({ length: L }, (_, k) => 0.5 * (siglev(k, 0) + siglev(k + 1, 0))),
        };
        // Horizontal speed per element-layer-record, mm/s, from u and v.
        mesh.speed = new Uint16Array(mesh.u.length);
        for (let i = 0; i < mesh.u.length; i++) mesh.speed[i] = Math.min(65535, Math.round(Math.hypot(mesh.u[i], mesh.v[i])));
        // Boundary edges of the displayed subset (sides are drawn only there).
        const cnt = new Map();
        const key = (a, b) => (a < b ? a * 65536 + b : b * 65536 + a);
        for (let e = 0; e < E; e++) for (let j = 0; j < 3; j++) {
            const k = key(mesh.tri[3 * e + j], mesh.tri[3 * e + (j + 1) % 3]);
            cnt.set(k, (cnt.get(k) || 0) + 1);
        }
        mesh.bEdges = [];
        mesh.edges = [];
        for (let e = 0; e < E; e++) for (let j = 0; j < 3; j++) {
            const a = mesh.tri[3 * e + j], b = mesh.tri[3 * e + (j + 1) % 3];
            if (cnt.get(key(a, b)) === 1) mesh.bEdges.push(e, a, b);
            if (QUADS ? cnt.get(key(a, b)) === 1 : a < b || cnt.get(key(a, b)) === 1) mesh.edges.push(a, b);
        }
        // Per element, the element across each edge (tri[j] to tri[j + 1]), or -1.
        const owner = new Map();
        mesh.nbr = new Int32Array(3 * E).fill(-1);
        for (let e = 0; e < E; e++) for (let j = 0; j < 3; j++) {
            const kk = key(mesh.tri[3 * e + j], mesh.tri[3 * e + (j + 1) % 3]);
            const o = owner.get(kk);
            if (o === undefined) owner.set(kk, 3 * e + j);
            else { mesh.nbr[3 * e + j] = Math.floor(o / 3); mesh.nbr[o] = e; }
        }
        // Element holding the buoy (0, 0), and its barycentric weights, for the surface there.
        for (let e = 0; e < E; e++) {
            const [a, b, c] = [mesh.tri[3 * e], mesh.tri[3 * e + 1], mesh.tri[3 * e + 2]];
            const d = (ny[b] - ny[c]) * (ex[a] - ex[c]) + (ex[c] - ex[b]) * (ny[a] - ny[c]);
            const w1 = ((ny[b] - ny[c]) * (0 - ex[c]) + (ex[c] - ex[b]) * (0 - ny[c])) / d;
            const w2 = ((ny[c] - ny[a]) * (0 - ex[c]) + (ex[a] - ex[c]) * (0 - ny[c])) / d;
            const w3 = 1 - w1 - w2;
            if (w1 >= 0 && w2 >= 0 && w3 >= 0) { mesh.buoyEl = { nodes: [a, b, c], w: [w1, w2, w3] }; break; }
        }
        nec = { rec: -1, zl: null };

        // The subset's extent (east and north metres), for the view and the north label.
        mesh.box = { x0: Math.min(...ex), x1: Math.max(...ex), y0: Math.min(...ny), y1: Math.max(...ny) };
        if (HAS.dem) {
            dem = { meta: demJ, z: new Int16Array(demB) };
            // Displayed heights (m MSL, before the scene exaggeration): land above LAND_KNEE at its own scale.
            dem.zs = new Float32Array(dem.z.length);
            dem.ratio = landRatio();
            for (let i = 0; i < dem.z.length; i++) dem.zs[i] = drawnZ(dem.z[i] * demJ.scale);
        }
        buoy = { ...(buoyJ || { t: [], spd_cm_s: [], dir_deg_toward_true: [], flag: [] }), rec: -1 };
        trk = HAS.tracks ? { meta: trkJ, data: new Float32Array(trkB), rec: -1 } : null;
    }

    // The model's profile at the buoy, from a rolling window: u and v at every layer of the element holding the
    // buoy, each hour (profile.json's shape).
    function windowProfile(meshJ) {
        const el = meshJ.buoy_element, { L, E, T } = mesh;
        const at = (a, r) => Array.from({ length: L }, (_, k) => a[(r * L + k) * E + el]);
        return {
            element: el, element_id: meshJ.buoy_element_id, centroid_en_m: meshJ.buoy_element_centroid_en_m, times: meshJ.times,
            u_mm_s: Array.from({ length: T }, (_, r) => at(mesh.u, r)), v_mm_s: Array.from({ length: T }, (_, r) => at(mesh.v, r)),
        };
    }

    // Land's exaggeration (never more than the water's), and that over the water's.
    function landExag() { return state.land > 0 ? Math.min(state.land, state.exag) : state.exag * LAND_RELIEF; }
    function landRatio() { return landExag() / state.exag; }
    // The height drawn for an elevation z (m MSL), before the scene's exaggeration: land above LAND_KNEE at its own
    // scale; with SHORE, land's scale above SHORE.top, its slope easing linearly to the water's at SHORE.bottom.
    // Increasing everywhere, so surfaces drawn through it meet where the true ones do.
    function drawnZ(z, r = landRatio()) {
        if (!SHORE) return z > LAND_KNEE ? LAND_KNEE + (z - LAND_KNEE) * r : z;
        const d = SHORE.top - z, w = SHORE.top - SHORE.bottom;
        if (d <= 0) return z * r;
        const e = Math.min(d, w);
        return SHORE.top * r - r * e - ((1 - r) * e * e) / (2 * w) - (d - e);
    }
    // Redraw what stands on the survey once land's share of the exaggeration has changed.
    function updateLand() {
        if (!dem || !objs.dem || dem.ratio === landRatio()) return;
        const r = (dem.ratio = landRatio()), g = objs.dem.geometry, p = g.getAttribute('position'), sc = dem.meta.scale;
        for (let i = 0; i < dem.z.length; i++) {
            const z = dem.z[i] * sc;
            if (SHORE || z > LAND_KNEE) p.array[3 * i + 1] = dem.zs[i] = drawnZ(z, r);
        }
        p.needsUpdate = true;
        g.computeBoundingSphere(); // the pivot pick's ray cast and the frustum test use it
        dem.normalsFor = -1;
        if (objs.dem.visible) demNormals();
        if (objs.secLine) buildSecLine();
        updateLevel();
        if (SHORE) { nbedHeights(); updateCells(); updateBuoy(); } // the model's water follows the same scale
        needsRender = true;
    }

    // The model's surface at record r, as a function of the node (m, the model's mean sea level). Held for the hour;
    // with a tide gauge (place.level), at the time shown: a cubic through the four hourly records around it (a line
    // through two at the window's ends; the record itself where the next hour is missing).
    function surfaceAt(r) {
        const { N, T, times, zeta } = mesh;
        const z = (q, i) => zeta[q * N + i] / 1000;
        const f = LEVEL && state.t != null ? (state.t - times[r]) / 3600 : 0;
        const next = (q) => q >= 0 && q + 1 < T && times[q + 1] - times[q] === 3600;
        if (!(f > 0 && f < 1) || !next(r)) return (i) => z(r, i);
        if (!next(r - 1) || !next(r + 1)) return (i) => (1 - f) * z(r, i) + f * z(r + 1, i);
        const w = [-f * (f - 1) * (f - 2) / 6, (f + 1) * (f - 1) * (f - 2) / 2, -(f + 1) * f * (f - 2) / 2, (f + 1) * f * (f - 1) / 6];
        return (i) => w[0] * z(r - 1, i) + w[1] * z(r, i) + w[2] * z(r + 1, i) + w[3] * z(r + 2, i);
    }

    // Node elevation of sigma level k at record r: siglev * (h + zeta) + zeta.
    function levelZ(r) {
        const { N, L, h, siglev } = mesh, surf = surfaceAt(r);
        const zs = Float64Array.from({ length: N }, (_, i) => surf(i));
        const zl = new Float32Array((L + 1) * N);
        for (let k = 0; k <= L; k++) for (let i = 0; i < N; i++) {
            const z = zs[i];
            zl[k * N + i] = siglev(k, i) * (h[i] + z) + z;
        }
        return zl;
    }

    // ---- scene ----
    function setupScene(lib) {
        renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'high-performance' });
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        root.insertBefore(renderer.domElement, root.firstChild);
        renderer.domElement.setAttribute('aria-label', place.aria || '3D view of model currents in the eastern end of Long Island Sound');
        scene = new THREE.Scene();
        camera = new THREE.PerspectiveCamera(40, 1, 20, VIEW.far);
        // Orbit only (fly mode would take a public page under the water); pans along the ground, as before. The keyboard
        // moves the camera only while the view has focus (a click, a tap or Tab), so the arrows still scroll the page.
        // Zoom stops at 400 m rather than carrying the orbit point on through the water (infinityDolly). A double-click
        // or double-tap on the water's surface or the bed turns the view about that point (vantagekit's pivot pick; the
        // ray cast meets the meshes as drawn, exaggerated); no ring marks the point.
        nav = lib.createVantage({
            THREE, CameraControls: lib.CameraControls, camera, dom: renderer.domElement,
            metersPerUnit: 1, exaggeration: () => state.exag, modes: ['orbit'], mouse: 'rotate-left', pan: 'ground',
            keys: 'focus', maxPolarAngle: Math.PI * 0.495, minDistance: 400, maxDistance: VIEW.far / 2,
            infinityDolly: false,
            pivotPick: { objects: () => [objs.cells, objs.nbed, objs.dem].filter((o) => o && o.visible) },
            ...(touchScroll ? { touches: { one: lib.CameraControls.ACTION.NONE, two: lib.CameraControls.ACTION.TOUCH_DOLLY_ROTATE } } : {}),
        });
        if (touchScroll) wireTouchScroll(renderer.domElement);
        // Moved by the viewer (not by Reset or Focus): a drag or pinch, a key on the focused view, or the gamepad.
        nav.controls.addEventListener('controlstart', () => { camMoved = true; });
        renderer.domElement.addEventListener('keydown', () => { camMoved = true; });
        nav.addEventListener('input', (e) => { if (e.detail && e.detail.kind === 'gamepad') camMoved = true; });
        // The focus ring for Tab only: a click or tap focuses the view too, from vantagekit's pointerdown handler.
        const cv = renderer.domElement;
        let byPointer = false;
        cv.addEventListener('pointerdown', () => { byPointer = true; }, { capture: true });
        cv.addEventListener('focus', () => { cv.classList.toggle('pqp-pointer-focus', byPointer); byPointer = false; });
        cv.addEventListener('blur', () => { cv.classList.remove('pqp-pointer-focus'); });
        nav.addEventListener('move', () => { needsRender = true; scheduleSort(); if (onChange) onChange(); });
        world = new THREE.Group();
        world.scale.y = state.exag;
        scene.add(world);
        const hemi = new THREE.HemisphereLight(0xffffff, 0x404040, 1.6);
        const sun = new THREE.DirectionalLight(0xffffff, 1.6);
        sun.position.set(-0.6, 1.0, -0.4);
        scene.add(hemi, sun);
        objs.hemi = hemi; objs.sun = sun;

        if (HAS.dem) buildDem();
        buildNecofsBed();
        buildCurtainCrossings();
        if (HAS.tracks) buildSecLines();
        buildBuoy();
        applyThemeScene();
        resize();
        ro = new ResizeObserver(() => { resize(); });
        ro.observe(root);
        resetView();
        nav.saveHome(); // the gamepad's A button returns here
        if (pendingCam) { applyCam(pendingCam); pendingCam = null; }
        buildSecLine();
        if (onTrackEdit) wireTrackDrag();
    }

    // ---- section line (setTrack): a line over the survey seabed, lifted TRACK_LIFT m, with the same line on the
    // surface and a post at each end, drawn over the cells. Colored as the section plot's survey line.
    let secLine = null;
    const TRACK_LIFT = 4;
    function demAt(e, n) {
        const m = dem.meta;
        const x = ((e - m.x0) / (m.x1 - m.x0)) * (m.nx - 1), y = ((n - m.y0) / (m.y1 - m.y0)) * (m.ny - 1);
        if (!(x >= 0 && y >= 0 && x <= m.nx - 1 && y <= m.ny - 1)) return NaN;
        const i = Math.min(m.nx - 2, Math.floor(x)), j = Math.min(m.ny - 2, Math.floor(y)), tx = x - i, ty = y - j;
        const at = (a, c) => (dem.z[c * m.nx + a] === -32768 ? NaN : dem.zs[c * m.nx + a]);
        return (1 - ty) * ((1 - tx) * at(i, j) + tx * at(i + 1, j)) + ty * ((1 - tx) * at(i, j + 1) + tx * at(i + 1, j + 1));
    }
    function buildSecLine() {
        if (objs.secLine) { world.remove(objs.secLine); objs.secLine.geometry.dispose(); objs.secLine.material.dispose(); objs.secLine = null; }
        if (objs.secEnds) {
            world.remove(objs.secEnds); objs.secEnds.geometry.dispose(); objs.secEnds.material.map.dispose(); objs.secEnds.material.dispose();
            objs.secEnds = null;
        }
        if (!secLine || !world || !dem || secLine.length < 2) { needsRender = true; return; }
        // Densified to about 150 m, the DEM's spacing, so the bed line follows the relief.
        const pts = [];
        for (let k = 0; k + 1 < secLine.length; k++) {
            const [e0, n0] = secLine[k], [e1, n1] = secLine[k + 1];
            const steps = Math.max(1, Math.ceil(Math.hypot(e1 - e0, n1 - n0) / 150));
            for (let q = 0; q <= steps; q++) if (q < steps || k + 2 === secLine.length) pts.push([e0 + ((e1 - e0) * q) / steps, n0 + ((n1 - n0) * q) / steps]);
        }
        const seg = [];
        const bed = pts.map(([e, n]) => [e, demAt(e, n) + TRACK_LIFT, n]);
        for (let k = 0; k + 1 < bed.length; k++) if (Number.isFinite(bed[k][1]) && Number.isFinite(bed[k + 1][1])) seg.push(bed[k], bed[k + 1]);
        const [a, z] = [pts[0], pts[pts.length - 1]];
        seg.push([a[0], TRACK_LIFT, a[1]], [z[0], TRACK_LIFT, z[1]]);
        for (const q of [bed[0], bed[bed.length - 1]]) if (Number.isFinite(q[1])) seg.push([q[0], q[1], q[2]], [q[0], TRACK_LIFT, q[2]]);
        const pos = new Float32Array(seg.length * 3);
        seg.forEach(([e, y, n], i) => { pos[3 * i] = e; pos[3 * i + 1] = y; pos[3 * i + 2] = -n; });
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        objs.secLine = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: state.light ? 0x1c2a48 : 0xf4f1e8, depthTest: false, transparent: true, opacity: 0.9 }));
        objs.secLine.renderOrder = 10;
        objs.secLine.visible = state.secLine;
        world.add(objs.secLine);
        // Grab handles at the surface line's ends, when the page lets the line be dragged.
        if (onTrackEdit && secLine.length === 2) {
            const eg = new THREE.BufferGeometry();
            eg.setAttribute('position', new THREE.BufferAttribute(new Float32Array([a[0], TRACK_LIFT, -a[1], z[0], TRACK_LIFT, -z[1]]), 3));
            objs.secEnds = new THREE.Points(eg, new THREE.PointsMaterial({
                size: 15, sizeAttenuation: false, map: endTexture(), transparent: true, alphaTest: 0.2, depthTest: false,
            }));
            objs.secEnds.renderOrder = 11;
            objs.secEnds.visible = state.secLine;
            world.add(objs.secEnds);
        }
        needsRender = true;
    }
    function endTexture() {
        const c = document.createElement('canvas');
        c.width = c.height = 64;
        const g = c.getContext('2d');
        g.beginPath(); g.arc(32, 32, 26, 0, 2 * Math.PI);
        g.fillStyle = state.light ? '#1c2a48' : '#f4f1e8'; g.fill();
        g.lineWidth = 8; g.strokeStyle = state.light ? '#ffffff' : '#1c2a48'; g.stroke();
        const t = new THREE.CanvasTexture(c);
        if (THREE.SRGBColorSpace) t.colorSpace = THREE.SRGBColorSpace;
        return t;
    }

    // ---- dragging the section line (opts.onTrackEdit): an end, or the middle to slide the line parallel to itself,
    // over the plane of its surface line, inside the survey grid. The press never reaches the camera's controls, so
    // a drag on the line doesn't orbit the view; a press anywhere else does as before.
    const TRACK_MIN = 2000; // m, the shortest line
    let drag = null;
    let drawMode = false; // drawTrack(true): the next drag draws a new line from the press to the release
    function trackEnds() {
        return [secLine[0], secLine[secLine.length - 1]];
    }
    /** The ends on screen (client px), null where behind the camera. */
    function trackScreen() {
        const r = renderer.domElement.getBoundingClientRect(), v = new THREE.Vector3();
        return trackEnds().map(([e, n]) => {
            v.set(e, TRACK_LIFT, -n);
            world.localToWorld(v).project(camera);
            return v.z > 1 ? null : [r.left + ((v.x + 1) / 2) * r.width, r.top + ((1 - v.y) / 2) * r.height];
        });
    }
    /** 0 or 1 for an end under the pointer, 2 for the line between them, else null. */
    function trackHit(ev) {
        if (!onTrackEdit || !secLine || secLine.length !== 2 || !state.secLine || !objs.secEnds || !camera) return null;
        const [p, q] = trackScreen(), R = ev.pointerType === 'touch' ? 24 : 12;
        const d = (s) => (s ? Math.hypot(ev.clientX - s[0], ev.clientY - s[1]) : Infinity);
        const dp = d(p), dq = d(q);
        if (Math.min(dp, dq) <= R) return dp <= dq ? 0 : 1;
        if (!p || !q) return null;
        const ux = q[0] - p[0], uy = q[1] - p[1], L2 = ux * ux + uy * uy;
        const t = L2 ? ((ev.clientX - p[0]) * ux + (ev.clientY - p[1]) * uy) / L2 : -1;
        return t > 0 && t < 1 && Math.hypot(ev.clientX - (p[0] + t * ux), ev.clientY - (p[1] + t * uy)) <= 0.75 * R ? 2 : null;
    }
    /** The point under the pointer on the surface line's plane, [east, north] m, or null above the horizon. */
    function trackGround(ev) {
        const r = renderer.domElement.getBoundingClientRect();
        const ndc = new THREE.Vector2(((ev.clientX - r.left) / r.width) * 2 - 1, 1 - ((ev.clientY - r.top) / r.height) * 2);
        const rc = new THREE.Raycaster();
        rc.setFromCamera(ndc, camera);
        const y = world.localToWorld(new THREE.Vector3(0, TRACK_LIFT, 0)).y;
        const hit = rc.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), -y), new THREE.Vector3());
        if (!hit) return null;
        world.worldToLocal(hit);
        return [hit.x, -hit.z];
    }
    function wireTrackDrag() {
        const cv = renderer.domElement;
        const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
        root.addEventListener('pointerdown', (ev) => {
            if (ev.target !== cv) return;
            if (drag) { ev.stopPropagation(); ev.preventDefault(); return; } // a second finger: no pinch mid-drag
            if (ev.button > 0) return;
            if (drawMode && dem) {
                const g = trackGround(ev), m = dem.meta;
                if (!g || g[0] < m.x0 || g[0] > m.x1 || g[1] < m.y0 || g[1] > m.y1) return; // off the grid: the camera's
                ev.stopPropagation(); ev.preventDefault();
                drag = { h: 1, id: ev.pointerId, g, ends: [g, g.slice()], off: [0, 0], moved: false };
                cv.setPointerCapture(ev.pointerId);
                return;
            }
            const h = trackHit(ev), g = h === null ? null : trackGround(ev);
            if (!g) return;
            ev.stopPropagation(); ev.preventDefault();
            const ends = trackEnds().map((q) => q.slice());
            drag = { h, id: ev.pointerId, g, ends, off: h < 2 ? [ends[h][0] - g[0], ends[h][1] - g[1]] : [0, 0], moved: false };
            cv.setPointerCapture(ev.pointerId);
            cv.style.cursor = 'grabbing';
        }, { capture: true });
        root.addEventListener('pointermove', (ev) => {
            if (!drag) {
                if (ev.pointerType === 'mouse' && ev.target === cv && !ev.buttons) cv.style.cursor = drawMode ? 'crosshair' : trackHit(ev) === null ? '' : 'grab';
                return;
            }
            if (ev.pointerId !== drag.id) return;
            ev.stopPropagation();
            const g = trackGround(ev);
            if (!g || !dem) return;
            const m = dem.meta, ix = 0.01 * (m.x1 - m.x0), iy = 0.01 * (m.y1 - m.y0);
            const x0 = m.x0 + ix, x1 = m.x1 - ix, y0 = m.y0 + iy, y1 = m.y1 - iy;
            let [a, b] = drag.ends;
            if (drag.h === 2) {
                const de = clamp(g[0] - drag.g[0], x0 - Math.min(a[0], b[0]), x1 - Math.max(a[0], b[0]));
                const dn = clamp(g[1] - drag.g[1], y0 - Math.min(a[1], b[1]), y1 - Math.max(a[1], b[1]));
                [a, b] = [[a[0] + de, a[1] + dn], [b[0] + de, b[1] + dn]];
            } else {
                const p = [clamp(g[0] + drag.off[0], x0, x1), clamp(g[1] + drag.off[1], y0, y1)], o = drag.h === 0 ? b : a;
                if (Math.hypot(p[0] - o[0], p[1] - o[1]) < TRACK_MIN) return;
                if (drag.h === 0) a = p; else b = p;
            }
            secLine = [a, b];
            drag.moved = true;
            buildSecLine();
            onTrackEdit([a.slice(), b.slice()], false);
        }, { capture: true });
        const end = (ev) => {
            if (!drag || ev.pointerId !== drag.id) return;
            ev.stopPropagation();
            const moved = drag.moved;
            drag = null;
            cv.style.cursor = drawMode ? 'crosshair' : '';
            if (cv.hasPointerCapture(ev.pointerId)) cv.releasePointerCapture(ev.pointerId);
            if (moved) onTrackEdit(trackEnds().map((q) => q.slice()), true);
        };
        root.addEventListener('pointerup', end, { capture: true });
        root.addEventListener('pointercancel', end, { capture: true });
        // A double-click on the line is not the camera's pivot pick.
        root.addEventListener('dblclick', (ev) => { if (ev.target === cv && trackHit(ev) !== null) ev.stopPropagation(); }, { capture: true });
    }

    // touchScroll: the browser takes a one-finger vertical drag (the page scrolls); a one-finger drag that does not
    // scroll the page shows the hint for 1.5 s.
    function wireTouchScroll(cv) {
        cv.style.touchAction = 'pan-y';
        const hint = document.createElement('div');
        hint.className = 'pqp-touch-hint';
        hint.textContent = 'Two fingers to move the view';
        hint.hidden = true;
        root.appendChild(hint);
        const down = new Map();
        let timer = 0;
        cv.addEventListener('pointerdown', (ev) => { if (ev.pointerType === 'touch') down.set(ev.pointerId, [ev.clientX, ev.clientY]); });
        cv.addEventListener('pointermove', (ev) => {
            const p = down.get(ev.pointerId);
            if (!p || down.size !== 1 || Math.hypot(ev.clientX - p[0], ev.clientY - p[1]) < 12) return;
            down.delete(ev.pointerId);
            hint.hidden = false;
            clearTimeout(timer);
            timer = setTimeout(() => { hint.hidden = true; }, 1500);
        });
        for (const e of ['pointerup', 'pointercancel']) cv.addEventListener(e, (ev) => down.delete(ev.pointerId));
    }

    function resetView() {
        if (!camera) return;
        // From the place's bearing (from the box's middle) and height: for the eastern Sound, from the west-north-west
        // across the Race's line, so its curtain faces the camera; for the whole Sound, steeply from the south-south-east.
        // The distance: the place's, times VIEW.narrow on a narrow pane; or, with VIEW.fitAspect (the pane's width over
        // height at which the place's distance fits), farther on a narrower pane, up to VIEW.narrow times.
        // A station's meter or gauge with view.openOnMeter: the opening view is its own (focusBuoy).
        if (VIEW.openOnMeter && FOCUS) { focusBuoy(); return; }
        const b = mesh.box;
        const d = VIEW.fitAspect ? Math.min(VIEW.narrow, Math.max(1, VIEW.fitAspect / (camera.aspect || 1))) : narrow() ? VIEW.narrow : 1.0;
        const cx = VIEW.cx ?? (b.x0 + b.x1) / 2, cn = VIEW.cy ?? (b.y0 + b.y1) / 2, ty = VIEW.ty ?? -200;
        const az = (VIEW.bearing * Math.PI) / 180, horiz = VIEW.horiz * d;
        nav.setLookAt([cx + Math.sin(az) * horiz, (VIEW.ty ?? 0) + VIEW.height * d, -(cn + Math.cos(az) * horiz)], [cx, ty, -cn]);
        needsRender = true;
    }

    function resize() {
        if (!renderer) return;
        const w = Math.max(1, root.clientWidth), hh = Math.max(1, root.clientHeight);
        renderer.setSize(w, hh, false);
        camera.aspect = w / hh;
        camera.updateProjectionMatrix();
        needsRender = true;
    }

    let lastFrame = 0;
    function loop(now = performance.now()) {
        raf = requestAnimationFrame(loop);
        const dt = lastFrame ? (now - lastFrame) / 1000 : 0;
        lastFrame = now;
        const moved = nav.update(dt);
        if (!STILL) for (const o of [objs.lines, objs.linesOld]) if (o) { o.material.uniforms.uTime.value = (now / 1000) * SL_ANIM; needsRender = true; }
        fadeLines(now);
        if (moved || needsRender) {
            renderer.render(scene, camera);
            needsRender = false;
        }
    }

    // ---- DEM ----
    function buildDem() {
        const m = dem.meta, nx = m.nx, nyy = m.ny;
        const pos = new Float32Array(nx * nyy * 3);
        for (let j = 0; j < nyy; j++) {
            const yN = m.y0 + (m.y1 - m.y0) * (j / (nyy - 1));
            for (let i = 0; i < nx; i++) {
                const xE = m.x0 + (m.x1 - m.x0) * (i / (nx - 1));
                const p = (j * nx + i) * 3;
                pos[p] = xE; pos[p + 1] = dem.zs[j * nx + i]; pos[p + 2] = -yN;
            }
        }
        const idx = new Uint32Array((nx - 1) * (nyy - 1) * 6);
        let q = 0;
        for (let j = 0; j < nyy - 1; j++) for (let i = 0; i < nx - 1; i++) {
            const a = j * nx + i, b = a + 1, c = a + nx, d = c + 1;
            idx[q++] = a; idx[q++] = b; idx[q++] = c; idx[q++] = b; idx[q++] = d; idx[q++] = c;
        }
        const g = track(new THREE.BufferGeometry());
        g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(nx * nyy * 3), 3));
        g.setIndex(new THREE.BufferAttribute(idx, 1));
        // Normals in the exaggerated frame, recomputed when the exaggeration changes.
        // Both sides, as the model bed: seen from below (under the streamlines) it would otherwise vanish.
        const mat = track(new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide }));
        objs.dem = new THREE.Mesh(g, mat);
        world.add(objs.dem);
        dem.normalsFor = -1;
    }
    function demNormals() {
        // Lambert shading must see the exaggerated relief, so compute normals on scaled heights.
        if (dem.normalsFor === state.exag) return;
        const g = objs.dem.geometry, m = dem.meta, nx = m.nx, nyy = m.ny;
        const dx = (m.x1 - m.x0) / (nx - 1), dy = (m.y1 - m.y0) / (nyy - 1);
        const nrm = new Float32Array(nx * nyy * 3);
        const s = state.exag;
        // The mesh is scaled by s in y, so the normal in object space is (gx*s, 1, gz*s) before the
        // inverse-transpose; pass object-space normals that come out right after scaling.
        for (let j = 0; j < nyy; j++) for (let i = 0; i < nx; i++) {
            const z = (ii, jj) => dem.zs[Math.min(nyy - 1, Math.max(0, jj)) * nx + Math.min(nx - 1, Math.max(0, ii))];
            const gx = (z(i + 1, j) - z(i - 1, j)) / (2 * dx);
            const gn = (z(i, j + 1) - z(i, j - 1)) / (2 * dy);
            // world normal ~ (-gx*s, 1, gn*s); object normal n_o with n_w = S^-T n_o = (n_o.x, n_o.y/s, n_o.z)
            const p = (j * nx + i) * 3;
            nrm[p] = -gx * s; nrm[p + 1] = s; nrm[p + 2] = gn * s;
        }
        g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
        dem.normalsFor = state.exag;
    }
    // A seabed's color (sRGB 0 to 255) at a depth (m, positive down): the theme's sea stops, shallow to deep.
    function seaTone(th, depth) {
        const mix = (a, b, f) => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
        const d = Math.max(0, depth);
        const f = DEM_LOG ? Math.min(1, Math.log1p(d) / Math.log1p(DEM_DEPTH)) : Math.min(1, d / DEM_DEPTH);
        return f > 0.5 ? mix(th.sea[1], th.sea[0], (f - 0.5) * 2) : mix(th.sea[2], th.sea[1], f * 2);
    }
    function demColours() {
        const th = THEMES[state.light ? 'light' : 'dark'];
        const col = objs.dem.geometry.getAttribute('color');
        const z = dem.z, sc = dem.meta.scale;
        const mix = (a, b, f) => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
        const g = 1 / state.demLight; // Survey light: a gamma on the theme's shading (1 its own; above 1 lighter)
        for (let i = 0; i < z.length; i++) {
            const e = z[i] * sc;
            const c = e < 0 ? seaTone(th, -e) : mix(th.land[0], th.land[1], Math.min(1, e / 20));
            col.array[3 * i] = srgbToLinear(Math.pow(c[0] / 255, g));
            col.array[3 * i + 1] = srgbToLinear(Math.pow(c[1] / 255, g));
            col.array[3 * i + 2] = srgbToLinear(Math.pow(c[2] / 255, g));
        }
        col.needsUpdate = true;
    }

    // ---- NECOFS bed (static, faceted) ----
    // The bed's facets as [east, north, depth] x 3: the elements, or for quads four triangles per cell about its center.
    function bedFacets() {
        const { E, N, tri, ex, ny, h, hCell } = mesh;
        if (!QUADS) {
            const f = new Float32Array(E * 9);
            for (let e = 0; e < E; e++) for (let j = 0; j < 3; j++) {
                const i = tri[3 * e + j];
                f.set([ex[i], ny[i], h[i]], e * 9 + j * 3);
            }
            return f;
        }
        const C = N >> 2, f = new Float32Array(C * 4 * 9);
        for (let c = 0; c < C; c++) {
            const b = 4 * c, cx = (ex[b] + ex[b + 1] + ex[b + 2] + ex[b + 3]) / 4, cy = (ny[b] + ny[b + 1] + ny[b + 2] + ny[b + 3]) / 4;
            for (let j = 0; j < 4; j++) {
                const a = b + j, d = b + ((j + 1) & 3);
                f.set([cx, cy, hCell[c], ex[a], ny[a], h[a], ex[d], ny[d], h[d]], (4 * c + j) * 9);
            }
        }
        return f;
    }
    function buildNecofsBed() {
        const { ex, ny, h } = mesh;
        const F = (mesh.bedF = bedFacets()), nf = F.length / 9;
        const pos = new Float32Array(nf * 9);
        for (let q = 0; q < nf * 3; q++) pos.set([F[3 * q], -F[3 * q + 2], -F[3 * q + 1]], 3 * q);
        const g = track(new THREE.BufferGeometry());
        g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(nf * 9), 3));
        const mat = track(new THREE.MeshLambertMaterial({ flatShading: true, side: THREE.DoubleSide, vertexColors: true }));
        objs.nbed = new THREE.Mesh(g, mat);
        const ep = new Float32Array(mesh.edges.length * 3);
        mesh.edges.forEach((i, k) => ep.set([ex[i], -h[i], -ny[i]], k * 3));
        const eg = track(new THREE.BufferGeometry());
        eg.setAttribute('position', new THREE.BufferAttribute(ep, 3));
        objs.nbedEdges = new THREE.LineSegments(eg, track(new THREE.LineBasicMaterial({ transparent: true })));
        world.add(objs.nbed, objs.nbedEdges);
        if (SHORE) nbedHeights();
    }
    function nbedHeights() {
        if (!objs.nbed) return;
        const F = mesh.bedF, r = landRatio();
        const p = objs.nbed.geometry.getAttribute('position'), q = objs.nbedEdges.geometry.getAttribute('position');
        for (let i = 0; i < p.count; i++) p.array[3 * i + 1] = drawnZ(-F[3 * i + 2], r);
        mesh.edges.forEach((n, k) => { q.array[3 * k + 1] = drawnZ(-mesh.h[n], r); });
        for (const a of [p, q]) a.needsUpdate = true;
        for (const o of [objs.nbed, objs.nbedEdges]) o.geometry.computeBoundingSphere();
    }
    // The model bed is shaded (flat, per facet) and plain gray: the survey bed's tone at the facet's depth (seaTone), as
    // a gray of the same luminance, so both beds darken with depth alike and differ only in hue.
    function nbedColours() {
        if (!objs.nbed) return;
        const F = mesh.bedF, nf = F.length / 9;
        const th = THEMES[state.light ? 'light' : 'dark'];
        const col = objs.nbed.geometry.getAttribute('color');
        const diffOn = BED_DIFF && state.bed === 'both';
        const dz = diffOn ? demDepthAt() : null;
        for (let e = 0; e < nf; e++) {
            const d = (F[9 * e + 2] + F[9 * e + 5] + F[9 * e + 8]) / 3;
            const [r, g, b] = seaTone(th, d).map((x) => srgbToLinear(x / 255));
            const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            let c = [y, y, y];
            if (diffOn) {
                const s = dz(e);
                if (Number.isFinite(s)) c = bedDiffColor(d - s).map((x) => srgbToLinear(x / 255));
            }
            for (let j = 0; j < 3; j++) col.array.set(c, (e * 3 + j) * 3);
        }
        col.needsUpdate = true;
    }

    // The survey's depth (m, positive down) under each bed facet's centroid, bilinear in the DEM grid.
    function demDepthAt() {
        const m = dem.meta, F = mesh.bedF;
        const fx = (m.nx - 1) / (m.x1 - m.x0), fy = (m.ny - 1) / (m.y1 - m.y0);
        const at = (i, j) => { const v = dem.z[j * m.nx + i]; return v === -32768 ? NaN : v * m.scale; };
        return (e) => {
            const x = ((F[9 * e] + F[9 * e + 3] + F[9 * e + 6]) / 3 - m.x0) * fx, y = ((F[9 * e + 1] + F[9 * e + 4] + F[9 * e + 7]) / 3 - m.y0) * fy;
            if (x < 0 || y < 0 || x > m.nx - 1 || y > m.ny - 1) return NaN;
            const i = Math.min(m.nx - 2, Math.floor(x)), j = Math.min(m.ny - 2, Math.floor(y)), tx = x - i, ty = y - j;
            const z = (1 - ty) * ((1 - tx) * at(i, j) + tx * at(i + 1, j)) + ty * ((1 - tx) * at(i, j + 1) + tx * at(i + 1, j + 1));
            return -z;
        };
    }
    // Model bed minus survey (m) on the lab's delta ramp: seven flat classes of BED_STEP m, teal where the model's
    // bed is shallower (rock in the model only), plum where it is deeper (water in the model only), a pale butter
    // (navy at night) zero class within +-BED_STEP/2; the end classes hold everything beyond.
    function bedDiffColor(diff) {
        const k = Math.max(-3, Math.min(3, Math.round(diff / BED_STEP)));
        const hex = (state.light ? DELTA_LIGHT : DELTA_DARK)[k + 3];
        return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
    }

    function updateBeds() {
        if (!state.ready) return;
        if (BED_DIFF) nbedColours();
        const showDem = HAS.dem && (state.bed === 'dem' || state.bed === 'both');
        const showN = state.bed === 'necofs' || state.bed === 'both';
        if (objs.dem) objs.dem.visible = showDem;
        if (showDem) demNormals();
        objs.nbed.visible = showN;
        objs.nbedEdges.visible = showN && state.edges;
        needsRender = true;
    }

    // ---- NECOFS cells (prisms) ----
    function levelBand() {
        // The drawn band holding the Level slider's fraction of the water column, by its interfaces' mean sigma over
        // the nodes, so two views on different grids show the same part of the column.
        if (!mesh.sigMean) {
            mesh.sigMean = new Float64Array(mesh.L + 1);
            for (let k = 0; k <= mesh.L; k++) {
                let a = 0;
                for (let i = 0; i < mesh.N; i++) a += mesh.siglev(k, i);
                mesh.sigMean[k] = a / mesh.N;
            }
        }
        const f = -state.level / 100;
        for (let k = 0; k < mesh.L; k++) if (f >= mesh.sigMean[k + 1]) return k;
        return mesh.L - 1;
    }
    function cellModeText() {
        root.querySelectorAll('[data-cm]').forEach((x) => { x.hidden = x.dataset.cm !== state.cells; });
        const pct = $('[data-v="levelPct"]'), lt = $('[data-v="levelTxt"]'), dt = $('[data-v="depthTxt"]');
        if (pct) pct.textContent = String(state.level);
        if (dt) dt.textContent = String(state.depth);
        // Under Levels or Depth the streamlines follow the plane shown, so their seed depth has no say.
        const plane = linePlane();
        root.querySelectorAll('[data-sl-at]').forEach((x) => { x.hidden = !!plane; });
        root.querySelectorAll('[data-sl-plane]').forEach((x) => {
            x.hidden = !plane;
            x.textContent = plane === 'depth' ? 'on the depth plane shown' : 'on the level shown';
        });
        if (levelNoteEl && state.cells !== 'level') levelNoteEl.textContent = '';
        if (!lt || !mesh) return;
        const k = levelBand(), li = mesh.layerIndex, n = mesh.modelLayers || (li ? li[li.length - 1] + 1 : mesh.L);
        lt.textContent = li ? `${MODEL} layer ${li[k] + 1} of ${n} (band ${k + 1} of ${mesh.L})` : `${MODEL} layer ${k + 1} of ${n}`;
        if (levelNoteEl && state.cells === 'level') levelNoteEl.textContent = lt.textContent;
    }
    /** The plane the streamlines follow: 'level' or 'depth' with those cells, else '' (3D, from three seed depths). */
    function linePlane() { return state.cells === 'level' || state.cells === 'depth' ? state.cells : ''; }
    function cellLayers() {
        if (state.cells === 'level') return [levelBand()];
        if (state.cells === 'surface') return [0];
        if (state.cells === 'one') return [Math.min(mesh.L, state.layer) - 1];
        if (state.cells === 'all') return Array.from({ length: mesh.L }, (_, k) => k);
        return [];
    }
    function updateCells() {
        if (!state.ready) return;
        for (const k of ['cells', 'cellEdges']) if (objs[k]) {
            world.remove(objs[k]); objs[k].geometry.dispose(); objs[k].material.dispose(); objs[k] = null;
        }
        objs.vol = null;
        if (state.cells === 'volume') { if (nec.rec >= 0) buildVolume(); needsRender = true; return; }
        if (state.cells === 'depth') { if (nec.rec >= 0) buildDepth(); needsRender = true; return; }
        const layers = cellLayers();
        if (!layers.length || nec.rec < 0) { needsRender = true; return; }
        const { E, N, L, tri, ex, ny, speed } = mesh;
        const zl = nec.zl, r = nec.rec;
        const lut = THEMES[state.light ? 'light' : 'dark'].lut;
        const all = state.cells === 'all', ratio = landRatio();
        // Per layer: top face of every element; bottom face too unless all layers are drawn (then
        // the next layer's top face is that surface); vertical sides on the subset boundary only.
        const nb = mesh.bEdges.length / 3;
        // A translucent single layer draws its top face only, so the colour is not blended twice.
        const bottoms = !all && state.cellOpacity >= 0.99;
        const perLayer = E * 3 * (bottoms ? 2 : 1) + nb * 6;
        const nv = layers.length * perLayer + (all ? E * 3 : 0);
        const pos = new Float32Array(nv * 3), col = new Float32Array(nv * 3);
        let v = 0;
        const put = (i, k, c) => {
            pos[3 * v] = ex[i]; pos[3 * v + 1] = drawnZ(zl[k * N + i], ratio); pos[3 * v + 2] = -ny[i];
            col[3 * v] = lut[c]; col[3 * v + 1] = lut[c + 1]; col[3 * v + 2] = lut[c + 2];
            v++;
        };
        const cIdx = (e, k) => 3 * lutIndex(speed[(r * L + k) * E + e] / 1000);
        for (const k of layers) {
            for (let e = 0; e < E; e++) {
                const c = cIdx(e, k);
                const a = tri[3 * e], b = tri[3 * e + 1], d = tri[3 * e + 2];
                put(a, k, c); put(b, k, c); put(d, k, c);
                if (bottoms) { put(a, k + 1, c); put(d, k + 1, c); put(b, k + 1, c); }
            }
            for (let q = 0; q < nb; q++) {
                const e = mesh.bEdges[3 * q], a = mesh.bEdges[3 * q + 1], b = mesh.bEdges[3 * q + 2];
                const c = cIdx(e, k);
                put(a, k, c); put(a, k + 1, c); put(b, k, c);
                put(b, k, c); put(a, k + 1, c); put(b, k + 1, c);
            }
        }
        if (all) { // the bed face of the bottom layer
            const k = L - 1;
            for (let e = 0; e < E; e++) {
                const c = cIdx(e, k);
                const a = tri[3 * e], b = tri[3 * e + 1], d = tri[3 * e + 2];
                put(a, k + 1, c); put(d, k + 1, c); put(b, k + 1, c);
            }
        }
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        g.setAttribute('color', new THREE.BufferAttribute(col, 3));
        const op = Math.min(1, (all ? Math.min(0.5, state.cellOpacity * 0.12) : state.cellOpacity) * state.cellScale);
        const mat = new THREE.MeshBasicMaterial({
            vertexColors: true, side: THREE.DoubleSide, transparent: op < 1, opacity: op,
            depthWrite: !all && op >= 0.99, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
        });
        objs.cells = new THREE.Mesh(g, mat);
        objs.cells.renderOrder = 2;
        world.add(objs.cells);
        addCellEdges(layers[0], layers[layers.length - 1] + 1);
        needsRender = true;
    }
    function addCellEdges(kt, kb) {
        // Element edges on the top face of the top displayed layer and on the bottom face of the bottom one.
        if (state.edges) {
            const { N, ex, ny } = mesh, zl = nec.zl;
            const ed = mesh.edges, ep = new Float32Array(ed.length * 6), ratio = landRatio();
            let w = 0;
            for (const kk of [kt, kb]) for (const i of ed) {
                ep[w++] = ex[i]; ep[w++] = drawnZ(zl[kk * N + i], ratio); ep[w++] = -ny[i];
            }
            const eg = new THREE.BufferGeometry();
            eg.setAttribute('position', new THREE.BufferAttribute(ep, 3));
            const th = THEMES[state.light ? 'light' : 'dark'];
            objs.cellEdges = new THREE.LineSegments(eg, new THREE.LineBasicMaterial({
                color: new THREE.Color(...th.edge), transparent: true, opacity: edgeAlpha(th), depthWrite: false,
            }));
            objs.cellEdges.renderOrder = 3;
            world.add(objs.cellEdges);
        }
    }

    // ---- Depth (Model cells "Depth"): a level plane state.depth m below mean sea level ----
    // Each element whose column (its nodes' mean surface and bed) holds the plane is drawn flat at that depth, in the
    // color of the drawn band holding it there; nothing is interpolated. An element whose bed lies above the plane is
    // left out, so the plane ends at the model's seabed, not the survey's. Above the surface (a plane shallower than a
    // low water) the surface band's color.
    function buildDepth() {
        const { E, N, L, tri, ex, ny, speed } = mesh;
        const zl = nec.zl, r = nec.rec, z = -state.depth, y = drawnZ(z);
        const lut = THEMES[state.light ? 'light' : 'dark'].lut;
        const pos = [], col = [], edg = [];
        const at = (k, a, b, d) => (zl[k * N + a] + zl[k * N + b] + zl[k * N + d]) / 3;
        for (let e = 0; e < E; e++) {
            const a = tri[3 * e], b = tri[3 * e + 1], d = tri[3 * e + 2];
            if (z < at(L, a, b, d)) continue;
            let k = 0;
            while (k < L - 1 && z < at(k + 1, a, b, d)) k++;
            const c = 3 * lutIndex(speed[(r * L + k) * E + e] / 1000);
            for (const i of [a, b, d]) { pos.push(ex[i], y, -ny[i]); col.push(lut[c], lut[c + 1], lut[c + 2]); }
            if (state.edges) for (const [p, q] of [[a, b], [b, d], [d, a]]) {
                if (QUADS && Math.abs((p & 3) - (q & 3)) === 2) continue; // a DOPPIO cell's diagonal
                edg.push(ex[p], y, -ny[p], ex[q], y, -ny[q]);
            }
        }
        if (!pos.length) return;
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
        g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(col), 3));
        const op = Math.min(1, state.cellOpacity * state.cellScale);
        objs.cells = new THREE.Mesh(g, new THREE.MeshBasicMaterial({
            vertexColors: true, side: THREE.DoubleSide, transparent: op < 1, opacity: op,
            depthWrite: op >= 0.99, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
        }));
        objs.cells.renderOrder = 2;
        world.add(objs.cells);
        if (edg.length) {
            const eg = new THREE.BufferGeometry();
            eg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(edg), 3));
            const th = THEMES[state.light ? 'light' : 'dark'];
            objs.cellEdges = new THREE.LineSegments(eg, new THREE.LineBasicMaterial({
                color: new THREE.Color(...th.edge), transparent: true, opacity: edgeAlpha(th), depthWrite: false,
            }));
            objs.cellEdges.renderOrder = 3;
            world.add(objs.cellEdges);
        }
    }

    // ---- volume (place.volume) ----
    // Each element over each drawn band one prism, in the speed's color, more opaque the faster the water (VOL_*). A
    // prism's side is left out where the element across it has the same color in the band (always across a DOPPIO
    // cell's diagonal). Drawn without depth writes, sorted back to front by the prisms' centers when the view moves.
    function buildVolume() {
        const { E, N, L, tri, ex, ny, speed, nbr } = mesh;
        const zl = nec.zl, r = nec.rec;
        const lut = THEMES[state.light ? 'light' : 'dark'].lut;
        const a0 = Math.log(VOL_S0), a1 = Math.log(VOL_S1);
        const ci = new Int32Array(L * E), al = new Float32Array(L * E);
        let P = 0;
        for (let k = 0; k < L; k++) for (let e = 0; e < E; e++) {
            const s = speed[(r * L + k) * E + e] / 1000;
            const f = s > 0 ? Math.min(1, Math.max(0, (Math.log(s) - a0) / (a1 - a0))) : 0;
            ci[k * E + e] = 3 * lutIndex(s);
            al[k * E + e] = Math.min(1, VOL_ALPHA * state.cellScale) * Math.pow(f, VOL_GAMMA);
            if (al[k * E + e] >= 0.01) P++;
        }
        if (!P) return;
        const pos = new Float32Array(P * 18), col = new Float32Array(P * 24);
        const cx = new Float32Array(P), cy = new Float32Array(P), cz = new Float32Array(P);
        const start = new Uint32Array(P + 1), idx = [];
        let p = 0;
        for (let k = 0; k < L; k++) for (let e = 0; e < E; e++) {
            const a = al[k * E + e];
            if (a < 0.01) continue;
            const c = ci[k * E + e];
            let sx = 0, sy = 0, sz = 0;
            for (let j = 0; j < 6; j++) {
                const i = tri[3 * e + (j % 3)], o = 6 * p + j, y = zl[(j < 3 ? k : k + 1) * N + i];
                pos[3 * o] = ex[i]; pos[3 * o + 1] = y; pos[3 * o + 2] = -ny[i];
                sx += ex[i]; sy += y; sz -= ny[i];
                col[4 * o] = lut[c]; col[4 * o + 1] = lut[c + 1]; col[4 * o + 2] = lut[c + 2]; col[4 * o + 3] = a;
            }
            cx[p] = sx / 6; cy[p] = sy / 6; cz[p] = sz / 6;
            const b = 6 * p;
            // Top and bottom faces, each left out where the band beside it has the same color (so a column of one color
            // is one prism, not a stack of plates).
            if (k === 0 || ci[(k - 1) * E + e] !== c) idx.push(b, b + 1, b + 2);
            if (k === L - 1 || ci[(k + 1) * E + e] !== c) idx.push(b + 3, b + 5, b + 4);
            for (let j = 0; j < 3; j++) {
                const n = nbr[3 * e + j];
                if (n >= 0 && ci[k * E + n] === c) continue;
                const j1 = (j + 1) % 3;
                idx.push(b + j, b + 3 + j, b + j1, b + j1, b + 3 + j, b + 3 + j1);
            }
            start[++p] = idx.length;
        }
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        g.setAttribute('color', new THREE.BufferAttribute(col, 4));
        g.setIndex(new THREE.BufferAttribute(new Uint32Array(idx.length), 1));
        objs.cells = new THREE.Mesh(g, new THREE.MeshBasicMaterial({
            vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide,
        }));
        objs.cells.renderOrder = 2;
        world.add(objs.cells);
        objs.vol = { P, cx, cy, cz, start, src: new Uint32Array(idx), key: new Float32Array(P), order: new Uint32Array(P) };
        sortVolume();
        addCellEdges(0, L);
    }
    function sortVolume() {
        const v = objs.vol;
        if (!v || !camera || !objs.cells) return;
        const s = world.scale.y, px = camera.position.x, py = camera.position.y, pz = camera.position.z;
        for (let q = 0; q < v.P; q++) {
            const dx = v.cx[q] - px, dy = v.cy[q] * s - py, dz = v.cz[q] - pz;
            v.key[q] = dx * dx + dy * dy + dz * dz;
            v.order[q] = q;
        }
        v.order.sort((a, b) => v.key[b] - v.key[a]);
        const out = objs.cells.geometry.index.array;
        let w = 0;
        for (const q of v.order) { out.set(v.src.subarray(v.start[q], v.start[q + 1]), w); w += v.start[q + 1] - v.start[q]; }
        objs.cells.geometry.index.needsUpdate = true;
        needsRender = true;
    }
    function scheduleSort() {
        if (!objs.vol || sortTimer) return;
        sortTimer = setTimeout(() => { sortTimer = 0; sortVolume(); }, 120);
    }

    // ---- streamlines (data with w) ----
    // Long lines traced in 3D through the model's own cells at the record shown, evenly spaced in plan view after Jobard
    // and Lefer (1997), as the 2D page's streamlines: per seed depth (SL_DEPTHS of the column), a line grows both ways
    // from its seed until it comes within SL_TEST x the spacing of another line at that depth, leaves the box's cells,
    // meets horizontal flow below SL_FLOOR, or reaches the box's diagonal in length; new seeds start one spacing to
    // either side of each accepted line, then on a jittered grid to fill what is left. Each midpoint step is a third of
    // the local cell's size, within SL_STEP_MIN to SL_STEP_MAX m, and at most SL_DT_MAX of travel. Horizontally, each
    // element's u, v and w are averaged to its corners (corners at one place share one value, so DOPPIO's cells join and
    // a line runs on across their edges) and interpolated linearly inside the triangle; in depth, linearly between the
    // drawn layers' centers at the point (siglay.f32), held above the top one and below the bottom one. The column
    // (surface and bed) is the element's own, and a line keeps 1 m inside the water. It is the flow at one record, not
    // where the water goes over the following hours.
    function setupLines(wd, layB) {
        const { N, E, L, T, tri, ex, ny } = mesh;
        if (!wd || !layB || wd.w.length !== T * L * E || layB.byteLength !== 4 * L * N) return;
        const id = new Int32Array(N), seen = new Map();
        let M = 0;
        for (let i = 0; i < N; i++) {
            const k = `${Math.round(ex[i])},${Math.round(ny[i])}`;
            let m = seen.get(k);
            if (m === undefined) { m = M++; seen.set(k, m); }
            id[i] = m;
        }
        const cnt = new Int32Array(M + 1);
        for (let e = 0; e < E; e++) for (let j = 0; j < 3; j++) cnt[id[tri[3 * e + j]] + 1]++;
        for (let m = 0; m < M; m++) cnt[m + 1] += cnt[m];
        const adj = new Int32Array(cnt[M]), fill = cnt.slice(0, M);
        for (let e = 0; e < E; e++) for (let j = 0; j < 3; j++) adj[fill[id[tri[3 * e + j]]]++] = e;
        // A bin grid over the triangles, for point location.
        const b = mesh.box, cell = Math.max(300, 1.5 * Math.sqrt(((b.x1 - b.x0) * (b.y1 - b.y0)) / E));
        const nx = Math.ceil((b.x1 - b.x0) / cell) + 1, nyb = Math.ceil((b.y1 - b.y0) / cell) + 1;
        const lists = Array.from({ length: nx * nyb }, () => []);
        for (let e = 0; e < E; e++) {
            const a = tri[3 * e], c = tri[3 * e + 1], d = tri[3 * e + 2];
            const i0 = Math.floor((Math.min(ex[a], ex[c], ex[d]) - b.x0) / cell), i1 = Math.floor((Math.max(ex[a], ex[c], ex[d]) - b.x0) / cell);
            const j0 = Math.floor((Math.min(ny[a], ny[c], ny[d]) - b.y0) / cell), j1 = Math.floor((Math.max(ny[a], ny[c], ny[d]) - b.y0) / cell);
            for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) lists[j * nx + i].push(e);
        }
        // Per element, the step length: a third of the side of the equilateral triangle of its area.
        const ds = new Float32Array(E);
        for (let e = 0; e < E; e++) {
            const a = tri[3 * e], c = tri[3 * e + 1], d = tri[3 * e + 2];
            const area = Math.abs((ex[c] - ex[a]) * (ny[d] - ny[a]) - (ex[d] - ex[a]) * (ny[c] - ny[a])) / 2;
            ds[e] = Math.min(SL_STEP_MAX, Math.max(SL_STEP_MIN, Math.sqrt((4 * area) / Math.sqrt(3)) / 3));
        }
        sl = { w: wd.w, wStep: wd.step, lay: new Float32Array(layB), id, M, cnt, adj, cell, nx, nyb, lists, ds, rec: -1 };
    }
    function bary(e, x, y, out) {
        const { tri, ex, ny } = mesh;
        const a = tri[3 * e], b = tri[3 * e + 1], c = tri[3 * e + 2];
        const d = (ny[b] - ny[c]) * (ex[a] - ex[c]) + (ex[c] - ex[b]) * (ny[a] - ny[c]);
        out[0] = ((ny[b] - ny[c]) * (x - ex[c]) + (ex[c] - ex[b]) * (y - ny[c])) / d;
        out[1] = ((ny[c] - ny[a]) * (x - ex[c]) + (ex[a] - ex[c]) * (y - ny[c])) / d;
        out[2] = 1 - out[0] - out[1];
        return out[0] >= -1e-7 && out[1] >= -1e-7 && out[2] >= -1e-7;
    }
    function locate(x, y, hint, out) {
        if (hint >= 0) {
            if (bary(hint, x, y, out)) return hint;
            for (let j = 0; j < 3; j++) { const n = mesh.nbr[3 * hint + j]; if (n >= 0 && bary(n, x, y, out)) return n; }
        }
        const b = mesh.box, i = Math.floor((x - b.x0) / sl.cell), j = Math.floor((y - b.y0) / sl.cell);
        if (i < 0 || j < 0 || i >= sl.nx || j >= sl.nyb) return -1;
        for (const e of sl.lists[j * sl.nx + i]) if (bary(e, x, y, out)) return e;
        return -1;
    }
    function lineFields(r) {
        // Per drawn layer and merged node, the mean of the touching elements' u, v and w (m/s).
        const { E, L } = mesh, { M, cnt, adj, w, wStep } = sl;
        const U = new Float32Array(L * M), V = new Float32Array(L * M), W = new Float32Array(L * M);
        for (let k = 0; k < L; k++) {
            const o = (r * L + k) * E;
            for (let m = 0; m < M; m++) {
                let su = 0, sv = 0, sw = 0;
                for (let q = cnt[m]; q < cnt[m + 1]; q++) { const e = o + adj[q]; su += mesh.u[e]; sv += mesh.v[e]; sw += w[e]; }
                const n = cnt[m + 1] - cnt[m];
                U[k * M + m] = su / n / 1000; V[k * M + m] = sv / n / 1000; W[k * M + m] = (sw / n) * wStep;
            }
        }
        Object.assign(sl, { U, V, W, rec: r });
    }
    const SB = new Float64Array(3);
    function sample(x, y, z, hint, out) {
        // u, v, w (m/s), surface and bed (m) at a point; returns its element, or -1 outside the box's cells.
        const e = locate(x, y, hint, SB);
        if (e < 0) return -1;
        const { N, L, tri, h, zeta } = mesh, { id, M, lay, U, V, W } = sl, r = nec.rec;
        const n0 = tri[3 * e], n1 = tri[3 * e + 1], n2 = tri[3 * e + 2];
        const z0 = zeta[r * N + n0] / 1000, z1 = zeta[r * N + n1] / 1000, z2 = zeta[r * N + n2] / 1000;
        const d0 = h[n0] + z0, d1 = h[n1] + z1, d2 = h[n2] + z2;
        const zc = (k) => SB[0] * (lay[k * N + n0] * d0 + z0) + SB[1] * (lay[k * N + n1] * d1 + z1) + SB[2] * (lay[k * N + n2] * d2 + z2);
        const m0 = id[n0], m1 = id[n1], m2 = id[n2];
        const val = (A, k) => SB[0] * A[k * M + m0] + SB[1] * A[k * M + m1] + SB[2] * A[k * M + m2];
        let ka = 0, kb = 0, f = 0;
        let za = zc(0);
        if (z < za) {
            ka = kb = L - 1;
            for (let k = 1; k < L; k++) {
                const zb = zc(k);
                if (z >= zb) { ka = k - 1; kb = k; f = (za - z) / Math.max(1e-6, za - zb); break; }
                za = zb;
            }
        }
        out[0] = val(U, ka) + (val(U, kb) - val(U, ka)) * f;
        out[1] = val(V, ka) + (val(V, kb) - val(V, ka)) * f;
        out[2] = val(W, ka) + (val(W, kb) - val(W, ka)) * f;
        out[3] = SB[0] * z0 + SB[1] * z1 + SB[2] * z2;
        out[4] = -(SB[0] * h[n0] + SB[1] * h[n1] + SB[2] * h[n2]);
        return e;
    }
    function computeLines() {
        // Evenly spaced lines, one set per seed depth; returns the lines (x, y, z, horizontal speed, w and travel time
        // from the seed per point) and the streamlets' spacing in travel time.
        if (sl.rec !== nec.rec) lineFields(nec.rec);
        const b = mesh.box, bw = b.x1 - b.x0, bh = b.y1 - b.y0, diag = Math.hypot(bw, bh);
        // Levels: the band shown, its top face as drawn (nec.zl); Depth: the plane at that depth, ending at the bed.
        // Either way the lines take u and v alone and stay on the plane; w still colors them.
        const plane = linePlane();
        const all = !plane && state.lineDepth === 'all';
        const depths = plane ? [0] : all ? SL_DEPTHS : [SL_DEPTHS[Number(state.lineDepth)] ?? 0.5];
        const kL = plane === 'level' ? levelBand() : 0, zD = -state.depth;
        const S = !plane ? sample : (x, y, z, hint, out) => {
            if (plane === 'depth') {
                const e = sample(x, y, zD, hint, out);
                if (e < 0 || out[4] > zD) return -1; // the model's bed above the plane: the plane has a hole here
                out[5] = zD + SL_LIFT;
                return e;
            }
            const e = locate(x, y, hint, SB);
            if (e < 0 || !nec.zl) return -1;
            const { N, tri } = mesh, { id, M, U, V, W } = sl, zl = nec.zl;
            const n0 = tri[3 * e], n1 = tri[3 * e + 1], n2 = tri[3 * e + 2], m0 = id[n0], m1 = id[n1], m2 = id[n2];
            const val = (A) => SB[0] * A[kL * M + m0] + SB[1] * A[kL * M + m1] + SB[2] * A[kL * M + m2];
            out[0] = val(U); out[1] = val(V); out[2] = val(W);
            out[5] = SB[0] * zl[kL * N + n0] + SB[1] * zl[kL * N + n1] + SB[2] * zl[kL * N + n2] + SL_LIFT;
            return e;
        };
        const sep = Math.max(bw, bh) / (all ? SL_SEP_DIV_ALL : SL_SEP_DIV), test = SL_TEST * sep, own = 3 * sep;
        const o = new Float64Array(6), m = new Float64Array(6), lines = [], speeds = [];
        let seed = 7;
        const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
        // The fallback seeds: a jittered grid one spacing apart, in a shuffled order (the same for every depth).
        const cand = [];
        for (let gy = b.y0 + sep / 2; gy < b.y1; gy += sep) for (let gx = b.x0 + sep / 2; gx < b.x1; gx += sep) cand.push([gx + (rnd() - 0.5) * 0.5 * sep, gy + (rnd() - 0.5) * 0.5 * sep]);
        for (let i = cand.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [cand[i], cand[j]] = [cand[j], cand[i]]; }
        // Accepted points in a bin grid one spacing wide: position, line and signed path length from the line's seed.
        const gnx = Math.ceil(bw / sep) + 1, gny = Math.ceil(bh / sep) + 1;
        for (const f of depths) {
            const bins = Array.from({ length: gnx * gny }, () => []), px = [], py = [], pl = [], ps = [];
            const binOf = (x, y) => Math.min(gny - 1, Math.max(0, Math.floor((y - b.y0) / sep))) * gnx + Math.min(gnx - 1, Math.max(0, Math.floor((x - b.x0) / sep)));
            const add = (x, y, line, s) => { bins[binOf(x, y)].push(px.length); px.push(x); py.push(y); pl.push(line); ps.push(s); };
            const near = (x, y, r, line, s) => {
                // Another point within r: any point of another line, or of this line more than `own` along it.
                const i0 = Math.floor((x - b.x0) / sep), j0 = Math.floor((y - b.y0) / sep), r2 = r * r;
                for (let j = Math.max(0, j0 - 1); j <= Math.min(gny - 1, j0 + 1); j++) for (let i = Math.max(0, i0 - 1); i <= Math.min(gnx - 1, i0 + 1); i++) {
                    for (const q of bins[j * gnx + i]) {
                        if (pl[q] === line && Math.abs(ps[q] - s) < own) continue;
                        const dx = px[q] - x, dy = py[q] - y;
                        if (dx * dx + dy * dy < r2) return true;
                    }
                }
                return false;
            };
            const trace = (x, y, z, e, dir, line, budget, steps, pts) => {
                // One way from the seed; returns the path length (m) and the steps taken.
                let t = 0, s = 0, k = 0;
                for (; k < steps && s < budget; k++) {
                    const ec = S(x, y, z, e, o);
                    if (ec < 0) break;
                    e = ec;
                    const sp = Math.hypot(o[0], o[1]);
                    if (sp < SL_FLOOR) break;
                    const dt = Math.min(SL_DT_MAX, sl.ds[e] / sp) * dir, h = 0.5 * dt;
                    const em = S(x + o[0] * h, y + o[1] * h, plane ? z : z + o[2] * h, e, m);
                    if (em < 0) break;
                    const nx = x + m[0] * dt, ny = y + m[1] * dt;
                    let nz = plane ? z : z + m[2] * dt;
                    const en = S(nx, ny, nz, em, o);
                    if (en < 0) break;
                    const s1 = s + Math.hypot(nx - x, ny - y);
                    if (near(nx, ny, test, line, dir * s1)) break;
                    nz = plane ? o[5] : Math.min(o[3] - 1, Math.max(o[4] + 1, nz));
                    x = nx; y = ny; z = nz; e = en; s = s1; t += dt;
                    add(x, y, line, dir * s);
                    pts.push(x, y, z, Math.hypot(o[0], o[1]), o[2], t);
                }
                return [s, k];
            };
            const queue = [];
            let ci = 0, line = 0;
            for (;;) {
                const c = queue.length ? queue.pop() : ci < cand.length ? cand[ci++] : null;
                if (!c) break;
                const [sx, sy] = c;
                if (near(sx, sy, sep, -1, 0)) continue;
                const e0 = S(sx, sy, 0, -1, o);
                if (e0 < 0) continue;
                const sz = plane ? o[5] : o[3] - f * (o[3] - o[4]);
                const e = plane ? e0 : sample(sx, sy, sz, e0, o);
                if (e < 0 || Math.hypot(o[0], o[1]) < SL_FLOOR) continue;
                const seedPt = [sx, sy, sz, Math.hypot(o[0], o[1]), o[2], 0];
                const start = px.length;
                add(sx, sy, line, 0);
                const fwd = [], back = [];
                const [lf, kf] = trace(sx, sy, sz, e, 1, line, diag, SL_STEPS, fwd);
                const [lb] = trace(sx, sy, sz, e, -1, line, diag - lf, SL_STEPS - kf, back);
                if (lf + lb < 1.5 * sep) {
                    // Too short to keep: take its points back out (the newest in every bin they went into).
                    for (let q = px.length - 1; q >= start; q--) bins[binOf(px[q], py[q])].pop();
                    px.length = py.length = pl.length = ps.length = start;
                    continue;
                }
                const pts = [];
                for (let q = back.length - 6; q >= 0; q -= 6) for (let j = 0; j < 6; j++) pts.push(back[q + j]);
                pts.push(...seedPt, ...fwd);
                lines.push(pts);
                line++;
                // New seeds one spacing to either side, every spacing along the line.
                let run = sep;
                for (let q = 6; q < pts.length; q += 6) {
                    const dx = pts[q] - pts[q - 6], dy = pts[q + 1] - pts[q - 5], d = Math.hypot(dx, dy);
                    if (d > 0) speeds.push(pts[q + 3]);
                    run += d;
                    if (run < sep || d === 0) continue;
                    run = 0;
                    const nx = (-dy / d) * sep, ny = (dx / d) * sep;
                    queue.push([pts[q] + nx, pts[q + 1] + ny], [pts[q] - nx, pts[q + 1] - ny]);
                }
            }
        }
        speeds.sort((a, c) => a - c);
        const med = speeds.length ? Math.max(SL_FLOOR, speeds[speeds.length >> 1]) : 0.1;
        return { lines, mark: (SL_MARKS * sep) / med };
    }
    const LINE_VERT = `
      attribute vec3 aCol; attribute float aT; varying vec3 vCol; varying float vT;
      void main() { vCol = aCol; vT = aT; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
    // Streamlets every uMark of travel, moving downstream at the flow's own speed (times SL_ANIM): the line at its
    // opacity (uBase), rising to full opacity at each streamlet's head over a tail uTail of the gap long. uFade
    // crossfades one record's lines into the next's. On the dark ground the lines add light (where they bunch, they
    // brighten); on the light ground they blend.
    const LINE_FRAG = `
      uniform float uTime; uniform float uMark; uniform float uBase; uniform float uHead; uniform float uTail; uniform float uFade;
      varying vec3 vCol; varying float vT;
      void main() {
        float ph = fract((vT - uTime) / uMark);
        float k = clamp((ph - 1.0 + uTail) / uTail, 0.0, 1.0);
        gl_FragColor = vec4(vCol, mix(uBase, 1.0, uHead * k * k) * uFade);
        #include <colorspace_fragment>
      }`;
    function lineUniforms(mat) {
        mat.uniforms.uBase.value = state.lineOpacity;
        mat.uniforms.uHead.value = STILL ? 0 : 1;
        needsRender = true;
    }
    function dropLines(k) {
        if (objs[k]) { world.remove(objs[k]); objs[k].geometry.dispose(); objs[k].material.dispose(); objs[k] = null; }
    }
    function fadeLines(now) {
        // The newest lines fade in over SL_FADE_MS while the ones they replace fade out; then the old ones go.
        const f = objs.lines ? objs.lines.userData : null;
        if (!f || f.born == null) return;
        if (f.born < 0) f.born = now;
        const a = STILL ? 1 : Math.min(1, (now - f.born) / SL_FADE_MS);
        objs.lines.material.uniforms.uFade.value = a;
        if (objs.linesOld) objs.linesOld.material.uniforms.uFade.value = objs.linesOld.userData.from * (1 - a);
        if (a >= 1) { dropLines('linesOld'); f.born = null; }
        needsRender = true;
    }
    function loadLines() {
        // Streamlines' data on first use (w.bin is an archived NECOFS week's largest file): fetched once, then traced.
        if (linesLoading || !linesSrc) return;
        linesLoading = true;
        showMsg('Loading streamlines');
        Promise.all([getWBin(linesSrc[0]), getBin(linesSrc[1])]).then(([wD, layB]) => {
            if (state.disposed) return;
            setupLines(wD, layB);
            if (!sl) throw new Error('the streamlines\' data do not match the mesh');
            showMsg('');
            onControl('');
            updateLines();
        }).catch((err) => {
            console.warn('streamlines:', err);
            linesSrc = null;
            root.querySelectorAll('[data-sl]').forEach((x) => { x.hidden = true; });
            showMsg('');
        }).finally(() => { linesLoading = false; });
    }
    let linesTimer = 0;
    function linesSoon() {
        window.clearTimeout(linesTimer);
        linesTimer = window.setTimeout(() => { if (!state.disposed) updateLines(); }, SL_PLANE_MS);
    }
    function updateLines() {
        if (state.ready && !sl && state.lines) loadLines();
        if (!state.ready || !sl || !state.lines || nec.rec < 0) { dropLines('lines'); dropLines('linesOld'); needsRender = true; return; }
        if (objs.lines) {
            const from = objs.lines.material.uniforms.uFade.value;
            dropLines('linesOld');
            objs.linesOld = objs.lines;
            objs.linesOld.userData = { from };
            objs.lines = null;
        }
        const { lines, mark } = computeLines();
        let nseg = 0;
        for (const L of lines) nseg += L.length / 6 - 1;
        const pos = new Float32Array(nseg * 6), col = new Float32Array(nseg * 6), at = new Float32Array(nseg * 2);
        const th = THEMES[state.light ? 'light' : 'dark'];
        th.dlut = th.dlut || divergingLut(th.diverging);
        const byW = state.lineColor === 'w';
        let v = 0;
        const put = (L, q) => {
            pos[3 * v] = L[q]; pos[3 * v + 1] = L[q + 2]; pos[3 * v + 2] = -L[q + 1];
            const wf = Math.min(1, Math.abs(L[q + 4]) / SL_W_FULL), ws = Math.sign(L[q + 4]) * Math.sqrt(wf);
            const c = byW ? 3 * Math.round(((ws + 1) / 2) * 255) : 3 * lutIndex(L[q + 3]);
            const lut = byW ? th.dlut : th.lut;
            col[3 * v] = lut[c]; col[3 * v + 1] = lut[c + 1]; col[3 * v + 2] = lut[c + 2];
            at[v] = L[q + 5];
            v++;
        };
        for (const L of lines) for (let q = 0; q + 6 < L.length; q += 6) { put(L, q); put(L, q + 6); }
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        g.setAttribute('aCol', new THREE.BufferAttribute(col, 3));
        g.setAttribute('aT', new THREE.BufferAttribute(at, 1));
        const mat = new THREE.ShaderMaterial({
            vertexShader: LINE_VERT, fragmentShader: LINE_FRAG, transparent: true, depthWrite: false,
            blending: state.light ? THREE.NormalBlending : THREE.AdditiveBlending,
            uniforms: { uTime: { value: 0 }, uMark: { value: mark }, uBase: { value: 0 }, uHead: { value: 0 }, uTail: { value: SL_TAIL }, uFade: { value: objs.linesOld ? 0 : 1 } },
        });
        lineUniforms(mat);
        objs.lines = new THREE.LineSegments(g, mat);
        objs.lines.renderOrder = 5; // after the translucent cells
        world.add(objs.lines);
        objs.lines.userData = { count: lines.length, born: objs.linesOld ? -1 : null };
        needsRender = true;
    }

    // ---- curtain ----
    // The window's full-depth section (the whole Sound's axis): per run of the line through an element, its two ends,
    // each with three nodes and weights, so its surface and bed follow the model's; u and v at every layer per hour.
    let sec = null;
    function setupSection(meshJ, secF) {
        const s = meshJ.section;
        sec = {
            L: s.layers, S: s.element_ids.length, times: s.times, lev: meshJ.model_siglev, u: secF.u, v: secF.v,
            runs: s.runs.map((r) => ({ j: r[0], ends: [r.slice(1, 9), r.slice(9, 17)].map((p) => ({ x: p[0], y: p[1], n: p.slice(2, 5), w: p.slice(5, 8) })) })),
        };
    }
    function updateSectionCurtain() {
        if (!sec || nec.rec < 0) return;
        const rs = latestAtOrBefore(sec.times, mesh.times[nec.rec]);
        if (rs < 0 || sec.times[rs] !== mesh.times[nec.rec]) return; // no section for this hour
        const { N, h, zeta } = mesh, { L, S, lev, runs } = sec, r = nec.rec;
        const th = THEMES[state.light ? 'light' : 'dark'];
        th.dlut = th.dlut || divergingLut(th.diverging);
        const lut = th.dlut;
        const at = (p) => {
            let H = 0, Z = 0;
            for (let q = 0; q < 3; q++) { H += p.w[q] * h[p.n[q]]; Z += (p.w[q] * zeta[r * N + p.n[q]]) / 1000; }
            return (k) => lev[k] * (H + Z) + Z;
        };
        const pos = new Float32Array(runs.length * L * 18), col = new Float32Array(runs.length * L * 18);
        const ep = [];
        let v = 0;
        const put = (p, z, c) => {
            pos[3 * v] = p.x; pos[3 * v + 1] = z; pos[3 * v + 2] = -p.y;
            col[3 * v] = lut[c]; col[3 * v + 1] = lut[c + 1]; col[3 * v + 2] = lut[c + 2];
            v++;
        };
        for (const run of runs) {
            const [p, q] = run.ends, zp = at(p), zq = at(q);
            // Flood is toward the section's start (the axis runs from the western Sound to the Race).
            const dx = p.x - q.x, dy = p.y - q.y, len = Math.hypot(dx, dy) || 1;
            for (let k = 0; k < L; k++) {
                const i = (rs * L + k) * S + run.j;
                const along = (sec.u[i] * dx + sec.v[i] * dy) / len / 1000;
                const c = 3 * Math.round(Math.min(1, Math.max(0, (along + CURTAIN_MAX) / (2 * CURTAIN_MAX))) * 255);
                put(p, zp(k), c); put(p, zp(k + 1), c); put(q, zq(k), c);
                put(q, zq(k), c); put(p, zp(k + 1), c); put(q, zq(k + 1), c);
            }
            if (state.edges) {
                ep.push(p.x, zp(0), -p.y, p.x, zp(L), -p.y);
                for (let k = 0; k <= L; k += 5) ep.push(p.x, zp(k), -p.y, q.x, zq(k), -q.y);
                ep.push(p.x, zp(L), -p.y, q.x, zq(L), -q.y);
            }
        }
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        g.setAttribute('color', new THREE.BufferAttribute(col, 3));
        objs.curtain = new THREE.Mesh(g, new THREE.MeshBasicMaterial({
            vertexColors: true, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
            transparent: true, opacity: CURTAIN_ALPHA, depthWrite: false,
        }));
        objs.curtain.renderOrder = 1;
        world.add(objs.curtain);
        if (ep.length) {
            const eg = new THREE.BufferGeometry();
            eg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(ep), 3));
            objs.curtainEdges = new THREE.LineSegments(eg, new THREE.LineBasicMaterial({
                color: new THREE.Color(...th.edge), transparent: true, opacity: edgeAlpha(th), depthWrite: false,
            }));
            objs.curtainEdges.renderOrder = 3;
            world.add(objs.curtainEdges);
        }
    }

    function buildCurtainCrossings() {
        // Where the curtain's line (through its point, at its bearing) crosses each element: two points per
        // crossed element, each on an element edge (node pair and weight), ordered along the line.
        const cu = CURTAIN_SET[state.curtainAz];
        if (!cu || cu.section) { mesh.curtain = []; return; }
        const az = (cu.line * Math.PI) / 180;
        const dx = Math.sin(az), dy = Math.cos(az), [x0, y0] = cu.at;
        const { E, tri, ex, ny } = mesh;
        const segs = [];
        for (let e = 0; e < E; e++) {
            const ids = [tri[3 * e], tri[3 * e + 1], tri[3 * e + 2]];
            const f = ids.map((i) => dx * (ny[i] - y0) - dy * (ex[i] - x0)); // signed distance from the line
            const pts = [];
            for (let j = 0; j < 3; j++) {
                const a = ids[j], b = ids[(j + 1) % 3], fa = f[j], fb = f[(j + 1) % 3];
                if ((fa < 0 && fb >= 0) || (fa >= 0 && fb < 0)) {
                    const w = fa / (fa - fb);
                    const x = ex[a] + w * (ex[b] - ex[a]), y = ny[a] + w * (ny[b] - ny[a]);
                    pts.push({ a, b, w, s: x * dx + y * dy, x, y });
                }
            }
            if (pts.length === 2) {
                pts.sort((p, q) => p.s - q.s);
                segs.push({ e, p: pts });
            }
        }
        mesh.curtain = segs;
    }
    function updateCurtain() {
        if (!state.ready) return;
        for (const k of ['curtain', 'curtainEdges']) if (objs[k]) {
            world.remove(objs[k]); objs[k].geometry.dispose(); objs[k].material.dispose(); objs[k] = null;
        }
        if (!state.curtain || nec.rec < 0) { needsRender = true; return; }
        if (CURTAIN_SET[state.curtainAz].section) { updateSectionCurtain(); needsRender = true; return; }
        const { N, L, E, u: U, v: V } = mesh;
        // Signed current toward the curtain's flood bearing, diverging scale +-CURTAIN_MAX.
        const az = (CURTAIN_SET[state.curtainAz].comp * Math.PI) / 180, sa = Math.sin(az), ca = Math.cos(az);
        const zl = nec.zl, r = nec.rec;
        const th = THEMES[state.light ? 'light' : 'dark'];
        th.dlut = th.dlut || divergingLut(th.diverging);
        const lut = th.dlut;
        const segs = mesh.curtain;
        const pos = new Float32Array(segs.length * L * 18), col = new Float32Array(segs.length * L * 18);
        const z = (p, k) => (1 - p.w) * zl[k * N + p.a] + p.w * zl[k * N + p.b];
        let v = 0;
        const put = (p, k, c) => {
            pos[3 * v] = p.x; pos[3 * v + 1] = z(p, k); pos[3 * v + 2] = -p.y;
            col[3 * v] = lut[c]; col[3 * v + 1] = lut[c + 1]; col[3 * v + 2] = lut[c + 2];
            v++;
        };
        for (const sg of segs) for (let k = 0; k < L; k++) {
            const i = (r * L + k) * E + sg.e;
            const along = (U[i] * sa + V[i] * ca) / 1000;
            const c = 3 * Math.round(Math.min(1, Math.max(0, (along + CURTAIN_MAX) / (2 * CURTAIN_MAX))) * 255);
            const [p, q] = sg.p;
            put(p, k, c); put(p, k + 1, c); put(q, k, c);
            put(q, k, c); put(p, k + 1, c); put(q, k + 1, c);
        }
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        g.setAttribute('color', new THREE.BufferAttribute(col, 3));
        objs.curtain = new THREE.Mesh(g, new THREE.MeshBasicMaterial({
            vertexColors: true, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
            transparent: true, opacity: CURTAIN_ALPHA, depthWrite: false,
        }));
        objs.curtain.renderOrder = 1;
        world.add(objs.curtain);
        if (state.edges) {
            // Element boundaries (vertical) and every fifth sigma level, plus the surface and the bed.
            const ep = [];
            const lv = [];
            for (let k = 0; k < L; k += 5) lv.push(k);
            lv.push(L);
            for (const sg of segs) {
                const [p, q] = sg.p;
                for (const pt of [p, q]) ep.push(pt.x, z(pt, 0), -pt.y, pt.x, z(pt, L), -pt.y);
                for (const k of lv) ep.push(p.x, z(p, k), -p.y, q.x, z(q, k), -q.y);
            }
            const eg = new THREE.BufferGeometry();
            eg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(ep), 3));
            const th = THEMES[state.light ? 'light' : 'dark'];
            objs.curtainEdges = new THREE.LineSegments(eg, new THREE.LineBasicMaterial({
                color: new THREE.Color(...th.edge), transparent: true, opacity: edgeAlpha(th), depthWrite: false,
            }));
            objs.curtainEdges.renderOrder = 3;
            world.add(objs.curtainEdges);
        }
        needsRender = true;
    }

    // ---- tracers ----
    // Trails use the model's teal on the same log speed axis, in the lightness band the particle
    // scales keep clear of the relief: on dark from L* 36 up over a seabed of L* 18 and below, on
    // light from L* 64 down over a seabed of L* 83 and above. Each segment is coloured by its own
    // speed, the horizontal distance between two consecutive track records over the record step.
    const TRAIL_VERT = `
      attribute float aT; attribute float aTEnd; attribute vec3 aCol;
      uniform float uNow; uniform float uFade; uniform float uStep; uniform vec4 uLift; uniform float uAlpha;
      varying vec4 vCol; varying vec2 vXZ;
      void main() {
        float age = uNow - aT;
        float on = (aTEnd <= uNow + 0.5 && age <= uFade) ? 1.0 : 0.0;
        bool newest = aTEnd > uNow - 0.5;   // the segment ending at the current record
        float a = on * (newest ? 1.0 : uAlpha * (1.0 - age / (uFade + 1.0)));
        vec3 c = newest ? mix(aCol, uLift.rgb, uLift.a) : aCol;
        vCol = vec4(c, a);
        vXZ = position.xz;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`;
    const TRAIL_FRAG = `
      uniform vec4 uBox; varying vec4 vCol; varying vec2 vXZ;
      void main() {
        if (vCol.a < 0.01) discard;
        if (vXZ.x < uBox.x || vXZ.x > uBox.z || -vXZ.y < uBox.y || -vXZ.y > uBox.w) discard;
        gl_FragColor = vCol;
        #include <colorspace_fragment>
      }`;
    function buildSecLines() {
        const m = trk.meta, P = m.particles, R = m.records, d = trk.data, step = m.record_step_s;
        trk.segSpeed = new Float32Array(P * R).fill(NaN);
        let ns = 0;
        for (let p = 0; p < P; p++) for (let j = 0; j < R - 1; j++) {
            const i0 = (p * R + j) * 4, i1 = i0 + 4;
            if (isNaN(d[i0]) || isNaN(d[i1])) continue;
            trk.segSpeed[p * R + j] = Math.hypot(d[i1] - d[i0], d[i1 + 1] - d[i0 + 1]) / step;
            ns++;
        }
        const pos = new Float32Array(ns * 6), aT = new Float32Array(ns * 2), aTEnd = new Float32Array(ns * 2);
        trk.segIndex = new Uint32Array(ns);
        let s = 0;
        for (let p = 0; p < P; p++) {
            const rel = m.release_s[m.cohort[p]];
            for (let j = 0; j < R - 1; j++) {
                if (isNaN(trk.segSpeed[p * R + j])) continue;
                const i0 = (p * R + j) * 4, i1 = i0 + 4;
                pos.set([d[i0], d[i0 + 2], -d[i0 + 1], d[i1], d[i1 + 2], -d[i1 + 1]], s * 6);
                aT[2 * s] = rel + j * step; aT[2 * s + 1] = rel + (j + 1) * step;
                aTEnd[2 * s] = aTEnd[2 * s + 1] = rel + (j + 1) * step;
                trk.segIndex[s] = p * R + j;
                s++;
            }
        }
        const g = track(new THREE.BufferGeometry());
        g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        g.setAttribute('aT', new THREE.BufferAttribute(aT, 1));
        g.setAttribute('aTEnd', new THREE.BufferAttribute(aTEnd, 1));
        g.setAttribute('aCol', new THREE.BufferAttribute(new Float32Array(ns * 6), 3));
        const b = HAS.dem ? dem.meta : mesh.box;
        const mat = track(new THREE.ShaderMaterial({
            vertexShader: TRAIL_VERT, fragmentShader: TRAIL_FRAG, transparent: true, depthWrite: false,
            uniforms: {
                uNow: { value: -1e9 }, uFade: { value: 3 * 3600 }, uStep: { value: step },
                uLift: { value: new THREE.Vector4(1, 1, 1, 0.3) }, uAlpha: { value: 0.85 },
                uBox: { value: new THREE.Vector4(b.x0, b.y0, b.x1, b.y1) },
            },
        }));
        objs.trails = new THREE.LineSegments(g, mat);
        objs.trails.renderOrder = 4; // after the translucent cells: seen through the surface film
        objs.trails.frustumCulled = false;
        world.add(objs.trails);
    }
    function trackColours() {
        if (!objs.trails) return;
        const th = THEMES[state.light ? 'light' : 'dark'];
        th.tlut = th.tlut || speedLut(th.tracer);
        const lut = th.tlut;
        const col = objs.trails.geometry.getAttribute('aCol');
        for (let s = 0; s < trk.segIndex.length; s++) {
            const c = 3 * lutIndex(trk.segSpeed[trk.segIndex[s]]);
            for (let v = 0; v < 2; v++) {
                col.array[6 * s + 3 * v] = lut[c]; col.array[6 * s + 3 * v + 1] = lut[c + 1]; col.array[6 * s + 3 * v + 2] = lut[c + 2];
            }
        }
        col.needsUpdate = true;
        // The newest segment is lifted towards white on dark and towards ink on light.
        objs.trails.material.uniforms.uLift.value.set(...(state.light ? [0, 0.01, 0.03, 0.35] : [1, 1, 1, 0.35]));
        // Lighter strokes on the light ground, where dark trails over pale cells read as busy.
        objs.trails.material.uniforms.uAlpha.value = state.light ? 0.38 : 0.85;
    }
    function updateTracks() {
        if (!state.ready || !trk) return;
        objs.trails.visible = state.tracers && trk.rec >= 0;
        if (objs.trails.visible) {
            objs.trails.material.uniforms.uNow.value = trk.rec * trk.meta.record_step_s;
            objs.trails.material.uniforms.uFade.value = state.trailH * 3600;
        }
        needsRender = true;
    }

    // ---- buoy and model profiles ----
    function textSprite(text, px, anchorRight = false) {
        const th = THEMES[state.light ? 'light' : 'dark'];
        const c = document.createElement('canvas');
        const ctx = c.getContext('2d');
        const font = `600 ${px * 2}px "Josefin Sans", "Futura", "Century Gothic", sans-serif`;
        ctx.font = font;
        const w = Math.ceil(ctx.measureText(text).width) + 16;
        c.width = w; c.height = px * 2 + 16;
        ctx.font = font;
        ctx.fillStyle = th.label;
        ctx.textBaseline = 'middle';
        ctx.fillText(text, 8, c.height / 2);
        const tex = new THREE.CanvasTexture(c);
        tex.colorSpace = THREE.SRGBColorSpace;
        const mat = new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true, sizeAttenuation: false });
        const s = new THREE.Sprite(mat);
        const k = narrow() ? 0.017 : 0.024;
        s.scale.set((c.width / c.height) * k, k, 1);
        const pad = LEVEL ? 0.06 : 0; // a gauge's view can look along the 12 m between its two labels
        s.center.set(anchorRight ? 1 + pad : -pad, 0.5);
        s.renderOrder = 10;
        return s;
    }
    // Sprite text, size and anchor (true: the text ends at the point, extending left).
    const LABELS = {
        buoyLabel: [(METER || LEVEL || {}).label || 'Measured', 13, true],
        modelLabel: [(METER || LEVEL || {}).modelLabel || 'Model at Groton meter (NECOFS, 45 layers)', 13, false],
        diffLabel: ['Model minus measured', 13, false],
        northLabel: ['N', 15, false],
    };
    // Both stacks share the buoy's position: the measured one in front, the model (the buoy element's
    // values, every MODEL_STRIDE-th layer) behind it and fainter.
    const MODEL_STRIDE = 3;
    const ARROW_ALPHA = 0.75, MODEL_ALPHA = 0.5;
    function makeArrow(order) {
        // A solid arrow along +x from the origin: a shaft cylinder and a cone head, each a unit
        // length, scaled per update. Flat colour (no lighting), so the colour is the value. Arrows are
        // translucent and do not write depth, so the stacks never blank each other out; render order
        // decides which stack is drawn over which.
        const grp = new THREE.Group();
        const mat = new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, opacity: ARROW_ALPHA });
        const shaft = new THREE.Mesh(objs.shaftGeo, mat);
        const head = new THREE.Mesh(objs.headGeo, mat);
        shaft.renderOrder = head.renderOrder = order;
        grp.add(shaft, head);
        grp.userData = { shaft, head, mat };
        return grp;
    }
    function setArrow(a, speed, dirRad, tv) {
        // speed m/s, dirRad toward (clockwise from north), tv the vertical thickness in scene units.
        const len = Math.max(1, speed * ARROW_M);
        const headLen = Math.min(70 * ARROW_W, Math.max(len * 0.35, Math.min(len, 18 * ARROW_W)));
        const shaftLen = Math.max(0.001, len - headLen);
        const { shaft, head } = a.userData;
        shaft.scale.set(shaftLen, tv, 9 * ARROW_W);
        head.position.x = shaftLen;
        head.scale.set(headLen, tv * 2.2, 26 * ARROW_W);
        a.rotation.set(0, Math.PI / 2 - dirRad, 0); // shape +x is east; east = sin(dir), north = cos(dir)
    }
    function buildBuoy() {
        objs.buoyGroup = new THREE.Group(); // outside `world`: positions carry the exaggeration themselves
        scene.add(objs.buoyGroup);
        objs.shaftGeo = track(new THREE.CylinderGeometry(0.5, 0.5, 1, 14).rotateZ(-Math.PI / 2).translate(0.5, 0, 0));
        objs.headGeo = track(new THREE.ConeGeometry(0.5, 1, 18).rotateZ(-Math.PI / 2).translate(0.5, 0, 0));
        objs.arrows = [];
        objs.darrows = [];
        for (let c = 0; c < 20; c++) {
            const a = makeArrow(8); objs.arrows.push(a); objs.buoyGroup.add(a);
            const d = makeArrow(9); objs.darrows.push(d); objs.buoyGroup.add(d);
        }
        objs.marrows = [];
        for (let k = 0; k < mesh.L; k += MODEL_STRIDE) {
            const a = makeArrow(7); a.userData.layer = k; objs.marrows.push(a); objs.buoyGroup.add(a);
        }
        const g = track(new THREE.BufferGeometry());
        g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3));
        objs.mast = new THREE.Line(g, track(new THREE.LineBasicMaterial({ transparent: true })));
        objs.buoyGroup.add(objs.mast);
        if (SIDE) {
            // A side-looking meter's beam: from the mast at the meter's depth out to its last bin.
            const gb = track(new THREE.BufferGeometry());
            gb.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3));
            objs.beam = new THREE.Line(gb, track(new THREE.LineBasicMaterial({ transparent: true, opacity: 0.8 })));
            objs.buoyGroup.add(objs.beam);
        }
        for (const k of Object.keys(LABELS)) { objs[k] = textSprite(...LABELS[k]); scene.add(objs[k]); }
        const el = profile.element;
        profile.nodes = [mesh.tri[3 * el], mesh.tri[3 * el + 1], mesh.tri[3 * el + 2]];
        // Buoy record nearest each model hour, within 5 minutes, or -1.
        profile.pair = mesh.times.map((tm) => {
            const k = latestAtOrBefore(buoy.t, tm);
            let best = -1, bd = 301;
            for (const j of [k, k + 1]) {
                if (j >= 0 && j < buoy.t.length && Math.abs(buoy.t[j] - tm) < bd) { best = j; bd = Math.abs(buoy.t[j] - tm); }
            }
            return best;
        });
    }
    function elementSurface(r) {
        // FVCOM's element values: the mean of the element's three nodes.
        const n = profile.nodes, surf = surfaceAt(r);
        const zeta = n.reduce((a, i) => a + surf(i), 0) / 3;
        const h = n.reduce((a, i) => a + mesh.h[i], 0) / 3;
        return { zeta, h };
    }
    // A cell's depth below the surface (m) and its place (east, north m from the origin): the buoy's placeholder
    // stack, or the station meter's bins (a profiler's depths, or a side-looking meter's distances along its beam).
    const cellDepth = (c) => (!METER ? BUOY_CELL_TOP + (c + 0.5) * BUOY_CELL_SIZE : SIDE ? METER.depth : METER.depths[c]);
    const beamRad = SIDE ? (METER.beam * Math.PI) / 180 : 0;
    const cellAt = (c) => (SIDE ? [METER.dists[c] * Math.sin(beamRad), METER.dists[c] * Math.cos(beamRad)] : [0, 0]);
    // A cell's vertical thickness: the buoy's cell size, a profiler's spacing between bins, or 1 m for a beam's bins.
    const CELL_TV = !METER || SIDE ? (METER ? 1 : BUOY_CELL_SIZE)
        : METER.depths.length > 1 ? Math.abs(METER.depths[1] - METER.depths[0]) : 1;
    // u, v (m/s) of record r at cell c, or null where the cell holds no value.
    const buoyVec = (r, c) => {
        const s = buoy.spd_cm_s[r] ? buoy.spd_cm_s[r][c] : null, d = buoy.dir_deg_toward_true[r] ? buoy.dir_deg_toward_true[r][c] : null;
        if (s == null || d == null || !Number.isFinite(s) || !Number.isFinite(d)) return null;
        const spd = s / 100, dir = (d * Math.PI) / 180;
        return [spd * Math.sin(dir), spd * Math.cos(dir)];
    };
    const wrap180 = (a) => ((((a + 180) % 360) + 360) % 360) - 180;
    function differences(rN) {
        // Model minus measured at each buoy cell, for model record rN: the buoy record nearest the hour
        // within 5 min (flag 1 only), each cell paired with the model layer whose interfaces hold the
        // cell's depth below the moving surface; no pair below the model bed. No interpolation.
        const rB = profile.pair[rN];
        if (rB < 0 || buoy.flag[rB] !== 1) return { rB, rows: null };
        const { zeta, h } = elementSurface(rN);
        const D = h + zeta;
        const lev = (k) => -mesh.siglev(k, profile.nodes[0]) * D; // interface depth below the surface
        const rows = [];
        for (let c = 0; c < N_CELLS; c++) {
            const dc = cellDepth(c);
            let k = -1;
            for (let q = 0; q < mesh.L; q++) if (dc >= lev(q) && dc < lev(q + 1)) { k = q; break; }
            if (k < 0) { rows.push({ c, k: -1 }); continue; }
            const bv = buoyVec(rB, c);
            if (!bv) { rows.push({ c, k: -2 }); continue; } // the meter holds no value in this bin this hour
            const [ub, vb] = bv;
            const um = profile.u_mm_s[rN][k] / 1000, vm = profile.v_mm_s[rN][k] / 1000;
            const du = um - ub, dv = vm - vb;
            const angM = (Math.atan2(um, vm) * 180) / Math.PI, angB = (Math.atan2(ub, vb) * 180) / Math.PI;
            rows.push({ c, k, du, dv, mag: Math.hypot(du, dv), dAng: wrap180(angM - angB), depth: dc });
        }
        return { rB, rows };
    }
    let profStatus = '';
    function updateBuoy() {
        if (!state.ready) return;
        updateMoorings();
        if (!MAST) {
            for (const k of ['mast', 'buoyLabel', 'modelLabel', 'diffLabel']) if (objs[k]) objs[k].visible = false;
            for (const a of [...objs.arrows, ...objs.darrows, ...objs.marrows]) a.visible = false;
            objs.northLabel.position.set(HAS.dem ? (dem.meta.x0 + dem.meta.x1) / 2 : (mesh.box.x0 + mesh.box.x1) / 2, 0,
                -((HAS.dem ? dem.meta.y1 : mesh.box.y1) + 400));
            needsRender = true;
            return;
        }
        const th = THEMES[state.light ? 'light' : 'dark'];
        const s = state.exag;
        const rN = nec.rec;
        const on = state.buoy;
        const showMeas = on && state.showMeas;
        const showModel = on && rN >= 0 && state.showModel;
        const showDiff = on && rN >= 0 && state.showDiff;
        const surf = rN >= 0 ? elementSurface(rN) : { zeta: 0, h: 10 };
        th.tlut = th.tlut || speedLut(th.tracer);
        const tlut = th.tlut;
        // Mast at the meter from above the surface to the model bed there (a measured bed with a measured profile).
        const mp = objs.mast.geometry.getAttribute('position');
        const foot = METER && Number.isFinite(METER.bed) ? -METER.bed : HAS.meas && !METER ? BUOY_BED : -surf.h;
        const top = drawnZ(surf.zeta);
        mp.array.set([0, (top + 14) * s, 0, 0, drawnZ(foot) * s, 0]);
        mp.needsUpdate = true;
        objs.mast.geometry.computeBoundingSphere();
        objs.mast.material.color.set(measuredColour(0.5, state.light));
        objs.mast.visible = on;
        if (objs.beam) {
            const [be, bn] = cellAt(N_CELLS - 1);
            const bp = objs.beam.geometry.getAttribute('position');
            const by = (surf.zeta - METER.depth) * s;
            bp.array.set([0, by, 0, be, by, -bn]);
            bp.needsUpdate = true;
            objs.beam.geometry.computeBoundingSphere();
            objs.beam.material.color.set(measuredColour(0.5, state.light));
            objs.beam.visible = on && showMeas;
        }
        // Labels on either side of the mast top: measured to the left, model (or difference) to the right.
        const ly = (top + 15) * s;
        objs.buoyLabel.position.set(-12, ly, 0);
        objs.buoyLabel.visible = LEVEL ? on : showMeas; // a tide gauge's label names the staff
        objs.modelLabel.position.set(12, ly, 0);
        objs.modelLabel.visible = showModel;
        objs.diffLabel.position.set(12, ly, 0);
        objs.diffLabel.visible = showDiff;
        objs.northLabel.position.set(HAS.dem ? -8 : (mesh.box.x0 + mesh.box.x1) / 2, 0, -((HAS.dem ? dem.meta.y1 : mesh.box.y1) + 400));
        const tvB = Math.min(12, Math.max(1, 0.45 * CELL_TV * s));
        // Measured: one arrow per cell, hanging from the model surface at the buoy (or at each bin of a side-looking
        // meter's beam); true north. A bin without a value this hour draws nothing.
        const r = buoy.rec;
        const flag = r >= 0 ? buoy.flag[r] : 0;
        for (let c = 0; c < 20; c++) {
            const a = objs.arrows[c];
            const deep = c >= GOOD_CELLS;
            const bv = c < N_CELLS && r >= 0 ? buoyVec(r, c) : null;
            a.visible = showMeas && !!bv && (!deep || state.buoyDeep);
            if (!a.visible) continue;
            const [ub, vb] = bv;
            const spd = Math.hypot(ub, vb);
            const [ce, cn] = cellAt(c);
            a.position.set(ce, (surf.zeta - cellDepth(c)) * s, -cn);
            setArrow(a, spd, Math.atan2(ub, vb), tvB);
            a.userData.mat.color.set(measuredColour(spd, state.light));
            a.userData.mat.opacity = deep || flag !== 1 ? 0.3 : ARROW_ALPHA;
        }
        // Model: every MODEL_STRIDE-th layer centre, z = siglay * (h + zeta) + zeta. At the buoy it is
        // drawn first and fainter, so the measured stack reads in front.
        const D = surf.h + surf.zeta;
        const tvM = Math.min(12, Math.max(1, 0.45 * (MODEL_STRIDE * (top - drawnZ(-surf.h)) / mesh.L) * s));
        for (const a of objs.marrows) {
            a.visible = showModel;
            if (!a.visible) continue;
            const k = a.userData.layer;
            const u = profile.u_mm_s[rN][k] / 1000, v = profile.v_mm_s[rN][k] / 1000;
            const spd = Math.hypot(u, v);
            a.position.set(0, drawnZ(mesh.siglay[k] * D + surf.zeta) * s, 0);
            setArrow(a, spd, Math.atan2(u, v), tvM);
            const c = 3 * lutIndex(spd);
            a.userData.mat.color.setRGB(tlut[c], tlut[c + 1], tlut[c + 2]);
            a.userData.mat.opacity = showMeas ? MODEL_ALPHA : ARROW_ALPHA;
        }
        // Difference: model minus measured at each buoy cell, in the theme's ink.
        profStatus = '';
        let diff = null;
        if (showDiff) {
            diff = differences(rN);
            profStatus = diff.rows
                ? `<b>Difference</b> at ${fmtUtc(mesh.times[rN]).replace(/^\w+ \d+ /, '').replace(' UTC', '')}, ${MEAS_WORD} ${fmtUtc(buoy.t[diff.rB]).replace(/^\w+ \d+ /, '')}`
                : `<b>Difference</b> none at ${fmtUtc(mesh.times[rN]).replace(/^\w+ \d+ /, '')} (${METER ? "no meter record at the model's hour" : 'no unflagged buoy record within 5 min'})`;
        }
        for (let c = 0; c < 20; c++) {
            const a = objs.darrows[c];
            const row = diff && diff.rows ? diff.rows[c] : null;
            a.visible = !!(row && row.k >= 0 && (c < GOOD_CELLS || state.buoyDeep));
            if (!a.visible) continue;
            const [ce, cn] = cellAt(c);
            a.position.set(ce, (surf.zeta - cellDepth(c)) * s, -cn);
            setArrow(a, row.mag, Math.atan2(row.du, row.dv), tvB);
            a.userData.mat.color.set(diffColour(row.mag, state.light));
            a.userData.mat.opacity = c >= GOOD_CELLS ? 0.25 : DIFF_ALPHA;
        }
        renderDiffTable(diff);
        needsRender = true;
    }
    function renderDiffTable(diff) {
        const box = $('[data-diff]');
        if (!box) return;
        box.style.display = state.buoy && state.showDiff ? '' : 'none';
        const tb = box.querySelector('tbody');
        if (!diff || !diff.rows) { tb.innerHTML = '<tr><td colspan="4">No pair at this hour</td></tr>'; return; }
        tb.innerHTML = diff.rows
            .filter((w) => w.c < GOOD_CELLS || state.buoyDeep)
            .map((w) => (w.k < 0
                ? `<tr><td>${w.c + 1}</td><td>${w.k === -2 ? 'no value' : 'below model bed'}</td><td></td><td></td></tr>`
                : `<tr><td>${w.c + 1}</td><td>${w.k + 1}</td><td>${(w.mag * unitOf().f).toFixed(2)}</td><td>${w.dAng >= 0 ? '+' : ''}${w.dAng.toFixed(0)}</td></tr>`))
            .join('');
    }
    function focusBuoy() {
        // From across the Thames (bearing 250 deg, looking 70 deg) and 18 deg up, framing the model's stack at
        // the meter: arrows along the river read at full length.
        // A station's meter: its own bearing, distance and elevation (place.meter.focus), on the middle of its bins.
        if (!camera) return;
        const s = state.exag;
        const f = FOCUS;
        const mid = METER ? cellDepth(Math.floor((N_CELLS - 1) / 2)) : LEVEL ? 0 : 5;
        const [me, mn] = SIDE ? cellAt(Math.floor((N_CELLS - 1) / 2)) : [0, 0];
        const tgt = new THREE.Vector3(me, -mid * s, -mn);
        const b = ((f ? f.bearing : 250) * Math.PI) / 180;
        const dist = f ? f.dist * (narrow() ? 1.6 : 1) : narrow() ? 5200 : 3200, el = ((f ? f.el : 18) * Math.PI) / 180;
        nav.setLookAt([tgt.x + Math.sin(b) * dist * Math.cos(el), tgt.y + dist * Math.sin(el), tgt.z - Math.cos(b) * dist * Math.cos(el)], tgt);
        needsRender = true;
    }

    // ---- water level (a tide gauge's page, place.level) ----
    // The levels the page gave for the time shown (setLevel), m above local mean sea level; null where there is none.
    let lvl = { obs: null, pred: null };
    const LVL_FILL = 0.16; // the observed surface's opacity
    const LVL_LINE = { obs: 7, pred: 4 }; // the waterlines' widths, m on the ground
    // Where a level surface at z (m MSL) meets the survey: marching squares on the survey's grid, each segment a flat
    // quad `width` m wide laid on its water side, so the bank does not hide it. A level alone: low ground behind a
    // bank is outlined too, whether or not water can reach it.
    function waterline(z, width) {
        const m = dem.meta, { nx, ny } = m, a = dem.z, q = z / m.scale;
        const dx = (m.x1 - m.x0) / (nx - 1), dy = (m.y1 - m.y0) / (ny - 1), y = drawnZ(z) + 0.02;
        const pos = [];
        const pt = (i0, j0, v0, i1, j1, v1) => {
            const f = (q - v0) / (v1 - v0);
            return [m.x0 + (i0 + (i1 - i0) * f) * dx, m.y0 + (j0 + (j1 - j0) * f) * dy];
        };
        for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
            const o = j * nx + i, v0 = a[o], v1 = a[o + 1], v2 = a[o + nx + 1], v3 = a[o + nx];
            const c = (v0 > q ? 1 : 0) | (v1 > q ? 2 : 0) | (v2 > q ? 4 : 0) | (v3 > q ? 8 : 0);
            if (c === 0 || c === 15 || v0 === -32768 || v1 === -32768 || v2 === -32768 || v3 === -32768) continue;
            const p = [];
            if ((v0 > q) !== (v1 > q)) p.push(pt(i, j, v0, i + 1, j, v1));
            if ((v1 > q) !== (v2 > q)) p.push(pt(i + 1, j, v1, i + 1, j + 1, v2));
            if ((v2 > q) !== (v3 > q)) p.push(pt(i + 1, j + 1, v2, i, j + 1, v3));
            if ((v3 > q) !== (v0 > q)) p.push(pt(i, j + 1, v3, i, j, v0));
            const gx = (v1 + v2 - v0 - v3) / dx, gn = (v2 + v3 - v0 - v1) / dy; // uphill
            for (let k = 0; k + 1 < p.length; k += 2) {
                const [e0, n0] = p[k], [e1, n1] = p[k + 1], len = Math.hypot(e1 - e0, n1 - n0);
                if (!(len > 0)) continue;
                let oe = (-(n1 - n0) / len) * width, on = ((e1 - e0) / len) * width;
                if (oe * gx + on * gn > 0) { oe = -oe; on = -on; }
                pos.push(e0, y, -n0, e1, y, -n1, e1 + oe, y, -(n1 + on), e0, y, -n0, e1 + oe, y, -(n1 + on), e0 + oe, y, -(n0 + on));
            }
        }
        return new Float32Array(pos);
    }
    function updateLevel() {
        if (!LEVEL || !state.ready) return;
        const th = THEMES[state.light ? 'light' : 'dark'];
        for (const k of ['obs', 'pred']) {
            const el = root.querySelector(`[data-gk="${k}"]`);
            if (el) el.hidden = state.gauge !== 'both' && state.gauge !== k;
            const z = state.gauge === 'both' || state.gauge === k ? lvl[k] : null;
            const id = `lvl_${k}`, old = objs[id];
            const y = z == null ? null : drawnZ(z);
            if (old && old.userData.y === y && old.userData.light === state.light) continue;
            if (old) {
                world.remove(old);
                old.traverse((x) => { if (x.geometry) { x.geometry.dispose(); x.material.dispose(); } });
                objs[id] = null;
            }
            if (z == null) continue;
            const grp = new THREE.Group(), color = k === 'obs' ? th.arrow : th.ink;
            grp.userData = { y, light: state.light };
            const flat = (pos, opacity, order) => {
                const g = new THREE.BufferGeometry();
                g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
                const x = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide, transparent: true, opacity, depthWrite: false,
                    polygonOffset: order > 4, polygonOffsetFactor: -2, polygonOffsetUnits: -4 })); // a waterline over the shore under it
                x.renderOrder = order;
                grp.add(x);
            };
            const b = HAS.dem ? dem.meta : mesh.box;
            if (k === 'obs') flat(new Float32Array([b.x0, y, -b.y0, b.x1, y, -b.y0, b.x1, y, -b.y1, b.x0, y, -b.y0, b.x1, y, -b.y1, b.x0, y, -b.y1]), LVL_FILL, 4);
            if (HAS.dem) flat(waterline(z, LVL_LINE[k]), k === 'obs' ? 0.95 : 0.8, k === 'obs' ? 6 : 5);
            objs[id] = grp;
            world.add(grp);
        }
        needsRender = true;
    }

    // ---- moorings (an archived week's measured profiles, `moorings`) ----
    // Each mooring: a mast from above the surface to its deepest bin, its name, a gold arrow per bin (every stride-th,
    // so the arrows stay MOOR_GAP scene units apart at the exaggeration shown), the model's arrows at the drawn layers
    // of the element holding it, and model minus measured at each bin drawn. A mooring's record is its hourly mean
    // (centered) at or before the hour shown; the difference pairs the model's record with the mooring's same hour.
    const MOOR_GAP = 110;
    let moor = null;
    function elementAt(x, y) {
        const out = [0, 0, 0];
        for (let e = 0; e < mesh.E; e++) if (bary(e, x, y, out)) return e;
        return -1;
    }
    function setupMoorings() {
        if (!HAS.moor) return;
        const d = moorIn, step = d.uv_step_m_s || 0.02, none = d.none ?? -128;
        moor = { t0: d.t0, dt: d.step || 3600, R: d.records, list: [] };
        objs.moorGroup = new THREE.Group(); // outside `world`, as the buoy's: positions carry the exaggeration
        scene.add(objs.moorGroup);
        for (const m of d.moorings) {
            const B = m.depths.length;
            const uv = new Float32Array(d.records * B * 2);
            for (let i = 0; i < uv.length; i++) uv[i] = m.uv[i] === none ? NaN : m.uv[i] * step;
            const el = elementAt(m.e, m.n);
            const o = { e: m.e, n: m.n, depths: m.depths, binM: m.bin_m, B, uv, el, meas: [], diff: [], model: [],
                nodes: el >= 0 ? [mesh.tri[3 * el], mesh.tri[3 * el + 1], mesh.tri[3 * el + 2]] : null,
                labelText: String(m.label || m.id).replace(/ profiler$/, '') };
            for (let b = 0; b < B; b++) {
                const a = makeArrow(8); o.meas.push(a); objs.moorGroup.add(a);
                const q = makeArrow(9); o.diff.push(q); objs.moorGroup.add(q);
            }
            if (el >= 0) for (let k = 0; k < mesh.L; k++) { const a = makeArrow(7); o.model.push(a); objs.moorGroup.add(a); }
            const g = track(new THREE.BufferGeometry());
            g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3));
            o.mast = new THREE.Line(g, track(new THREE.LineBasicMaterial({ transparent: true, opacity: 0.8 })));
            objs.moorGroup.add(o.mast);
            moor.list.push(o);
        }
        wireMoorTips();
    }
    // A mooring's name in a tooltip while the pointer is within 10 px of its line on screen (a tap on a touch screen),
    // so the names stay out of the view until asked for.
    function moorUnder(ev) {
        const r = renderer.domElement.getBoundingClientRect();
        const px = ev.clientX - r.left, py = ev.clientY - r.top;
        const v = new THREE.Vector3();
        const scr = (p) => { v.set(p[0], p[1], p[2]).project(camera); return v.z > 1 ? null : [(v.x + 1) / 2 * r.width, (1 - v.y) / 2 * r.height]; };
        let best = null, bestD = 10;
        for (const o of moor.list) {
            if (!o.mast.visible || !o.ends) continue;
            const a = scr(o.ends[0]), b = scr(o.ends[1]);
            if (!a || !b) continue;
            const ux = b[0] - a[0], uy = b[1] - a[1], L2 = ux * ux + uy * uy;
            const t = L2 ? Math.min(1, Math.max(0, ((px - a[0]) * ux + (py - a[1]) * uy) / L2)) : 0;
            const d = Math.hypot(px - (a[0] + t * ux), py - (a[1] + t * uy));
            if (d < bestD) { bestD = d; best = o; }
        }
        return best;
    }
    function wireMoorTips() {
        const cv = renderer.domElement, tip = $('.pqp-tip');
        if (!tip) return;
        const hide = () => { tip.hidden = true; };
        const show = (ev) => {
            const o = moorUnder(ev);
            if (!o) { hide(); return; }
            const r = root.getBoundingClientRect();
            tip.textContent = o.labelText;
            tip.style.left = `${ev.clientX - r.left}px`;
            tip.style.top = `${ev.clientY - r.top}px`;
            tip.hidden = false;
        };
        cv.addEventListener('pointermove', (ev) => { if (ev.pointerType === 'mouse') (ev.buttons ? hide() : show(ev)); });
        cv.addEventListener('pointerleave', hide);
        cv.addEventListener('click', (ev) => { if (ev.pointerType !== 'mouse') show(ev); });
    }
    const moorRecord = (t) => (t == null || !moor || t < moor.t0 ? -1 : Math.min(moor.R - 1, Math.floor((t - moor.t0) / moor.dt)));
    function updateMoorings() {
        if (!moor) return;
        const s = state.exag, rN = nec.rec, rM = moorRecord(state.t);
        const rD = rN >= 0 ? moorRecord(mesh.times[rN]) : -1; // the mooring's hour at the model's record
        const any = state.profiles !== 'none';
        const showMeas = state.showMeas && rM >= 0, showModel = state.showModel && rN >= 0, showDiff = state.showDiff && rD >= 0;
        const th = THEMES[state.light ? 'light' : 'dark'];
        th.tlut = th.tlut || speedLut(th.tracer);
        const li = mesh.layerIndex;
        for (const o of moor.list) {
            // The model's surface and depth at the element (its nodes' means); at rest without one.
            let zeta = 0, h = 0;
            if (o.nodes && rN >= 0) {
                zeta = o.nodes.reduce((a, i) => a + mesh.zeta[rN * mesh.N + i] / 1000, 0) / 3;
                h = o.nodes.reduce((a, i) => a + mesh.h[i], 0) / 3;
            }
            const D = h + zeta, last = o.depths[o.B - 1] + o.binM;
            const top = zeta * s + 6 * MOOR_GAP;
            const mp = o.mast.geometry.getAttribute('position');
            mp.array.set([o.e, top, -o.n, o.e, (zeta - Math.max(last, h)) * s, -o.n]);
            mp.needsUpdate = true;
            o.mast.geometry.computeBoundingSphere();
            o.mast.material.color.set(measuredColour(0.5, state.light));
            o.mast.visible = any;
            o.ends = [[o.e, top, -o.n], [o.e, (zeta - Math.max(last, h)) * s, -o.n]];
            const stride = Math.max(1, Math.ceil(MOOR_GAP / (o.binM * s)));
            const tv = Math.max(1, 0.45 * stride * o.binM * s);
            // The drawn band (interfaces at the element's first node) holding a depth below the surface, or -1.
            const band = (z) => {
                for (let k = 0; k < mesh.L; k++) {
                    if (z >= -mesh.siglev(k, o.nodes[0]) * D && z < -mesh.siglev(k + 1, o.nodes[0]) * D) return k;
                }
                return -1;
            };
            for (let b = 0; b < o.B; b++) {
                const a = o.meas[b], q = o.diff[b];
                a.visible = q.visible = false;
                if (b % stride) continue;
                const y = (zeta - o.depths[b]) * s;
                const ub = showMeas ? o.uv[(rM * o.B + b) * 2] : NaN, vb = showMeas ? o.uv[(rM * o.B + b) * 2 + 1] : NaN;
                if (Number.isFinite(ub)) {
                    const spd = Math.hypot(ub, vb);
                    a.position.set(o.e, y, -o.n);
                    setArrow(a, spd, Math.atan2(ub, vb), tv);
                    a.userData.mat.color.set(measuredColour(spd, state.light));
                    a.userData.mat.opacity = ARROW_ALPHA;
                    a.visible = true;
                }
                const ud = showDiff && o.nodes ? o.uv[(rD * o.B + b) * 2] : NaN, vd = showDiff && o.nodes ? o.uv[(rD * o.B + b) * 2 + 1] : NaN;
                const k = Number.isFinite(ud) ? band(o.depths[b]) : -1;
                if (k >= 0) {
                    const ix = (rN * mesh.L + k) * mesh.E + o.el;
                    const du = mesh.u[ix] / 1000 - ud, dv = mesh.v[ix] / 1000 - vd, mag = Math.hypot(du, dv);
                    q.position.set(o.e, y, -o.n);
                    setArrow(q, mag, Math.atan2(du, dv), tv);
                    q.userData.mat.color.set(diffColour(mag, state.light));
                    q.userData.mat.opacity = DIFF_ALPHA;
                    q.visible = true;
                }
            }
            // Model: the drawn layers' u, v at the element, each at its model layer's center (the band's top layer:
            // the band's top plus half of one model layer, the band holding li[k + 1] - li[k] of them).
            for (let k = 0; k < o.model.length; k++) {
                const a = o.model[k];
                a.visible = showModel;
                if (!a.visible) continue;
                const s0 = mesh.siglev(k, o.nodes[0]), s1 = mesh.siglev(k + 1, o.nodes[0]);
                const nIn = li ? Math.max(1, (k + 1 < li.length ? li[k + 1] : mesh.modelLayers) - li[k]) : 1;
                const sc = s0 + (s1 - s0) / (2 * nIn);
                const ix = (rN * mesh.L + k) * mesh.E + o.el;
                const u = mesh.u[ix] / 1000, v = mesh.v[ix] / 1000, spd = Math.hypot(u, v);
                a.position.set(o.e, (sc * D + zeta) * s, -o.n);
                setArrow(a, spd, Math.atan2(u, v), Math.max(1, Math.min(0.9 * MOOR_GAP, (0.45 * Math.abs(s1 - s0) * D * s) / nIn)));
                const c = 3 * lutIndex(spd);
                a.userData.mat.color.setRGB(th.tlut[c], th.tlut[c + 1], th.tlut[c + 2]);
                a.userData.mat.opacity = showMeas ? MODEL_ALPHA : ARROW_ALPHA;
            }
        }
        const box = $('[data-diff]');
        if (box) box.style.display = state.showDiff ? '' : 'none';
        needsRender = true;
    }

    // ---- mesh opacity (the panel's Mesh opacity scales the theme's edge alpha; MESH_OPACITY is the theme's own) ----
    function edgeAlpha(th) { return Math.min(1, (th.edgeAlpha * state.meshOpacity) / MESH_OPACITY); }
    function edgeOpacity() {
        const a = edgeAlpha(THEMES[state.light ? 'light' : 'dark']);
        for (const k of ['cellEdges', 'curtainEdges', 'nbedEdges']) if (objs[k]) objs[k].material.opacity = a;
        needsRender = true;
    }

    // ---- theme ----
    function applyThemeScene() {
        const th = THEMES[state.light ? 'light' : 'dark'];
        th.lut = th.lut || speedLut(th.ramp);
        scene.background = new THREE.Color(th.bg);
        objs.hemi.intensity = state.light ? 1.9 : 1.4;
        objs.sun.intensity = state.light ? 1.3 : 1.6;
        if (HAS.dem) demColours();
        if (objs.secLine) buildSecLine(); // the line's color and its handles'
        nbedColours();
        objs.nbedEdges.material.color.setRGB(...th.edge);
        objs.nbedEdges.material.opacity = edgeAlpha(th);
        trackColours();
        for (const k of Object.keys(LABELS)) {
            const old = objs[k];
            const fresh = textSprite(...LABELS[k]);
            fresh.position.copy(old.position);
            fresh.visible = old.visible;
            scene.remove(old); old.material.map.dispose(); old.material.dispose();
            objs[k] = fresh; scene.add(fresh);
        }
    }
    // ---- time ----
    function applyTime() {
        if (!state.ready) return;
        const t = state.t;
        const parts = [];
        // NECOFS: hourly records.
        const rN = t == null ? -1 : latestAtOrBefore(mesh.times, t);
        if (rN !== nec.rec || (LEVEL && t !== nec.t)) { // a tide gauge's page: the surface moves within the hour
            nec.rec = rN;
            nec.t = t;
            nec.zl = rN >= 0 ? levelZ(rN) : null;
            updateCells(); updateCurtain(); updateLines();
        }
        parts.push(`<b>${MODEL}</b> ${rN >= 0 ? fmtUtc(mesh.times[rN]) : 'no record yet'}`);
        // Measured profile: its own records, when the page has one.
        let rB = t == null ? -1 : latestAtOrBefore(buoy.t, t);
        // A station meter's record holds only `maxAge` seconds: past it the hour has no measurement (a gap shows).
        if (METER && METER.maxAge && rB >= 0 && t - buoy.t[rB] >= METER.maxAge) rB = -1;
        buoy.rec = rB;
        const fl = rB >= 0 ? buoy.flag[rB] : 0;
        const flagTxt = fl === 1 ? '' : fl === 3 ? ', flag 3 suspect' : fl === 4 ? ', flag 4 fail' : '';
        // The record's clock time, and its day too when that is not the hour shown (past the buoy's last record).
        const dayOf = (x) => fmtUtc(x).replace(/ \d\d:\d\d UTC$/, '');
        const bAt = rB >= 0 ? (dayOf(buoy.t[rB]) === dayOf(t) ? fmtUtc(buoy.t[rB]).replace(/^\w+ \d+ /, '') : fmtUtc(buoy.t[rB])) : '';
        const noRec = METER && buoy.t.length && t != null && t >= buoy.t[0] ? 'no record this hour' : 'no record yet';
        if (LEVEL) parts.push(`<b>Gauge</b> ${lvl.obs != null && t != null ? fmtUtc(t).replace(/^\w+ \d+ /, '') : 'no observation'}`);
        if (HAS.meas) parts.push(`<b>Measured</b> ${rB >= 0 ? bAt + flagTxt : noRec}`);
        const rM = moorRecord(t);
        if (moor) parts.push(`<b>Moorings</b> ${rM >= 0 ? fmtUtc(moor.t0 + rM * moor.dt).replace(/^\w+ \d+ /, '') : 'no record yet'}`);
        updateBuoy();
        updateLevel();
        // Tracks: their own record step from the track t0, and only within their own hours (which may be fewer than
        // the model's window). Tracks that share no hour with the window say nothing.
        const m = trk ? trk.meta : { t0: 0, records: 0, record_step_s: 1 };
        const kT = t == null || !trk ? -1 : Math.floor((t - m.t0) / m.record_step_s);
        const lastK = Math.min(m.records - 1, Math.round((mesh.times[mesh.times.length - 1] - m.t0) / m.record_step_s));
        if (trk) trk.rec = kT < 0 || kT > lastK ? -1 : kT;
        const trkInWindow = !!trk && lastK >= 0 && m.t0 + lastK * m.record_step_s >= mesh.times[0];
        const [d0, d1] = [dayOf(m.t0), dayOf(m.t0 + lastK * m.record_step_s)];
        const trkDays = d0 === d1 ? d0 : `${d0} to ${d1}`;
        if (trkInWindow) parts.push(`<b>Tracks</b> ${trk.rec >= 0 ? fmtUtc(m.t0 + trk.rec * m.record_step_s).replace(/^\w+ \d+ /, '') : kT > lastK ? `${trkDays} only` : 'no record yet'}`);
        updateTracks();
        if (profStatus) parts.push(profStatus);
        // Outside the window one plain line replaces the per-source times (which would all read the same).
        const t0 = mesh.times[0], t1 = mesh.times[mesh.times.length - 1];
        const inWindow = t != null && t >= t0 && t <= t1 + 3600;
        const day = (x) => fmtUtc(x).replace(/ \d\d:\d\d UTC$/, '');
        statusEl.innerHTML = inWindow || t == null ? parts.join(' &nbsp;|&nbsp; ')
            : `<span class="pqp-out">3D data cover ${day(t0)} to ${day(t1)} UTC; ${t < t0 ? (LEVEL ? 'the gauge alone is shown' : 'nothing to show yet') : 'showing their last hour'}.</span>`;
        needsRender = true;
    }

    // ---- public API ----
    return {
        setTime(t) {
            if (state.disposed || typeof t !== 'number' || !isFinite(t)) return;
            state.t = t;
            applyTime();
        },
        /** A tide gauge's levels at the time setTime gives (place.level): { obs, pred }, m above local mean sea level, or
         * null where there is none (an hour without an observation draws no gold surface). Call before setTime. */
        setLevel(v) {
            if (state.disposed || !LEVEL) return;
            const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
            lvl = { obs: num(v && v.obs), pred: num(v && v.pred) };
            updateLevel();
        },
        /** At the time shown, the model at the element holding the origin: its surface (m above the model's mean sea
         * level, at that time), the record its currents are from, and its top layer's u, v (m/s). Null before the data
         * load and outside the model's window. */
        surfaceNow() {
            const t = state.t;
            if (!state.ready || !profile || t == null || nec.rec < 0 || t > mesh.times[mesh.T - 1]) return null;
            const r = nec.rec;
            return { zeta: elementSurface(r).zeta, tCurrent: mesh.times[r], uv: [profile.u_mm_s[r][0] / 1000, profile.v_mm_s[r][0] / 1000] };
        },
        setUnits(u) {
            if (state.disposed || !(u in UNITS)) return;
            unit = u;
            applyUnits();
            if (state.ready) applyTime(); // the difference table
        },
        /** At the time shown, per measured cell: its depth (m below the surface), the measured u, v (m/s; null where
         * the hour holds no value) and the model's u, v in the layer holding that depth at the element holding the
         * origin (null below the model's bed or with no model hour), that layer's number (1 at the surface, 0 for none)
         * and its top and bottom depths (m, null for none); with the model's and the measurement's times.
         * Null before the data load or without a mast. */
        cellsNow() {
            if (!state.ready || !MAST || !profile) return null;
            const rN = nec.rec, rB = buoy.rec;
            let lev = null;
            if (rN >= 0) {
                const { zeta, h } = elementSurface(rN);
                lev = (k) => -mesh.siglev(k, profile.nodes[0]) * (h + zeta);
            }
            const rows = [];
            for (let c = 0; c < N_CELLS; c++) {
                const depth = cellDepth(c);
                let model = null, layer = -1;
                if (lev) for (let q = 0; q < mesh.L; q++) if (depth >= lev(q) && depth < lev(q + 1)) { layer = q; break; }
                if (layer >= 0) model = [profile.u_mm_s[rN][layer] / 1000, profile.v_mm_s[rN][layer] / 1000];
                rows.push({
                    cell: c + 1, depth, meas: rB >= 0 ? buoyVec(rB, c) : null, model, layer: layer + 1,
                    layerTop: layer >= 0 ? lev(layer) : null, layerBot: layer >= 0 ? lev(layer + 1) : null,
                });
            }
            return { tModel: rN >= 0 ? mesh.times[rN] : null, tMeas: rB >= 0 ? buoy.t[rB] : null, rows };
        },
        /** The panel's choices and the camera ([x, y, z] of the eye and of its target, scene metres), for a link. */
        getState() {
            const s = {};
            for (const k of PANEL_KEYS) s[k] = state[k];
            const c = !camera ? pendingCam
                : camMoved ? [...nav.getPosition().toArray(), ...nav.getTarget().toArray()] : null;
            if (c) s.cam = c.map((v) => Math.round(v));
            return s;
        },
        /** Restore what getState returned (any part of it); unknown or invalid values are ignored. */
        setState(s) {
            if (state.disposed || !s) return;
            for (const k of PANEL_KEYS) {
                if (s[k] === undefined) continue;
                const inp = root.querySelector(`[data-k="${k}"]`);
                if (!inp) continue;
                if (k === 'land') { // 0: not chosen; a choice is held to the water's exaggeration when drawn
                    const v = Number(s.land);
                    if (Number.isFinite(v) && v >= 0) { state.land = Math.min(v, EXAG_MAX); onControl(k); }
                    continue;
                }
                if (inp.type === 'checkbox') { state[k] = !!s[k]; inp.checked = state[k]; }
                else if (inp.type === 'range') {
                    const v = Number(s[k]);
                    if (!Number.isFinite(v)) continue;
                    state[k] = Math.min(Number(inp.max), Math.max(Number(inp.min), v));
                    inp.value = String(state[k]);
                } else {
                    const val = k === 'cells' && s[k] === 'surface' ? 'level' : s[k]; // Surface became Levels at 0%
                    if (![...inp.options].some((o) => o.value === String(val))) continue;
                    state[k] = String(val);
                    inp.value = state[k];
                }
                onControl(k);
            }
            if (Array.isArray(s.cam) && s.cam.length === 6 && s.cam.every(Number.isFinite)) {
                if (camera) applyCam(s.cam);
                else pendingCam = s.cam.slice();
            }
        },
        /** The Depth slider's top (m), from the model's deepest node; null until the data are in. */
        depthMax() {
            const d = root.querySelector('[data-k="depth"]');
            return state.ready && d ? Number(d.max) : null;
        },
        /** Whether the view can draw streamlines (their files are named), drawn or not. */
        hasLines() { return !!(sl || linesSrc); },
        /** The opening view (the Home key's); the camera is then left out of getState until moved again. */
        resetView() {
            if (state.disposed || !camera) return;
            resetView();
            camMoved = false;
        },
        /** With true, the next drag on the survey grid draws a new line (onTrackEdit) instead of turning the camera;
         * a drag off the grid still turns it. The page ends the mode. */
        drawTrack(on) {
            if (state.disposed) return;
            drawMode = !!on && !!onTrackEdit;
            if (renderer) renderer.domElement.style.cursor = drawMode ? 'crosshair' : '';
        },
        /** The camera's eye and target, [x, y, z, x, y, z] in scene meters (x east, z south), moved or not. */
        getView() {
            return camera && nav ? [...nav.getPosition().toArray(), ...nav.getTarget().toArray()] : null;
        },
        /** A line to draw over the survey seabed: [[east, north], ...] in meters, or null. */
        setTrack(points) {
            if (state.disposed) return;
            secLine = Array.isArray(points) ? points.map((q) => [Number(q[0]), Number(q[1])]).filter((q) => q.every(Number.isFinite)) : null;
            root.querySelectorAll('[data-trk]').forEach((x) => { x.hidden = !secLine || secLine.length < 2; });
            if (world) buildSecLine();
        },
        timeRange() {
            return mesh ? { t0: mesh.times[0], t1: mesh.times[mesh.times.length - 1] } : null;
        },
        setTheme(light) {
            if (state.disposed) return;
            state.light = !!light;
            // The surface cells' opacity: enough that the field's colours read over the shaded bed on either ground.
            state.cellOpacity = 0.65;
            applyThemeCss();
            if (!state.ready) return;
            applyThemeScene();
            updateCells(); updateCurtain(); updateTracks(); updateBuoy(); updateLevel(); updateLines();
            needsRender = true;
        },
        dispose() {
            if (state.disposed) return;
            state.disposed = true;
            cancelAnimationFrame(raf);
            if (ro) ro.disconnect();
            if (nav) nav.dispose();
            if (scene) {
                scene.traverse((o) => {
                    if (o.geometry) o.geometry.dispose();
                    const ms = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
                    for (const m of ms) { if (m.map) m.map.dispose(); m.dispose(); }
                });
            }
            for (const d of disposables) if (d && d.dispose) d.dispose();
            if (renderer) {
                renderer.dispose();
                renderer.forceContextLoss();
            }
            root.remove();
            mesh = nec = dem = trk = buoy = profile = null;
        },
    };
}
