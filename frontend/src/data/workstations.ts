/**
 * Electronics-lab workstation catalogue.
 *
 * The lab has 15 workbenches with six workstations per table. Each
 * workstation carries a typical test kit: oscilloscope, power supply,
 * function generator, DMM, and a bench PC.
 *
 * All values here are DUMMY. The active/idle split and the
 * per-station power draw are generated deterministically from a
 * seeded PRNG so a page reload always yields the same numbers --
 * no jitter across refreshes.
 *
 * When live IoT telemetry lands (see iot/README.md), the shape of
 * each record is what a normaliser message would map onto; the id
 * matches what the ESP32-node topic_map would carry.
 */

export interface Workstation {
  /** Canonical id, mirrors the future Pset_BidvestDigitalTwin.id. */
  id: string;
  /** Human-readable label used in the dashboard + assets table. */
  label: string;
  /** Position letter (A - F) on the parent table. */
  row: string;
  /** Whether the bench is currently in use. Drives colour + KPIs. */
  active: boolean;
  /** Instantaneous power draw in Watts. */
  power_w: number;
  /** Room / area the bench sits in (all one hall for now). */
  area: string;
}

export const STATION_COUNT = 90;
export const ROWS = ["A", "B", "C", "D", "E", "F"] as const;
export const WORKSTATIONS_PER_TABLE = 6;
export const TABLE_COUNT = STATION_COUNT / WORKSTATIONS_PER_TABLE;

export type WorkstationPowerStatus = "idle" | "on" | "issue";

/** Temporary demo thresholds until real device state/fault telemetry exists. */
export const POWER_STATUS_THRESHOLDS = Object.freeze({
  idleBelowW: 50,
  issueAboveW: 300,
});

export function workstationPowerStatus(powerW: number): WorkstationPowerStatus {
  if (powerW < POWER_STATUS_THRESHOLDS.idleBelowW) return "idle";
  if (powerW > POWER_STATUS_THRESHOLDS.issueAboveW) return "issue";
  return "on";
}

/** Deterministic PRNG so the dashboard doesn't jitter on reload. */
function seededRand(i: number, salt = 0): number {
  const x = Math.sin(i * 12.9898 + salt * 78.233) * 43758.5453;
  return x - Math.floor(x);
}

function buildWorkstations(): Workstation[] {
  const out: Workstation[] = [];
  for (let i = 1; i <= STATION_COUNT; i++) {
    // ~69 % active -> gives us the "62/90 active" KPI.
    const active = seededRand(i, 1) > 0.31;
    // Active benches draw 120-340 W (scope + PSU + gen + PC + sig).
    // Idle benches draw 15-40 W (equipment standby only).
    const power = active
      ? Math.round(120 + seededRand(i, 2) * 220)
      : Math.round(15 + seededRand(i, 3) * 25);
    // Records are table-major: every consecutive group of six maps to
    // the six physical positions on one table. Cycling A-F keeps the
    // dashboard's row/position field evenly distributed (15 each).
    const row = ROWS[(i - 1) % ROWS.length];
    out.push({
      id: `workstation_${String(i).padStart(2, "0")}`,
      label: `Station ${String(i).padStart(2, "0")}`,
      row,
      area: "Main hall",
      active,
      power_w: power,
    });
  }
  return out;
}

/** The frozen list. Import this rather than rolling your own copy. */
export const WORKSTATIONS: readonly Workstation[] = Object.freeze(buildWorkstations());

export const TOTAL_POWER_W = WORKSTATIONS.reduce((s, w) => s + w.power_w, 0);
export const ACTIVE_COUNT = WORKSTATIONS.filter((w) => w.active).length;
export const IDLE_COUNT = STATION_COUNT - ACTIVE_COUNT;
