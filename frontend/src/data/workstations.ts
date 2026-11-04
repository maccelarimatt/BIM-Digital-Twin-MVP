/**
 * Electronics-lab workstation catalogue and live station state.
 *
 * The lab has 15 workbenches with six workstations per table. The
 * catalogue is static; everything live about a station comes from the
 * Tasmota smart plug allocated to it (see plugsClient.ts and
 * pysim/plugs.py), or, when the station is split, from the plugs
 * allocated to its four instruments. A station with no plug allocated
 * has no data and is shown as such -- nothing here is invented.
 */

import type { Plug, PlugStatus } from "../plugsClient";
import { statusSettings, type WorkstationStatus } from "../statusSettings";

export type { WorkstationStatus };

export interface Workstation {
  /** Canonical id, mirrors the future Pset_BidvestDigitalTwin.id. */
  id: string;
  /** Human-readable label used in the dashboard + assets table. */
  label: string;
  /** Position letter (A - F) on the parent table. */
  row: string;
  /** Room / area the bench sits in (all one hall for now). */
  area: string;
}

export const STATION_COUNT = 90;
export const ROWS = ["A", "B", "C", "D", "E", "F"] as const;
export const WORKSTATIONS_PER_TABLE = 6;
export const TABLE_COUNT = STATION_COUNT / WORKSTATIONS_PER_TABLE;

/** Records are table-major: each consecutive group of six is one table. */
export const WORKSTATIONS: readonly Workstation[] = Object.freeze(
  Array.from({ length: STATION_COUNT }, (_, i) => {
    const n = String(i + 1).padStart(2, "0");
    return { id: `workstation_${n}`, label: `Station ${n}`, row: ROWS[i % ROWS.length], area: "Main hall" };
  }),
);

/**
 * The four instruments on every bench. A station is normally one unit on
 * one plug; it can be split so each instrument has its own plug. The ids
 * match pysim/plugs.py COMPONENTS.
 */
export const COMPONENTS = [
  { id: "multimeter", label: "Multimeter", short: "DMM" },
  { id: "oscilloscope", label: "Oscilloscope", short: "OSC" },
  { id: "power_supply", label: "DC power supply", short: "PSU" },
  { id: "function_generator", label: "Function generator", short: "GEN" },
] as const;

export type ComponentId = (typeof COMPONENTS)[number]["id"];
export type Component = (typeof COMPONENTS)[number];

/**
 * Devices in the DSL Lab, the work area by the VLC room in the lab's
 * north-east pocket (see vlcRoomInLab.ts). Each is one plug target of its
 * own; the ids match pysim/plugs.py DSL_DEVICES.
 */
export const DSL_DEVICES = [
  { id: "dsl_monitor_1", label: "Monitor 1" },
  { id: "dsl_monitor_2", label: "Monitor 2" },
  { id: "dsl_vlc_lights", label: "VLC room lights" },
  { id: "dsl_oscilloscope", label: "Oscilloscope" },
] as const;

export type DslDeviceId = (typeof DSL_DEVICES)[number]["id"];
export type DslDevice = (typeof DSL_DEVICES)[number];

/** Allocation target: "workstation_NN", "workstation_NN:<component>" or
 * a DSL Lab device id. */
export function targetId(stationId: string, component?: ComponentId): string {
  return component ? `${stationId}:${component}` : stationId;
}

/** "Station 01", "Station 01 · Oscilloscope" or "DSL Lab · Monitor 1". */
export function targetLabel(target: string): string {
  const dsl = DSL_DEVICES.find((d) => d.id === target);
  if (dsl) return `DSL Lab · ${dsl.label}`;
  const [stationId, componentId] = target.split(":");
  const station = WORKSTATIONS.find((ws) => ws.id === stationId)?.label ?? stationId;
  const component = COMPONENTS.find((c) => c.id === componentId);
  return component ? `${station} · ${component.label}` : station;
}

/** The live state of one plug-fed target: a whole station or one instrument. */
export interface PlugState {
  /** Allocation target id, see targetId(). */
  target: string;
  /** Topic of the allocated plug, or null when none is allocated. */
  topic: string | null;
  /** The allocated plug as last reported, or null if it has not been seen. */
  plug: Plug | null;
  status: WorkstationStatus;
  /** Live draw in Watts; null when there is no meter reading. */
  powerW: number | null;
  /** Short human description of the state, e.g. "No plug", "Offline". */
  detail: string;
}

