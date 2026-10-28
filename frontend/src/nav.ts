/**
 * Persistent header, laid out like bidvest.co.za: a white brand bar with
 * the logo, over an indigo navigation bar with the page tabs.
 */

import { currentRoute, navigate, onRouteChange, siteRoutes, type Route } from "./router";
import { SITES, switchSite, type Site } from "./site";
import { readTheme, toggleTheme } from "./theme";

const TAB_LABELS: Record<Route, string> = {
  overview: "Overview",
  assets: "Assets",
  plugs: "Smart Plugs",
  twin: "Digital Twin",
  sensing: "Sensing",
  room: "Digital Twin",
};

// Small inline SVGs -- lighter than pulling in an icon library, and
// they inherit `currentColor` so they follow the theme automatically.
const SUN_ICON = `
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
    <circle cx="12" cy="12" r="4" />
    <path d="M12 3v2M12 19v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M3 12h2M19 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4"/>
  </svg>`;
const MOON_ICON = `
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
    <path d="M20 14.5A8 8 0 019.5 4 8 8 0 1020 14.5z" />
  </svg>`;

export function mountNav(container: HTMLElement, site: Site): void {
  container.innerHTML = `
    <div class="nav-brand">
      <img class="brand-logo" src="/bidvest-logo.png"
           alt="Bidvest Facilities Management" width="180" height="40">
      <div class="brand-divider" aria-hidden="true"></div>
      <div class="brand-context">
        <div class="brand-sub">Digital Twin</div>
        <div class="brand-title">${SITES[site].title}</div>
      </div>
    </div>
    <nav class="nav-tabs" role="tablist">
      ${siteRoutes().map((r) => `
        <button class="nav-tab" role="tab" data-route="${r}">${TAB_LABELS[r]}</button>
      `).join("")}
    </nav>
    <div class="nav-right">
      <button class="btn switch-site" type="button" id="switch-site"
              title="Choose a different digital twin">Switch twin</button>
      <button class="icon-btn theme-toggle" id="theme-toggle" title="Toggle light or dark theme" aria-label="Toggle theme">
        <span class="theme-icon" aria-hidden="true">${themeIcon()}</span>
      </button>
    </div>
  `;

  container.querySelectorAll<HTMLButtonElement>(".nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => navigate(btn.dataset.route as Route));
  });
  onRouteChange((route) => {
    container.querySelectorAll<HTMLButtonElement>(".nav-tab").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.route === route);
    });
  });

  container.querySelector<HTMLButtonElement>("#switch-site")!
    .addEventListener("click", () => switchSite());

  const themeBtn = container.querySelector<HTMLButtonElement>("#theme-toggle")!;
  themeBtn.addEventListener("click", () => {
    toggleTheme();
    themeBtn.querySelector(".theme-icon")!.innerHTML = themeIcon();
  });

  // Initial highlight for the current route.
  const route = currentRoute();
  container.querySelector<HTMLButtonElement>(`[data-route="${route}"]`)?.classList.add("active");
}

function themeIcon(): string {
  return readTheme() === "dark" ? MOON_ICON : SUN_ICON;
}
