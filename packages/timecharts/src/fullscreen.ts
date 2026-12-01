/** Full screen for a page of plots on a phone: the browser's bars and the phone's hide, and a plot whose height follows
 * the screen (100svh) grows into the room. Offered only on a touch browser that allows it (Android Chrome; iPhone
 * Safari does not). Full screen covers the whole document, not one figure, and ends when the browser changes page. */

/** True on a touch browser that allows full screen. */
export const canFullScreen = (): boolean =>
  !!document.fullscreenEnabled && window.matchMedia("(pointer: coarse)").matches;

/** The full-screen button's icon: four corners, 9 px, drawn in the button's text color. */
export const FULL_SCREEN_ICON =
  `<svg viewBox="0 0 10 10" width="9" height="9" aria-hidden="true">` +
  `<path d="M1 3.5V1h2.5M6.5 1H9v2.5M9 6.5V9H6.5M3.5 9H1V6.5" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>`;

/** Set when this module asked for full screen, so `leaveFullScreen` exits only what it entered. */
let entered = false;

/** Wires every `sel` button, now and later (one delegated listener): a click enters full screen, or leaves it. On each
 * change, every `sel` button's `aria-pressed` follows, then `onChange` runs with the new state. Call once per page. */
export function wireFullScreen(sel = ".fig-full", onChange?: (on: boolean) => void): void {
  document.addEventListener("click", (e) => {
    if (!(e.target as Element).closest?.(sel)) return;
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else {
      entered = true;
      void document.documentElement.requestFullscreen({ navigationUI: "hide" }).catch(() => {
        entered = false;
      });
    }
  });
  document.addEventListener("fullscreenchange", () => {
    const on = !!document.fullscreenElement;
    if (!on) entered = false;
    document.querySelectorAll(sel).forEach((b) => b.setAttribute("aria-pressed", String(on)));
    onChange?.(on);
  });
}

/** Leaves full screen if this module entered it (a dialog that closes, say); full screen another script asked for
 * stays. */
export function leaveFullScreen(): void {
  if (entered && document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
}
