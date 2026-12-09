/** The page's "as of" time: one cursor for the map's fields and every chart, shown across the top of a waterway page,
 * above the map and the table.
 *
 * The row is the view's window: hours (a day or two weeks back to 72h ahead, for the forecast and the currents) or
 * days (the last 90, for the satellite history), with a needle for the time and a shaded band for the span the frame
 * on the map covers (a 7-day composite, a day, a 2h model step). Its dates are under it, the moon's phases over it
 * (time-axis.ts, shared with the other pages' sliders). Past solid, forecast dotted; no accent colour.
 * The cursor is kept as hours from now, so "+5h" stays five hours ahead as the clock moves; 0 is live now.
 *
 * Earlier dates: a date field, day steps, and steps past the row's start move the row to a date window, the days
 * around the date asked for (3 either side on the hours scale, 14 on the days scale). Each layer and plot shows what
 * its source holds for that time and nothing in its place. "now" returns to the row ending at now. */

import { axisHtml, pct, setPlayButton } from "@lhzn-io/timecharts/time-axis";
import { zoned } from "@lhzn-io/timecharts/dst";

export type ScaleKind = "hours" | "days";

interface Scale {
  past: number; // hours back
  ahead: number; // hours ahead
  step: number; // hours per step
  playMs: number; // milliseconds per step when playing
}

const SCALES: Record<ScaleKind, Scale> = {
  hours: { past: 24, ahead: 72, step: 1, playMs: 450 },
  days: { past: 89 * 24, ahead: 0, step: 24, playMs: 220 },
};

/** A date window's half width, hours: 3 days on the hours scale, 14 on the days scale. */
const WINDOW: Record<ScaleKind, number> = { hours: 72, days: 14 * 24 };
/** The earliest time the row goes back to (epoch seconds): the start of the hourly model record the stations' plots
 * fall back on (HRRR, 2024-01-01). A page may set another (setEarliest). */
let earliest = Date.UTC(2024, 0, 1) / 1000;

let scale: ScaleKind = "hours";
let offset = 0; // hours from now
/** The middle of the date window (epoch seconds, on the hour), or null for the row ending at now's reach. */
let anchor: number | null = null;
let frame = { back: 0, ahead: 0 }; // the span the map's frame covers, in hours around the cursor
let playing = 0;
let root: HTMLElement | null = null;
let builtHour = 0; // the hour the row was last built at
const listeners = new Set<(t: number | null) => void>();
const builders = new Set<() => void>(); // rows that share the detail row's scale, redrawn when it changes

const fmtClock = zoned(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric" }));
const fmtFull = zoned(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric" }));
const fmtDay = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" });
const fmtDayYear = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric" });
const fmtWeekday = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short" });
const isoDay = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });

const nowHour = () => Math.round(Date.now() / 3.6e6) * 3600;

/** The row's first and last offsets, hours from now: the scale's reach, or the date window. */
function bounds(): [number, number] {
  const s = SCALES[scale];
  if (anchor == null) return [-s.past, s.ahead];
  const mid = Math.round((anchor - nowHour()) / 3600 / s.step) * s.step;
  const w = WINDOW[scale];
  return [mid - w, Math.min(s.ahead, mid + w)];
}

/** Epoch seconds of the cursor, or null when it is at now. */
export function asOf(): number | null {
  return offset === 0 ? null : Math.round(Date.now() / 3.6e6 + offset) * 3600;
}

export function onAsOf(fn: (t: number | null) => void): void {
  listeners.add(fn);
}

/** The detail row's window: its scale and its first and last hour (epoch seconds), for rows drawn on the same scale. */
export function detailWindow(): { scale: ScaleKind; t0: number; t1: number } {
  const [lo, hi] = bounds();
  const now = nowHour();
  return { scale, t0: now + lo * 3600, t1: now + hi * 3600 };
}

/** Call fn whenever the detail row is rebuilt (a new scale or reach), and once now if the row exists. */
export function onBuild(fn: () => void): void {
  builders.add(fn);
  if (root) fn();
}

