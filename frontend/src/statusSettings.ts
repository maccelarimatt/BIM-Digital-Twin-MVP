/**
 * Workstation status threshold and colours.
 *
 * Shared by every screen: the server keeps them in data/status_settings.json
 * (pysim/status_settings.py) and sends them with each /api/plugs poll, which
 * calls applyStatusSettings() before any plug listener runs. The colours are
 * exposed to CSS as --status-<status> on :root; the 3D geometry and charts
 * read them through statusColour().
 */

/** "none" = no plug allocated, so no data. */
export type WorkstationStatus = "none" | "offline" | "off" | "idle" | "on";

export interface StatusSettings {
  /** An on plug is idle up to this draw, and in use above it. */
  in_use_above_w: number;
  colours: Record<WorkstationStatus, string>;
}

/** Mirrors DEFAULTS in pysim/status_settings.py. */
export const DEFAULT_STATUS_SETTINGS: Readonly<StatusSettings> = Object.freeze({
  in_use_above_w: 5,
  colours: Object.freeze({
    none: "#9ca3af",
    offline: "#ef4444",
    idle: "#22c55e",
    on: "#facc15",
    off: "#8b5cf6",
  }),
});

/** Legend order. */
export const STATUSES: readonly WorkstationStatus[] = ["none", "offline", "idle", "on", "off"];

export const STATUS_LABELS: Record<WorkstationStatus, string> = {
  none: "No plug",
  offline: "Offline",
  idle: "Idle",
  on: "In use",
  off: "Switched off",
};

let current: StatusSettings = structuredClone(DEFAULT_STATUS_SETTINGS) as StatusSettings;
let appliedKey = "";

export function statusSettings(): StatusSettings {
  return current;
}

export function statusColour(status: WorkstationStatus): string {
  return current.colours[status];
}

/** Adopt settings from the server (missing or malformed ones keep the
 * defaults) and update the CSS variables when anything changed. */
export function applyStatusSettings(s: Partial<StatusSettings> | null | undefined): void {
  const next: StatusSettings = {
    in_use_above_w: typeof s?.in_use_above_w === "number"
      ? s.in_use_above_w : DEFAULT_STATUS_SETTINGS.in_use_above_w,
    colours: { ...DEFAULT_STATUS_SETTINGS.colours },
  };
  for (const status of STATUSES) {
    const c = s?.colours?.[status];
    if (typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c)) next.colours[status] = c.toLowerCase();
  }
  const key = JSON.stringify(next);
  if (key === appliedKey) return;
  appliedKey = key;
  current = next;
  const root = document.documentElement.style;
  for (const status of STATUSES) root.setProperty(`--status-${status}`, next.colours[status]);
}

applyStatusSettings(null);
