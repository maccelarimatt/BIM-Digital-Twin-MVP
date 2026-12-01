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

import type { Plug, PlugStatus, PowerNode } from "../plugsClient";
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
  { id: "dsl_oscilloscope", label: "Oscilloscope" },
] as const;

/**
 * The VLC room's electrical components (see vlcRoomDesk.ts), one plug
 * target each; the ids match pysim/plugs.py VLC_ROOM_DEVICES. The mains
 * floor socket behind the room's west tarp feeds the UPS, which feeds the
 * PC and the monitor (pysim/power_chain.py). The room lights are one
 * component on one plug; it keeps the id it had in the DSL Lab so its
 * plug allocation carries over.
 */
export const VLC_ROOM_DEVICES = [
  { id: "vlc_mains", label: "Main power socket" },
  { id: "vlc_ups", label: "UPS" },
  { id: "vlc_pc", label: "PC" },
  { id: "vlc_monitor", label: "Monitor" },
  { id: "dsl_vlc_lights", label: "Room lights" },
] as const;

/** Work areas whose devices have plugs of their own, outside the stations. */
export const AREAS = [
  { id: "dsl", label: "DSL Lab", devices: DSL_DEVICES },
  { id: "vlc", label: "VLC Room", devices: VLC_ROOM_DEVICES },
] as const;

export type DslDeviceId = (typeof DSL_DEVICES)[number]["id"];
export type VlcRoomDeviceId = (typeof VLC_ROOM_DEVICES)[number]["id"];
export type AreaId = (typeof AREAS)[number]["id"];
export type AreaDeviceId = DslDeviceId | VlcRoomDeviceId;
export interface AreaDevice {
  id: AreaDeviceId;
  label: string;
}
export type Area = (typeof AREAS)[number];

/** The area a device id belongs to, or undefined for any other target. */
export function areaOf(target: string): Area | undefined {
  return AREAS.find((a) => a.devices.some((d) => d.id === target));
}

/** Allocation target: "workstation_NN", "workstation_NN:<component>" or
 * an area device id. */
export function targetId(stationId: string, component?: ComponentId): string {
  return component ? `${stationId}:${component}` : stationId;
}

/** "Station 01", "Station 01 · Oscilloscope" or "DSL Lab · Monitor 1". */
export function targetLabel(target: string): string {
  const area = areaOf(target);
  if (area) return `${area.label} · ${area.devices.find((d) => d.id === target)!.label}`;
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

export interface AreaDeviceState extends PlugState {
  device: AreaDevice;
  area: Area;
  /** The device's link in the VLC room's power chain, if it is one. */
  chain: PowerNode | null;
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

/** One entry per device of an area, in its catalogue order. A power-chain
 * link (pysim/power_chain.py) describes its state by its supply instead,
 * e.g. "On UPS battery" or "No power from the UPS". */
export function areaStates(s: PlugStatus | null, areaId: AreaId): AreaDeviceState[] {
  const stateOf = targetStates(s);
  const area = AREAS.find((a) => a.id === areaId)!;
  return area.devices.map((device) => {
    const state = stateOf(device.id);
    const chain = s?.power_chain?.nodes[device.id] ?? null;
    const detail = chain && state.topic ? chain.summary : state.detail;
    return { ...state, detail, device, area, chain };
  });
}

/** Every area device, DSL Lab first. */
export function allAreaStates(s: PlugStatus | null): AreaDeviceState[] {
  return AREAS.flatMap((a) => areaStates(s, a.id));
}

export function formatWatts(watts: number | null): string {
  if (watts === null) return "—";
  if (watts < 1000) return `${Math.round(watts)} W`;
  return `${(watts / 1000).toFixed(2)} kW`;
}
