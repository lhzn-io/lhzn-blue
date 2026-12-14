/** The Northeast Shelf observations page (/northeast-shelf/observations/, and a page per buoy at
 * /northeast-shelf/observations/<station>/): the engine's waterway page
 * (waterway/page.ts), mounted with the shelf's config, its data adapter, its own parts, the Bottom view
 * (waterway/fleet-view.ts) and the Current meters view (waterway/meters-view.ts). */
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
  bottom: () => import("./waterway/fleet-view"),
  meters: () => import("./waterway/meters-view"),
}, { stationPages: { base: "/northeast-shelf/observations/" } });
mountMethod();
