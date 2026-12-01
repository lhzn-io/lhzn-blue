/** The Piscataqua Region page (/piscataqua-region/, and a page per station at /piscataqua-region/<station>/): the
 * engine's waterway page (waterway/page.ts), mounted with the region's config, its data adapter and its own parts. */
import "./site.css";
import "./away-links";
import "./region-links"; // before the engine reads the address

import promptTemplate from "../../../configs/prompts/region_visitor_prompt.txt?raw";
import * as adapter from "./adapters/piscataqua";
import { PISCATAQUA } from "./waterways/piscataqua-region";
import { gaugeAboutHtml, mountMethod, stationAboutHtml } from "./waterways/piscataqua-page";
import { mountWaterwayPage } from "./waterway/page";

mountWaterwayPage(PISCATAQUA, {
  adapter,
  promptTemplate,
  stationAbout: stationAboutHtml,
  gaugeAbout: gaugeAboutHtml,
  shoreTable: () => "",
  shoreData: () => undefined,
}, { stationPages: { base: "/piscataqua-region/" } });
mountMethod();
