/** Collect on a registry-driven waterway page (region.ts), as on the Sound's: a "+" on each station card and on the
 * map gathers it into the tray, from which the visitor copies an image and a prompt for their own AI, or sends a
 * suggestion. The prompt's words are in configs/prompts/region_visitor_prompt.txt; its data come from the page. */
import { mountCollect } from "@lhzn-io/collect";
import template from "../../../configs/prompts/region_visitor_prompt.txt?raw";
import { fmtEt } from "./waterway/format";

/** A card's "+": `id` is the station's id and the view (GBB-temp), so the prompt can scope to its station. */
export const collectButton = (id: string, title: string, kind = "station card") =>
  `<button class="collect-btn" type="button" data-collect="${id}" data-title="${title}" data-kind="${kind}" aria-pressed="false">+</button>`;

export interface RegionCollectHost {
  name: string; // the waterway's name
  generatedAt(): string; // when the live data were fetched (ISO)
  data(ids: string[]): string; // the prompt's data for the collected items (all stations when none)
  link(anchor?: string): string; // the page's address as it stands, optionally at an anchor
  mapTitle(): string; // the map's title at the moment of the image (its layer and time)
}

const CREDIT =
  "Long Horizon Observatory · longhorizon.blue · CC BY-NC 4.0 · data: UNH via NERACOOS, GMRI, NOAA, USGS, NWS, NECOFS/UMASSD, NASA; map © OpenStreetMap contributors";

export function wireRegionCollect(h: RegionCollectHost): void {
  const prompt = (ids: string[], question: string) => {
    const fill: Record<string, string> = {
      waterway: h.name,
      page_url: location.origin + location.pathname,
      generated_at: h.generatedAt().slice(0, 16).replace("T", " "),
      data: h.data(ids),
      question: question || "[Write your question here]",
    };
    return template.replace(/\{\{(\w+)\}\}/g, (_, k: string) => fill[k] ?? "");
  };
  mountCollect({
    elementFor: (id) => document.querySelector<HTMLElement>(`.collect-btn[data-collect="${id}"]`)?.closest<HTMLElement>(".rg-card, .map-col") ?? null,
    prompt,
    titleFor: (id, stored) => (id === "map" ? h.mapTitle() : stored),
    linkFor: (id) => (id === "map" ? h.link() : h.link(`st-${id.split("-")[0]}`)),
    header: () => `${h.name} · longhorizon.blue · ${fmtEt(new Date().toISOString())} New York time`,
    credit: CREDIT,
    mailTo: "hello@longhorizon.blue",
    pageName: h.name,
  }, {
    terms: { href: "/terms/#ai", text: "how this site uses AI" },
    labels: {
      suggestExtra: `To ask or suggest in public, post in the project's <a href="https://github.com/lhzn-io/lhzn-blue/discussions" target="_blank" rel="noopener">GitHub Discussions</a>.`,
    },
    itemSelector: ".rg-card, .map-col",
    watch: ["stations", "map-foot"],
    fileName: "longhorizon-blue",
    // Controls, hover overlays and the time bar (the map's title carries the time).
    skip: ".fig-info, .fig-link, .tip, .timeline, .layers-drawer, .field-info, .map-actions, .rg-viewbar",
  });
}
