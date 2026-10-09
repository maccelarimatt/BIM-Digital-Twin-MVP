/**
 * Entry point.
 *
 * Responsibilities:
 *   1. Apply the persisted theme before first paint so the viewer
 *      WebGL clear-colour matches the CSS shell.
 *   2. Mount the persistent top nav.
 *   3. Wire the hash router. Each page is lazily mounted the first
 *      time it is visited; on subsequent visits its DOM is simply
 *      shown again (keeps the WebGL scene alive between tab switches).
 *
 * Temperature, pressure, humidity and the camera come live from the host
 * (see telemetry.ts); workstation power comes from the smart plug
 * allocated to each station (see plugsClient.ts). The lab assistant chat
 * (assistant.ts) floats over every page.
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
import { mountTwinPage } from "./pages/twin";
import { onRouteChange, type Route } from "./router";
import { initTheme } from "./theme";

initTheme();

const app = document.getElementById("app");
if (!app) throw new Error("#app not found");

const navEl = document.createElement("header");
navEl.id = "nav";
app.appendChild(navEl);
mountNav(navEl);

const pages = document.createElement("main");
pages.id = "pages";
app.appendChild(pages);

const pageRoots: Record<Route, HTMLElement> = {
  overview: makePageRoot("overview"),
  assets:   makePageRoot("assets"),
  plugs:    makePageRoot("plugs"),
  twin:     makePageRoot("twin"),
};
for (const el of Object.values(pageRoots)) pages.appendChild(el);

const assistantEl = document.createElement("aside");
app.appendChild(assistantEl);
mountAssistant(assistantEl);

function makePageRoot(route: Route): HTMLElement {
  const el = document.createElement("section");
  el.className = "page";
  el.id = `page-${route}`;
  el.hidden = true;
  return el;
}

// Repaint chart colours when the theme flips.
window.addEventListener("twin:theme", () => repaintOverviewCharts());

const mountedRoutes: Set<Route> = new Set();

onRouteChange(async (route) => {
  for (const [name, el] of Object.entries(pageRoots)) {
    el.hidden = name !== route;
  }
  const root = pageRoots[route];
  if (mountedRoutes.has(route)) return;
  mountedRoutes.add(route);
  try {
    if (route === "overview") mountOverviewPage(root);
    else if (route === "assets") mountAssetsPage(root);
    else if (route === "plugs") mountPlugsPage(root);
    else if (route === "twin") await mountTwinPage(root);
  } catch (err) {
    console.error(`Failed to mount ${route} page`, err);
    mountedRoutes.delete(route);
  }
});
