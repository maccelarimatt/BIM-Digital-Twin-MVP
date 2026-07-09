/**
 * Top navigation bar: brand + tab buttons + live status + theme toggle.
 *
 * The nav is a persistent shell shared across all pages. It listens
 * for route changes to highlight the active tab, and for connection
 * changes (via the `twin:conn` custom event dispatched from main.ts)
 * to update the LIVE badge.
 */

import { ROUTES, currentRoute, navigate, onRouteChange, type Route } from "./router";
import { readTheme, toggleTheme } from "./theme";
import type { ConnState } from "./websocket";

const TAB_LABELS: Record<Route, string> = {
  overview: "Overview",
  assets: "Assets",
  twin: "Digital Twin",
};

export function mountNav(container: HTMLElement): void {
  container.innerHTML = `
    <div class="nav-left">
      <div class="brand">
        <span class="brand-mark">B</span>
        <div class="brand-text">
          <div class="brand-title">Bidvest FM · Digital Twin</div>
          <div class="brand-sub">Apartment analytics dashboard</div>
        </div>
      </div>
    </div>
    <nav class="nav-tabs" role="tablist">
      ${ROUTES.map((r) => `
        <button class="nav-tab" role="tab" data-route="${r}">${TAB_LABELS[r]}</button>
      `).join("")}
    </nav>
    <div class="nav-right">
      <div class="live-badge" id="live-badge" data-status="disconnected">
        <span class="live-dot"></span>
        <span class="live-label">OFFLINE</span>
        <span class="live-time" id="live-time">--:--:--</span>
      </div>
      <button class="icon-btn theme-toggle" id="theme-toggle" title="Toggle light / dark theme" aria-label="Toggle theme">
        <span class="theme-icon">${themeIcon()}</span>
      </button>
    </div>
  `;

  // Tabs
  container.querySelectorAll<HTMLButtonElement>(".nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => navigate(btn.dataset.route as Route));
  });
  onRouteChange((route) => {
    container.querySelectorAll<HTMLButtonElement>(".nav-tab").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.route === route);
    });
  });

  // Theme toggle
  const themeBtn = container.querySelector<HTMLButtonElement>("#theme-toggle")!;
  themeBtn.addEventListener("click", () => {
    toggleTheme();
    themeBtn.querySelector(".theme-icon")!.textContent = themeIcon();
  });

  // Live clock -- ticks whether or not we're connected; the badge
  // colour reflects the real connection state.
  const timeEl = container.querySelector<HTMLElement>("#live-time")!;
  const tickClock = () => { timeEl.textContent = new Date().toLocaleTimeString(); };
  tickClock();
  setInterval(tickClock, 1000);

  // Connection status is dispatched by main.ts as a custom event.
  const badge = container.querySelector<HTMLElement>("#live-badge")!;
  const label = badge.querySelector<HTMLElement>(".live-label")!;
  window.addEventListener("twin:conn", (e) => {
    const state = (e as CustomEvent<ConnState>).detail;
    badge.dataset.status = state;
    label.textContent = state === "connected"
      ? "LIVE"
      : state === "connecting" ? "..." : "OFFLINE";
  });

  // Ensure the current route's tab is marked active on first paint.
  const route = currentRoute();
  container.querySelector<HTMLButtonElement>(`[data-route="${route}"]`)?.classList.add("active");
}

function themeIcon(): string {
  return readTheme() === "dark" ? "☾" : "☀";
}