/** The time rows' element, for a row placed with them (under the time row). */
export function timelineRoot(): HTMLElement | null {
  return root;
}

function set(h: number): void {
  const s = SCALES[scale];
  const [lo, hi] = bounds();
  offset = Math.max(lo, Math.min(hi, Math.round(h / s.step) * s.step));
  sync();
  const t = asOf();
  listeners.forEach((fn) => fn(t));
}

/** Switch between the hours scale (currents, no layer) and the days scale (satellite history). The cursor keeps
 * its time where the new scale holds it, and is clamped otherwise. */
export function setScale(kind: ScaleKind): void {
  if (kind === scale) return;
  stop();
  scale = kind;
  if (root) build();
  set(offset);
}

/** How far back the hours scale reaches: two weeks in the Wind view (its strip spans them), a day elsewhere. */
export function setHoursBack(h: number): void {
  if (SCALES.hours.past === h) return;
  SCALES.hours.past = h;
  if (scale !== "hours" || anchor != null) return; // a date window keeps its days
  if (root) build();
  set(offset);
}

/** How far ahead the hours scale reaches: 3 days, or 7 on the next 48 hours plot page with "7 days" on. */
export function setHoursAhead(h: number): void {
  if (SCALES.hours.ahead === h) return;
  SCALES.hours.ahead = h;
  if (scale !== "hours") return;
  if (root) build();
  set(offset);
}

/** The earliest time the row goes back to (epoch seconds). */
export function setEarliest(t: number): void {
  earliest = t;
  if (root) sync();
}

/** The cursor and its scale, for links ("-6h", "-30d"); `window` when the row is a date window. */
export function position(): { offset: number; scale: ScaleKind; window: boolean } {
  return { offset, scale, window: anchor != null };
}

/** An hour in UTC as a link writes it: "20260914T1400Z". */
const utcStamp = (t: number) => new Date(t * 1000).toISOString().slice(0, 13).replace(/-/g, "") + "00Z";

/** The cursor as a link writes it: the hour in UTC ("20260914T1400Z"), so a shared link opens on the same hour
 * whenever it is followed (an older link's "-6h" or "-30d" moves with the clock); "" at now. */
export function linkTime(): string {
  return offset === 0 ? "" : utcStamp(asOf()!);
}

/** A linked time and the scale it belongs on, or null. Two forms that cannot be read as each other: hours or days
 * from now ("-6h", "+12h", "-30d", as the Sound's links), and an hour in UTC ("20261127T0400Z", as the AquaFort
 * dashboard's links). An hour in UTC older than the hours scale's reach is on the days scale. */
export function parseLinkTime(v: string | null | undefined, now = Date.now()): { hours: number; scale: ScaleKind } | null {
  const s = (v ?? "").replace(/^ /, "+"); // a "+" in a query string reads as a space
  const rel = /^([+-]?\d+)([hd])$/.exec(s);
  if (rel) return { hours: Number(rel[1]) * (rel[2] === "d" ? 24 : 1), scale: rel[2] === "d" ? "days" : "hours" };
  const abs = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)?Z$/.exec(s);
  if (!abs) return null;
  const hours = Math.round((Date.UTC(+abs[1], +abs[2] - 1, +abs[3], +abs[4], +(abs[5] ?? 0)) - now) / 3.6e6);
  return { hours, scale: hours < -SCALES.hours.past ? "days" : "hours" };
}

/** Move the cursor (hours from now), clamped to the current row: a link opening the page at a time. */
export function setOffset(h: number): void {
  set(h);
}

/** Move the cursor to a time (epoch seconds), on the row ending at now where its reach holds the time, otherwise on a
 * date window around it. Not before the earliest time, nor past the scale's reach ahead. */
export function goTo(t: number): void {
  if (playing) stop();
  const s = SCALES[scale];
  const now = nowHour();
  const h = Math.round((Math.max(earliest, t) - now) / 3600);
  const next = h >= -s.past ? null : now + h * 3600; // later than now's reach: the row ending at now clamps it
  if (next !== anchor || !root) {
    anchor = next;
    if (root) build();
  }
  set(h);
}

