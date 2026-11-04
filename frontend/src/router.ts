/**
 * Minimal hash-based router. NAV_ROUTES are the header tabs; "room" (the
 * VLC room in 3D) is opened from the VLC Room and Digital Twin pages.
 *
 * Using hash rather than history-API paths keeps the deploy story
 * simple: no server rewrite rules needed, works over `file://`, works
 * behind any CDN.
 */

export type Route = "overview" | "twin" | "sensing" | "room" | "assets" | "plugs";
export const ROUTES: readonly Route[] = ["overview", "twin", "sensing", "room", "assets", "plugs"];
export const NAV_ROUTES: readonly Route[] = ["overview", "twin", "sensing", "assets", "plugs"];

export function currentRoute(): Route {
  const raw = location.hash.replace(/^#\/?/, "");
  return (ROUTES as readonly string[]).includes(raw) ? (raw as Route) : ROUTES[0];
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
