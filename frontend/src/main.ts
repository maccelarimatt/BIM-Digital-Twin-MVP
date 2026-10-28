/**
 * Entry point.
 *
 * Responsibilities:
 *   1. Apply the persisted theme before first paint so the viewer
 *      WebGL clear-colour matches the CSS shell.
 *   2. Pick the twin (site.ts): the remembered one, or ask on a startup
 *      screen. Only that twin's pages are mounted.
 *   3. Mount the persistent top nav.
 *   4. Wire the hash router. Each page is lazily mounted the first
 *      time it is visited; on subsequent visits its DOM is simply
 *      shown again (keeps the WebGL scene alive between tab switches).
 *
 * Electronics lab: temperature, pressure, humidity and the camera come live
 * from the host (see telemetry.ts); workstation power comes from the smart
 * plug allocated to each station (see plugsClient.ts). The lab assistant
 * chat (assistant.ts) floats over its pages.
 *
 * VLC room: wall photodiodes, ceiling LEDs and the light-sensing position
 * model all come from /api/vlc (see vlcClient.ts).
 */

// Bidvest's typeface, bundled rather than loaded from Google Fonts: phones on
// the Pi hotspot have no internet access.
import "@fontsource-variable/roboto-condensed/wght.css";
import "./style.css";

import { mountAssistant } from "./assistant";
import { mountNav } from "./nav";
import { mountAssetsPage } from "./pages/assets";
import { mountOverviewPage, repaintOverviewCharts } from "./pages/overview";
import { mountPlugsPage } from "./pages/plugs";
import { mountRoomPage } from "./pages/room";
import { mountSensingPage } from "./pages/sensing";
import { mountTwinPage } from "./pages/twin";
import { onRouteChange, setSiteRoutes, siteRoutes, type Route } from "./router";
import { chooseSite, savedSite, type Site } from "./site";
import { initTheme } from "./theme";

initTheme();

const app = document.getElementById("app");
if (!app) throw new Error("#app not found");

const MOUNT: Record<Route, (root: HTMLElement) => void | Promise<void>> = {
  overview: mountOverviewPage,
  assets: mountAssetsPage,
  plugs: mountPlugsPage,
  twin: mountTwinPage,
  sensing: mountSensingPage,
  room: mountRoomPage,
};

void (async () => {
  const site = savedSite() ?? await chooseSite(app);
  start(app, site);
})();

function start(app: HTMLElement, site: Site): void {
  setSiteRoutes(site);
  document.documentElement.dataset.site = site;

  const navEl = document.createElement("header");
  navEl.id = "nav";
  app.appendChild(navEl);
  mountNav(navEl, site);

  const pages = document.createElement("main");
  pages.id = "pages";
  app.appendChild(pages);

  const pageRoots = new Map<Route, HTMLElement>();
  for (const route of siteRoutes()) {
    const el = document.createElement("section");
    el.className = "page";
    el.id = `page-${route}`;
    el.hidden = true;
    pages.appendChild(el);
    pageRoots.set(route, el);
  }

  if (site === "lab") {
    const assistantEl = document.createElement("aside");
    app.appendChild(assistantEl);
    mountAssistant(assistantEl);
    // Repaint chart colours when the theme flips.
    window.addEventListener("twin:theme", () => repaintOverviewCharts());
  }

  const mountedRoutes: Set<Route> = new Set();

  onRouteChange(async (route) => {
    for (const [name, el] of pageRoots) el.hidden = name !== route;
    window.dispatchEvent(new CustomEvent("twin:route", { detail: route }));
    const root = pageRoots.get(route)!;
    if (mountedRoutes.has(route)) return;
    mountedRoutes.add(route);
    try {
      await MOUNT[route](root);
    } catch (err) {
      console.error(`Failed to mount ${route} page`, err);
      mountedRoutes.delete(route);
    }
  });
}