/** Step the cursor by `dh` hours, onto a date window when the step leaves the row. */
function shift(dh: number): void {
  const [lo, hi] = bounds();
  const h = offset + dh;
  if (h >= lo && h <= hi) set(h);
  else goTo(nowHour() + h * 3600);
}

/** Back to the row ending at now, at now. */
function toNow(): void {
  stop();
  if (anchor != null) {
    anchor = null;
    if (root) build();
  }
  set(0);
}

/** The span the map's frame covers, in hours before and after the cursor (0, 0: none drawn). */
export function setFrame(back: number, ahead: number): void {
  frame = { back, ahead };
  sync();
}

/** The time, short: the clock hour and how far from now, signed ("10 PM −13.7d", "7 PM +5h"); the date is on the
 * track beneath. With the weekday where the time is the page's only statement of it (a plot page): "Thu 7 PM +5h".
 * On the days scale, the date ("Oct 15 −13d"). In a date window, the date in full ("Sun, Sep 14, 10 AM"). */
let weekday = false;
export function showWeekday(on: boolean): void {
  weekday = on;
  sync();
}
function label(): string {
  const t = new Date((asOf() ?? Date.now() / 1000) * 1000);
  if (offset === 0) return `now, ${weekday ? `${fmtWeekday.format(t)} ` : ""}${fmtClock.format(t)}`;
  const year = t.getUTCFullYear() !== new Date().getUTCFullYear();
  if (anchor != null) return scale === "days" || year ? fmtDayYear.format(t) + (scale === "days" ? "" : ` ${fmtClock.format(t)}`) : fmtFull.format(t);
  const sign = offset < 0 ? "−" : "+";
  if (scale === "days") return `${fmtDay.format(t)} ${sign}${Math.round(Math.abs(offset) / 24)}d`;
  const h = Math.abs(offset);
  return `${weekday ? `${fmtWeekday.format(t)} ` : ""}${fmtClock.format(t)} ${sign}${h < 48 ? `${h}h` : `${(h / 24).toFixed(1)}d`}`;
}

/** The time in full, for screen readers and the label's hover text: "Wed, Oct 15, 10 PM, 13.7 days ago". */
function fullLabel(): string {
  if (offset === 0) return "now";
  const t = new Date((asOf() ?? 0) * 1000);
  const h = Math.abs(offset);
  const far = scale === "days" || h >= 48 ? `${(h / 24).toFixed(scale === "days" ? 0 : 1)} days` : `${h} hours`;
  const when = scale === "days" ? (anchor != null ? fmtDayYear : fmtDay).format(t) : `${fmtFull.format(t)}${anchor != null ? `, ${t.getUTCFullYear()}` : ""}`;
  return `${when}, ${offset < 0 ? `${far} ago` : `in ${far}`}`;
}

/** Position on the detail row (0..1) of an offset in hours. */
const dx = (h: number) => {
  const [lo, hi] = bounds();
  return (h - lo) / (hi - lo);
};