export interface ComponentState extends PlugState {
  component: Component;
}

export interface DslDeviceState extends PlugState {
  device: DslDevice;
}

export interface StationState extends PlugState {
  station: Workstation;
  /** True when the station is split into its four instruments. The
   * station-level fields then summarise the components, and `topic` /
   * `plug` are null. */
  split: boolean;
  /** One entry per instrument, in COMPONENTS order (also when not split,
   * so a panel can show what is allocated for the other mode). */
  components: ComponentState[];
  /** Plugs feeding the station in its current mode. */
  plugCount: number;
  /** Plugs in the current mode that are not reporting. */
  offlineCount: number;
}

/** Mirrors _target_status() in pysim/assistant.py. */
function plugState(target: string, topic: string | null, plug: Plug | null): PlugState {
  const base = { target, topic, plug, powerW: null };
  if (!topic) return { ...base, status: "none", detail: "No plug" };
  if (!plug || !plug.online) return { ...base, status: "offline", detail: "Plug offline" };
  const powerW = typeof plug.energy?.Power === "number" ? plug.energy.Power : null;
  if (plug.power === "OFF") return { ...base, powerW, status: "off", detail: "Switched off" };
  if (powerW === null) return { ...base, status: "on", detail: "On · no reading" };
  if (powerW > statusSettings().in_use_above_w) return { ...base, powerW, status: "on", detail: "In use" };
  return { ...base, powerW, status: "idle", detail: "Idle" };
}

/** Most urgent first: any offline plug beats any in use, then idle, then off. */
export function overallStatus(states: readonly { status: WorkstationStatus }[]): WorkstationStatus {
  for (const status of ["offline", "on", "idle", "off"] as const) {
    if (states.some((s) => s.status === status)) return status;
  }
  return "none";
}

function splitSummary(station: Workstation, components: ComponentState[]): StationState {
  const fed = components.filter((c) => c.topic);
  const readings = fed.filter((c) => c.powerW !== null);
  const offlineCount = fed.filter((c) => c.detail === "Plug offline").length;
  const status = overallStatus(components);
  const detail = !fed.length
    ? "Split · no plugs"
    : offlineCount
      ? `${offlineCount} plug${offlineCount === 1 ? "" : "s"} offline`
      : `Split · ${fed.length} of ${components.length} plugs`;
  return {
    station, split: true, components,
    target: station.id, topic: null, plug: null, status, detail,
    powerW: readings.length ? readings.reduce((sum, c) => sum + (c.powerW ?? 0), 0) : null,
    plugCount: fed.length, offlineCount,
  };
}

/** The live state of any allocation target. */
function targetStates(s: PlugStatus | null): (target: string) => PlugState {
  const byTopic = new Map((s?.plugs ?? []).map((p) => [p.topic, p]));
  return (target) => {
    const topic = s?.stations?.[target] ?? null;
    return plugState(target, topic, topic ? byTopic.get(topic) ?? null : null);
  };
}

/** One entry per workstation, in catalogue order. */
export function stationStates(s: PlugStatus | null): StationState[] {
  const split = new Set(s?.split ?? []);
  const stateOf = targetStates(s);
  return WORKSTATIONS.map((ws) => {
    const components = COMPONENTS.map((component) => ({
      ...stateOf(targetId(ws.id, component.id)), component,
    }));
    if (split.has(ws.id)) return splitSummary(ws, components);
    const whole = stateOf(ws.id);
    return {
      ...whole, station: ws, split: false, components,
      plugCount: whole.topic ? 1 : 0,
      offlineCount: whole.detail === "Plug offline" ? 1 : 0,
    };
  });
}

/** One entry per DSL Lab device, in DSL_DEVICES order. */
export function dslStates(s: PlugStatus | null): DslDeviceState[] {
  const stateOf = targetStates(s);
  return DSL_DEVICES.map((device) => ({ ...stateOf(device.id), device }));
}

export function formatWatts(watts: number | null): string {
  if (watts === null) return "—";
  if (watts < 1000) return `${Math.round(watts)} W`;
  return `${(watts / 1000).toFixed(2)} kW`;
}
