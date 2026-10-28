/**
 * Minimal hash-based router. Each twin (see site.ts) has its own routes;
 * setSiteRoutes() picks the set once the twin is known.
 *
 * Using hash rather than history-API paths keeps the deploy story
 * simple: no server rewrite rules needed, works over `file://`, works
 * behind any CDN.
 */

import type { Site } from "./site";

export type Route = "overview" | "assets" | "plugs" | "twin" | "sensing" | "room";
export const SITE_ROUTES: Record<Site, readonly Route[]> = {
  lab: ["overview", "assets", "plugs", "twin"],
  vlc: ["sensing", "room"],
};

let routes: readonly Route[] = SITE_ROUTES.lab;

export function setSiteRoutes(site: Site): void {
  routes = SITE_ROUTES[site];
}

export function siteRoutes(): readonly Route[] {
  return routes;
}

export function currentRoute(): Route {
  const raw = location.hash.replace(/^#\/?/, "");
  return (routes as readonly string[]).includes(raw) ? (raw as Route) : routes[0];
}

export function navigate(route: Route): void {
  location.hash = `#/${route}`;
}

/** Register a callback for route changes. Fires once immediately with
 * the current route, then again on every hashchange. */
export function onRouteChange(cb: (route: Route) => void): void {
  window.addEventListener("hashchange", () => cb(currentRoute()));
  cb(currentRoute());
}
