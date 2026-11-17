/**
 * Shared smart-plug client.
 *
 * Polls /api/plugs (pysim/plugs.py) and fans the result out to every
 * page that needs it: the plugs page, the station overlays and station
 * panel on the twin, the assets table and the overview. A failed poll keeps the last good
 * data and marks it stale rather than blanking every page. Each poll also
 * carries the shared status threshold and colours (statusSettings.ts) and
 * the VLC room's power chain with its alerts (powerAlerts.ts).
 */

import { applyStatusSettings, type StatusSettings } from "./statusSettings";

export interface Energy {
  Power?: number;
  Voltage?: number;
  Current?: number;
  Today?: number;
  Total?: number;
}

export interface Plug {
  topic: string;
  name: string;
  online: boolean;
  power: string | null;
  energy: Energy | null;
  ip: string | null;
  mac: string | null;
  signal: number | null;
  firmware: string | null;
  last_seen: string | null;
}

export interface PlugStatus {
  available: boolean;
  error: string | null;
  hotspot: { ssid: string | null; password: string | null; address: string };
  hotspot_up: boolean;
  automatic_setup: boolean;
  profiles: { id: string; label: string }[];
  plugs: Plug[];
  /** Allocation target ("workstation_NN" or "workstation_NN:<component>")
   * -> allocated plug topic. */
  stations: Record<string, string>;
  /** Stations split into their four instruments. */
  split: string[];
  /** Shared status threshold and colours; absent from older servers. */
  status_settings?: StatusSettings;
  /** The VLC room's mains -> UPS -> PC/monitor chain (pysim/power_chain.py);
   * absent from older servers. */
  power_chain?: PowerChain;
}

/** What reaches a device: mains, the UPS battery, nothing, or not known. */
export type PowerSupply = "mains" | "battery" | "none" | "unknown";

export interface PowerNode {
  plug: "none" | "offline" | "on" | "off";
  supply: PowerSupply;
  /** Whether this link passes power on to what it feeds (null: unknown). */
  output: boolean | null;
  summary: string;
}

export interface PowerAlert {
  key: string;
  level: "critical" | "warning" | "info";
  text: string;
  /** ISO time the Pi first saw it. */
  since: string;
}

export interface PowerChain {
  nodes: Record<string, PowerNode>;
  alerts: PowerAlert[];
  mode: "unmonitored" | "mains" | "battery" | "ups_lost" | "blackout" | "unknown";
  ups_supply: PowerSupply;
}

const POLL_MS = 2000;
/** How long a switch shows the state it was set to while the plug confirms. */
const PENDING_POWER_MS = 5000;

type Listener = (s: PlugStatus | null) => void;

const listeners = new Set<Listener>();
let latest: PlugStatus | null = null;
let stale = false;
let timer: number | undefined;
const pendingPower = new Map<string, { state: "ON" | "OFF"; until: number }>();

export function latestPlugs(): PlugStatus | null {
  return latest;
}

/** True when the last poll failed and `latestPlugs()` is old data. */
export function plugsStale(): boolean {
  return stale;
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    cache: "no-store",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
  return data as T;
}

export async function refreshPlugs(): Promise<void> {
  try {
    latest = await api<PlugStatus>("GET", "/api/plugs");
    latest.split ??= [];
    // Before the listeners run, so every page colours with the same values.
    applyStatusSettings(latest.status_settings);
    stale = false;
    applyPendingPower(latest);
  } catch {
    stale = true;
  }
  for (const fn of listeners) fn(latest);
}

/** Show a just-switched plug in its new state until it reports it, so a
 * poll that lands before the plug answers does not flick the switch back. */
function applyPendingPower(s: PlugStatus): void {
  const now = Date.now();
  for (const [topic, pending] of pendingPower) {
    const plug = s.plugs.find((p) => p.topic === topic);
    if (!plug || plug.power === pending.state || now > pending.until) pendingPower.delete(topic);
    else plug.power = pending.state;
  }
}

/** Subscribe to plug state. Starts the shared poller on first use and
 * delivers the most recent state (null before the first answer) at once. */
export function onPlugs(fn: Listener): void {
  listeners.add(fn);
  fn(latest);
  if (timer === undefined) {
    void refreshPlugs();
    timer = window.setInterval(() => {
      if (!document.hidden) void refreshPlugs();
    }, POLL_MS);
  }
}

/** Allocate a plug to a station or one of its instruments (see
 * targetId in data/workstations.ts); an empty target unallocates it. */
export async function allocatePlug(topic: string, target: string): Promise<void> {
  await api("POST", `/api/plugs/${encodeURIComponent(topic)}/station`, { station: target });
  await refreshPlugs();
}

/** Switch a plug on or off. */
export async function setPlugPower(topic: string, on: boolean): Promise<void> {
  const state = on ? "ON" : "OFF";
  await api("POST", `/api/plugs/${encodeURIComponent(topic)}/power`, { state });
  pendingPower.set(topic, { state, until: Date.now() + PENDING_POWER_MS });
  await refreshPlugs();
}

/** Change the status threshold and/or colours for every screen, or
 * restore the defaults with `{ reset: true }`. */
export async function saveStatusSettings(
  update: Partial<StatusSettings> | { reset: true },
): Promise<void> {
  applyStatusSettings(await api<StatusSettings>("POST", "/api/settings/status", update));
  await refreshPlugs();
}

/** Treat a station as one unit or as its four instruments. Allocations
 * for the other mode are kept on the server, so toggling back restores them. */
export async function setStationSplit(station: string, split: boolean): Promise<void> {
  await api("POST", `/api/plugs/stations/${encodeURIComponent(station)}/split`, { split });
  await refreshPlugs();
}