function sync(): void {
  if (!root) return;
  const s = SCALES[scale];
  const [lo, hi] = bounds();
  const range = root.querySelector<HTMLInputElement>(".tl-range")!;
  range.value = String(offset);
  range.setAttribute("aria-valuetext", fullLabel());
  const lab = labEl!; // held, not looked up: a plot page shows it in the top bar
  lab.textContent = label();
  lab.title = fullLabel();
  lab.classList.toggle("is-now", offset === 0);
  nowEl!.hidden = offset === 0 && anchor == null;
  root.classList.toggle("tl-window", anchor != null);
  const t = asOf() ?? Date.now() / 1000;
  const first = (t - earliest) / 3600; // hours the cursor stands after the earliest time
  const unit = scale === "days" ? "d" : "h";
  root.querySelectorAll<HTMLButtonElement>(".tl-step").forEach((b) => {
    const back = b.dataset.dir === "-1";
    b.textContent = `${back ? "−" : "+"}${s.step === 24 ? 1 : s.step}${unit}`;
    b.setAttribute("aria-label", `${back ? "Back" : "Ahead"} one ${scale === "days" ? "day" : "hour"}`);
    b.disabled = back ? first < s.step : offset >= s.ahead;
  });
  // Day steps on the hours scale (the days scale's own steps are a day).
  root.querySelectorAll<HTMLButtonElement>(".tl-day").forEach((b) => {
    const back = b.dataset.dir === "-1";
    b.hidden = scale === "days";
    b.disabled = back ? first < 24 : offset + 24 > s.ahead;
  });
  // The date field, left alone while the reader is in it: setting its value or limits resets a day half typed.
  const date = dateEl!;
  if (document.activeElement !== date) {
    const min = isoDay.format(new Date(earliest * 1000));
    const max = isoDay.format(new Date((Date.now() / 1000 + Math.max(0, s.ahead) * 3600) * 1000));
    if (date.min !== min) date.min = min;
    if (date.max !== max) date.max = max;
    date.value = isoDay.format(new Date(t * 1000));
  }
  const f0 = Math.max(lo, offset - frame.back);
  const f1 = Math.min(hi, offset + frame.ahead);
  const band = root.querySelector<HTMLElement>(".tl-frame")!;
  band.hidden = f1 <= f0;
  band.style.left = pct(dx(f0));
  band.style.width = pct(dx(f1) - dx(f0));
  root.querySelector<HTMLElement>(".tl-needle")!.style.left = pct(dx(offset));
  root.querySelector<HTMLElement>(".tl-knob")!.style.left = pct(dx(offset));
  setPlayButton(root.querySelector<HTMLButtonElement>(".tl-play")!, !!playing);
}

function stop(): void {
  window.clearInterval(playing);
  playing = 0;
  sync();
}

/** Play forward a step at a time to the end of the row, then wrap to its start. */
function play(): void {
  const s = SCALES[scale];
  playing = window.setInterval(() => {
    const [lo, hi] = bounds();
    set(offset >= hi ? lo : offset + s.step);
  }, s.playMs);
  sync();
}

/** The detail row's ticks, dates and moons (time-axis.ts): every 6h and each local midnight on the hours scale, every
 * week and each month's 1st on the days scale; the forecast's fainter. */
function build(): void {
  const s = SCALES[scale];
  const [lo, hi] = bounds();
  const detail = root!.querySelector<HTMLElement>(".tl-track")!;
  detail.style.setProperty("--tl-now", pct(Math.min(1, Math.max(0, dx(0)))));
  const now = nowHour();
  builtHour = now;
  root!.querySelector<HTMLElement>(".tl-ticks")!.innerHTML = axisHtml(now + lo * 3600, now + hi * 3600, now);
  const range = root!.querySelector<HTMLInputElement>(".tl-range")!;
  range.min = String(lo);
  range.max = String(hi);
  range.step = String(s.step);
  range.setAttribute("aria-label", scale === "days" ? "Days back" : "Hours from now");
  builders.forEach((fn) => fn());
}

/** The time row: play, the track with its dates, and the time with its steps in a fixed slot. */
let labEl: HTMLElement | null = null;
let nowEl: HTMLButtonElement | null = null;
let dateEl: HTMLInputElement | null = null;

