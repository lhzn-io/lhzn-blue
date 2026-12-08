/** The Northeast Shelf observations page (/northeast-shelf/observations/): the engine's waterway page
 * (waterway/page.ts), mounted with the shelf's config, its data adapter, its own parts and the Bottom view
 * (waterway/fleet-view.ts). */
import "./site.css";
import "./away-links";

import promptTemplate from "../../../configs/prompts/region_visitor_prompt.txt?raw";
import * as adapter from "./adapters/northeast-shelf";
import { NORTHEAST_SHELF } from "./waterways/northeast-shelf";
import { mountMethod, stationAboutHtml } from "./waterways/northeast-shelf-page";

const { mountWaterwayPage } = await import("./waterway/page");
mountWaterwayPage(NORTHEAST_SHELF, {
  adapter,
  promptTemplate,
  stationAbout: stationAboutHtml,
  gaugeAbout: () => "",
  shoreTable: () => "",
  shoreData: () => undefined,
  fleet: () => import("./waterway/fleet-view"),
});
mountMethod();
