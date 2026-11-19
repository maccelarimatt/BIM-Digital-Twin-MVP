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
 * One dashboard covers the whole lab, the VLC room included. Temperature,
 * pressure, humidity and the camera come live from the host (see
 * telemetry.ts); workstation power comes from the smart plug allocated to
 * each station (see plugsClient.ts), managed with the plugs themselves on the
 * Assets & Plugs page; the room's LED beacons come from the Lights API
 * through the Pi (roomLights.ts); the VLC room's wall photodiodes,
 * camera and light-sensing position model come from /api/vlc
 * (see vlcClient.ts). All of the room's hardware reaches the Pi over the
 * same Wi-Fi and MQTT broker as the plugs. The lab assistant chat
 * (assistant.ts) floats over every page, and a banner under the navigation
 * (powerAlerts.ts) reports the VLC room's power alerts on every page.
 */

// Bidvest's typeface, bundled rather than loaded from Google Fonts: phones on
// the Pi hotspot have no internet access.
import "@fontsource-variable/roboto-condensed/wght.css";
import "./style.css";

import { mountAssistant } from "./assistant";
import { mountNav } from "./nav";
import { mountPowerAlerts } from "./powerAlerts";
import { mountAssetsPage } from "./pages/assets";
import { mountOverviewPage, repaintOverviewCharts } from "./pages/overview";
import { mountRoomPage } from "./pages/room";
import { mountSensingPage } from "./pages/sensing";
import { mountTwinPage } from "./pages/twin";
import { onRouteChange, ROUTES, type Route } from "./router";
import { initTheme } from "./theme";

initTheme();

const app = document.getElementById("app");
if (!app) throw new Error("#app not found");

const MOUNT: Record<Route, (root: HTMLElement) => void | Promise<void>> = {
  overview: mountOverviewPage,
  assets: mountAssetsPage,
  twin: mountTwinPage,
  sensing: mountSensingPage,
  room: mountRoomPage,
};

start(app);

function start(app: HTMLElement): void {
  const navEl = document.createElement("header");
  navEl.id = "nav";
  app.appendChild(navEl);
  mountNav(navEl);

  const alertEl = document.createElement("div");
  app.appendChild(alertEl);
  mountPowerAlerts(alertEl);

  const pages = document.createElement("main");
  pages.id = "pages";
  app.appendChild(pages);

  const pageRoots = new Map<Route, HTMLElement>();
  for (const route of ROUTES) {
    const el = document.createElement("section");
    el.className = "page";
    el.id = `page-${route}`;
    el.hidden = true;
    pages.appendChild(el);
    pageRoots.set(route, el);
  }

  const assistantEl = document.createElement("aside");
  app.appendChild(assistantEl);
  mountAssistant(assistantEl);
  // Repaint chart colours when the theme flips.
  window.addEventListener("twin:theme", () => repaintOverviewCharts());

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
