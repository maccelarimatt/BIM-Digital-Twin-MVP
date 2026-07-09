/**
 * Light / dark theme.
 *
 * Both palettes live in style.css as CSS variables gated on
 * `[data-theme="..."]` on the <html> element. This module only
 * persists the preference (localStorage) and flips the attribute.
 * On first load we honour the OS-level preference.
 */

export type Theme = "light" | "dark";

const STORAGE_KEY = "twin.theme";

export function readTheme(): Theme {
  const stored = localStorage.getItem(STORAGE_KEY);
  if (stored === "light" || stored === "dark") return stored;
  const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches;
  return prefersDark ? "dark" : "light";
}

export function setTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    /* private mode etc. */
  }
  window.dispatchEvent(new CustomEvent("twin:theme", { detail: theme }));
}

export function initTheme(): void {
  setTheme(readTheme());
}

export function toggleTheme(): void {
  setTheme(readTheme() === "dark" ? "light" : "dark");
}
