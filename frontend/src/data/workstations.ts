/**
 * Electronics-lab workstation catalogue.
 *
 * The lab has 90 identical benches arranged in six rows of 15
 * (rows A - F). Each carries a typical test kit: oscilloscope,
 * power supply, function generator, DMM, and a bench PC.
 *
 * All values here are DUMMY. The active/idle split and the
 * per-station power draw are generated deterministically from a
 * seeded PRNG so a page reload always yields the same numbers --
 * no jitter across refreshes.
 *
 * When live IoT telemetry lands (see iot/README.md), the shape of
 * each row is what a normaliser message would map onto; the id
 * matches what the ESP32-node topic_map would carry.
 */

export interface Workstation {
  /** Canonical id, mirrors the future Pset_BidvestDigitalTwin.id. */
  id: string;
  /** Human-readable label used in the dashboard + assets table. */
  label: string;
  /** Row letter (A - F). */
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
const STATIONS_PER_ROW = STATION_COUNT / ROWS.length;   // 15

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
    const rowIndex = Math.floor((i - 1) / STATIONS_PER_ROW);
    const row = ROWS[Math.min(rowIndex, ROWS.length - 1)];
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