export function mountTimeline(box: HTMLElement): void {
  if (root) return;
  root = document.createElement("div");
  root.className = "timeline";
  root.setAttribute("role", "group");
  root.setAttribute("aria-label", "Time for the map and charts");
  root.innerHTML = `<div class="tl-row"><button type="button" class="tl-play"></button>
      <div class="tl-track"><span class="tl-ticks" aria-hidden="true"></span><i class="tl-frame" aria-hidden="true"></i><i class="tl-needle" aria-hidden="true"></i><i class="tl-knob" aria-hidden="true"></i>
        <input class="tl-range" type="range" value="0"></div>
      <span class="tl-slot"><button type="button" class="tl-day" data-dir="-1" aria-label="Back one day">−1d</button><button type="button" class="tl-step" data-dir="-1"></button><button type="button" class="tl-step" data-dir="1"></button><button type="button" class="tl-day" data-dir="1" aria-label="Ahead one day">+1d</button><span class="tl-label" aria-live="polite"></span><input class="tl-date" type="date" aria-label="Go to date" title="Go to a date"><button type="button" class="tl-now" hidden>now</button></span></div>`;
  box.appendChild(root);
  labEl = root.querySelector<HTMLElement>(".tl-label");
  nowEl = root.querySelector<HTMLButtonElement>(".tl-now");
  dateEl = root.querySelector<HTMLInputElement>(".tl-date");
  build();
  const range = root.querySelector<HTMLInputElement>(".tl-range")!;
  range.addEventListener("input", () => {
    if (playing) stop();
    set(Number(range.value));
  });
  // Keys: Page Up and Page Down, or Shift with an arrow, a day (a week on the days scale); an arrow at the row's start
  // steps on into a date window.
  range.addEventListener("keydown", (e) => {
    const s = SCALES[scale];
    const back = e.key === "ArrowLeft" || e.key === "ArrowDown" || e.key === "PageDown";
    const ahead = e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "PageUp";
    if (!back && !ahead) return;
    const day = e.key.startsWith("Page") || e.shiftKey;
    const [lo] = bounds();
    if (!day && !(back && offset <= lo)) return; // the range's own step
    e.preventDefault();
    if (playing) stop();
    const big = scale === "days" ? 7 * 24 : 24; // a week on the days scale
    shift((back ? -1 : 1) * (day ? big : s.step));
  });
  root.querySelector<HTMLButtonElement>(".tl-play")!.addEventListener("click", () => (playing ? stop() : play()));
  root.querySelectorAll<HTMLButtonElement>(".tl-step").forEach((b) =>
    b.addEventListener("click", () => {
      if (playing) stop();
      shift(Number(b.dataset.dir) * SCALES[scale].step);
    }),
  );
  root.querySelectorAll<HTMLButtonElement>(".tl-day").forEach((b) =>
    b.addEventListener("click", () => {
      if (playing) stop();
      shift(Number(b.dataset.dir) * 24);
    }),
  );
  // A date: the same clock hour on that day. Typed, it applies when the reader pauses (1.2 s), presses Enter or leaves
  // the field, not at each digit: the field reports a whole date after the first digit of a day ("2" of "26"), and
  // moving the bar there would cut the day short. Picked from the calendar, at once.
  let typedAt = 0;
  let dateTimer = 0;
  const applyDate = () => {
    window.clearTimeout(dateTimer);
    const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(dateEl!.value);
    if (!m) return;
    const t = asOf() ?? nowHour();
    const [y, mo, d] = isoDay.format(new Date(t * 1000)).split("-").map(Number);
    const days = Math.round((Date.UTC(+m[1], +m[2] - 1, +m[3]) - Date.UTC(y, mo - 1, d)) / 864e5);
    if (days) goTo(t + days * 86400);
  };
  dateEl!.addEventListener("keydown", (e) => {
    typedAt = performance.now();
    if (e.key === "Enter") applyDate();
  });
  dateEl!.addEventListener("change", () => {
    window.clearTimeout(dateTimer);
    if (performance.now() - typedAt > 400) applyDate();
    else dateTimer = window.setTimeout(applyDate, 1200);
  });
  dateEl!.addEventListener("blur", () => {
    applyDate();
    sync(); // the field shows the bar's day again (a date before the earliest is moved up to it)
  });
  nowEl!.addEventListener("click", toNow);
  // The label names a clock time, so refresh it as the hour turns. A date window holds its hour: the cursor's
  // offset from now grows as the clock moves.
  window.setInterval(() => {
    const now = nowHour();
    if (anchor != null && now !== builtHour && scale === "hours") {
      offset -= (now - builtHour) / 3600;
      build();
    }
    if (offset !== 0 || anchor != null) sync();
  }, 60_000);
  sync();
}
