/**
 * Entry point.
 *
 * Responsibilities:
 *   1. Initialise the theme (light/dark) before first paint so the
 *      viewer WebGL clear-colour matches the CSS shell.
 *   2. Mount the persistent top nav.
 *   3. Open the shared WebSocket to pysim and fan its state out to
 *      pages via `twin:state` / `twin:conn` custom events on window.
 *   4. Wire the hash router: lazily mount each page's DOM into
 *      #page-<route> on first visit; on subsequent visits, just
 *      toggle which page-root is visible. This keeps the (expensive)
 *      Three.js scene alive when you tab away from the twin.
 */

import "./style.css";

import { mountNav } from "./nav";
import { mountAssetsPage } from "./pages/assets";
import { mountOverviewPage, repaintOverviewCharts } from "./pages/overview";
import { mountTwinPage } from "./pages/twin";
import { onRouteChange, type Route } from "./router";
import { initTheme } from "./theme";
import { SimClient, type ConnState, type SimState } from "./websocket";

const WS_URL =
  (import.meta.env.VITE_WS_URL as string | undefined) ??
  defaultWsUrl();

function defaultWsUrl(): string {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  if (import.meta.env.PROD) return `${proto}://${location.host}/ws`;
  return `${proto}://${location.hostname || "localhost"}:8000/ws`;
}

// ---------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------

initTheme();

const app = document.getElementById("app");
if (!app) throw new Error("#app not found");

// Persistent nav (top).
const navEl = document.createElement("header");
navEl.id = "nav";
app.appendChild(navEl);
mountNav(navEl);

// Page container -- one root per route, kept in the DOM after first
// mount so revisiting doesn't rebuild the WebGL scene.
const pages = document.createElement("main");
pages.id = "pages";
app.appendChild(pages);

const pageRoots: Record<Route, HTMLElement> = {
  overview: makePageRoot("overview"),
  assets:   makePageRoot("assets"),
  twin:     makePageRoot("twin"),
};
for (const el of Object.values(pageRoots)) pages.appendChild(el);

function makePageRoot(route: Route): HTMLElement {
  const el = document.createElement("section");
  el.className = "page";
  el.id = `page-${route}`;
  el.hidden = true;
  return el;
}

// Shared WebSocket client. Its callbacks fire custom events so every
// page can listen independently -- no direct wiring from main.ts.
const client = new SimClient(WS_URL, {
  onState: (state: SimState) =>
    window.dispatchEvent(new CustomEvent("twin:state", { detail: state })),
  onConn: (state: ConnState) =>
    window.dispatchEvent(new CustomEvent("twin:conn", { detail: state })),
});
client.connect();

// Repaint chart colours on theme change.
window.addEventListener("twin:theme", () => repaintOverviewCharts());

// ---------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------

const mountedRoutes: Set<Route> = new Set();

onRouteChange(async (route) => {
  // Hide all pages except the target.
  for (const [name, el] of Object.entries(pageRoots)) {
    el.hidden = name !== route;
  }
  const root = pageRoots[route];
  if (mountedRoutes.has(route)) return;
  mountedRoutes.add(route);

  try {
    if (route === "overview") {
      mountOverviewPage(root);
    } else if (route === "assets") {
      mountAssetsPage(root);
    } else if (route === "twin") {
      await mountTwinPage(root, client);
    }
  } catch (err) {
    console.error(`Failed to mount ${route} page`, err);
    mountedRoutes.delete(route);   // allow retry on next visit
  }
});
