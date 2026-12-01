/** The Piscataqua Region page (/piscataqua-region/, and a page per station at /piscataqua-region/<station>/): the
 * engine's waterway page (waterway/page.ts), mounted with the region's config, its data adapter and its own parts. */
import "./site.css";
import "./away-links";
import "./region-links"; // rewrites the address; the engine is imported after it, below

import promptTemplate from "../../../configs/prompts/region_visitor_prompt.txt?raw";
import * as adapter from "./adapters/piscataqua";
import { PISCATAQUA } from "./waterways/piscataqua-region";
import { gaugeAboutHtml, mountMethod, stationAboutHtml } from "./waterways/piscataqua-page";

// page.ts reads the address as it loads. A static import would run it first: the build bundles region-links into
// this entry and the engine into a shared chunk, and imported chunks run before the entry's own code.
const { mountWaterwayPage } = await import("./waterway/page");
mountWaterwayPage(PISCATAQUA, {
  adapter,
  promptTemplate,
  stationAbout: stationAboutHtml,
  gaugeAbout: gaugeAboutHtml,
  shoreTable: () => "",
  shoreData: () => undefined,
}, { stationPages: { base: "/piscataqua-region/" } });
mountMethod();
