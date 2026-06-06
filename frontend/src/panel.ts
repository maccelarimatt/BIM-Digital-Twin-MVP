/**
 * Side-panel UI: system status, per-circuit readouts, toggle buttons,
 * and time-scale selector.
 *
 * The panel is pure DOM -- no framework. It exposes update(state) for
 * the latest WebSocket snapshot and setConn(state) for the connection
 * indicator; everything else is wired by event listeners in its
 * constructor.
 */

import type { MarkerLayer } from "./markers";
import type {
  CircuitId,
  ConnState,
  SimClient,
  SimState,
} from "./websocket";

interface LoadDef { id: string; label: string; circuit: CircuitId }
interface LightRoomDef { id: "main" | "bedroom" | "bathroom"; label: string }

const LOADS: LoadDef[] = [
  { id: "load_oven",            label: "Oven",            circuit: "circuit_kitchen_power" },
  { id: "load_geyser",          label: "Geyser",          circuit: "circuit_geyser" },
  { id: "load_washing_machine", label: "Washing",         circuit: "circuit_washing_machine" },
  { id: "load_fridge",          label: "Fridge",          circuit: "circuit_essential" },
  { id: "load_plug_1",          label: "Plug 1",          circuit: "circuit_general_plugs" },
  { id: "load_plug_2",          label: "Plug 2",          circuit: "circuit_general_plugs" },
  { id: "load_plug_3",          label: "Plug 3",          circuit: "circuit_general_plugs" },
  { id: "load_plug_4",          label: "Plug 4",          circuit: "circuit_general_plugs" },
];

const LIGHT_ROOMS: LightRoomDef[] = [
  { id: "main",     label: "Main" },
  { id: "bedroom",  label: "Bedroom" },
  { id: "bathroom", label: "Bathroom" },
];

const CIRCUIT_ORDER: CircuitId[] = [
  "circuit_lights",
  "circuit_kitchen_power",
  "circuit_washing_machine",
  "circuit_geyser",
  "circuit_general_plugs",
  "circuit_essential",
];

/** Friendly display names for the CIRCUITS section. The raw IDs
 * (circuit_kitchen_power, ...) are useful for code lookups but read
 * poorly in the UI. */
const CIRCUIT_DISPLAY: Record<CircuitId, string> = {
  circuit_lights:           "Lights",
  circuit_kitchen_power:    "Kitchen Power",
  circuit_washing_machine:  "Washing Machine",
  circuit_geyser:           "Geyser",
  circuit_general_plugs:    "General Plugs",
  circuit_essential:        "Essential (Fridge)",
};

/** Circuits supplied by the UPS during loadshedding. Buttons for loads
 * on UPS-backed circuits stay enabled while the UPS still has charge.
 * Loads on the other (grid-only) circuits go disabled the moment the
 * grid drops. */
const UPS_BACKED: Set<CircuitId> = new Set([
  "circuit_essential",
  "circuit_lights",
  "circuit_general_plugs",
]);

const TIME_SCALES = [1, 10, 60];

export class Panel {
  // Dynamic DOM nodes we keep references to for fast updates.
  private connEl: HTMLElement;
  private gridBtn: HTMLButtonElement;
  private gridLabelEl: HTMLElement;
  private socPctEl: HTMLElement;
  private socBarEl: HTMLElement;
  private simTimeEl: HTMLElement;
  private totalLoadEl: HTMLElement;

  private loadBtns: Map<string, HTMLButtonElement> = new Map();
  private lightBtns: Map<string, HTMLButtonElement> = new Map();
  private tsBtns: Map<number, HTMLButtonElement> = new Map();
  private circuitRows: Map<CircuitId, {
    powerEl: HTMLElement; pillEl: HTMLElement; rowEl: HTMLElement;
    visBtn: HTMLButtonElement;
  }> = new Map();
  /** Per-circuit marker visibility, tracked locally so the button can
   * remember its state across re-renders. */
  private circuitVisible: Map<CircuitId, boolean> = new Map();

  private lastGridOn = true;
  private readonly client: SimClient;
  private readonly markers: MarkerLayer | null;

  constructor(client: SimClient, markers: MarkerLayer | null = null) {
    this.client = client;
    this.markers = markers;
    this.connEl = document.getElementById("conn")!;
    this.gridBtn = document.createElement("button");
    this.gridLabelEl = document.createElement("strong");
    this.socPctEl = document.createElement("span");
    this.socBarEl = document.createElement("div");
    this.simTimeEl = document.createElement("span");
    this.totalLoadEl = document.createElement("span");

    this.buildSystem();
    this.buildCircuits();
    this.buildLoads();
    this.buildLights();
    this.buildTimeScale();
    this.buildFooterHint();
  }

  setConn(state: ConnState): void {
    this.connEl.textContent = state;
    this.connEl.classList.toggle("ok", state === "connected");
  }

  update(state: SimState): void {
    this.lastGridOn = state.grid_on;

    // ---- system ----
    this.gridLabelEl.textContent = state.grid_on ? "ON" : "OFF (loadshed)";
    this.gridBtn.classList.toggle("grid-on", state.grid_on);
    this.gridBtn.classList.toggle("grid-off", !state.grid_on);

    this.socPctEl.textContent = `${state.ups_soc_percent.toFixed(1)}%`;
    this.socBarEl.style.width = `${state.ups_soc_percent}%`;
    this.socBarEl.classList.toggle("low", state.ups_soc_percent < 20);
    this.simTimeEl.textContent = formatSimTime(state.sim_time_s);

    // ---- circuits ----
    let total = 0;
    for (const cid of CIRCUIT_ORDER) {
      const cs = state.circuits[cid];
      if (!cs) continue;
      total += cs.power_w;
      const row = this.circuitRows.get(cid);
      if (!row) continue;
      row.powerEl.textContent = `${cs.power_w.toFixed(0)} W`;
      row.pillEl.textContent = cs.source;
      row.pillEl.className = `pill ${cs.source}`;
    }
    this.totalLoadEl.textContent = `${total.toFixed(0)} W`;

    // ---- toggle button states from echoed load/lights state ----
    // A button is disabled when its circuit is currently unpowered:
    //   * Grid-only circuits: disabled when the grid is off.
    //   * UPS-backed circuits: disabled only when grid is off AND
    //     the UPS has been drained (soc <= 0).
    const blackout = !state.grid_on && state.ups_soc_percent <= 0;
    for (const ld of LOADS) {
      const btn = this.loadBtns.get(ld.id);
      if (!btn) continue;
      const upsBacked = UPS_BACKED.has(ld.circuit);
      const disabled = blackout || (!state.grid_on && !upsBacked);
      this.setBtnDisabled(btn, disabled);
      btn.classList.toggle("on", !disabled && !!state.loads[ld.id]);
    }
    for (const [id, btn] of this.lightBtns) {
      // Lights are on circuit_lights (UPS-backed) -- only blackout.
      const disabled = blackout;
      this.setBtnDisabled(btn, disabled);
      const on = !!state.lights[id as "main" | "bedroom" | "bathroom"];
      btn.classList.toggle("on", !disabled && on);
    }
    for (const [v, btn] of this.tsBtns) {
      btn.classList.toggle("on", v === state.time_scale);
    }
  }

  /** Set the disabled state on a load/lights toggle button. We touch
   * both the `disabled` attribute (browser-level click suppression)
   * and a CSS class so we can fade the button visually. */
  private setBtnDisabled(btn: HTMLButtonElement, disabled: boolean): void {
    btn.disabled = disabled;
    btn.classList.toggle("disabled", disabled);
  }

  // -------------------------------------------------------------------
  // Section builders
  // -------------------------------------------------------------------

  private buildSystem(): void {
    const root = document.getElementById("system")!;
    root.innerHTML = "";
    root.append(sectionTitle("System"));

    // Grid row
    const gridRow = kvRow("Grid", this.gridLabelEl);
    this.gridBtn.className = "toggle grid-toggle grid-on";
    this.gridBtn.textContent = "Toggle";
    this.gridBtn.addEventListener("click", () => {
      this.client.send({ type: "command", target: "grid", on: !this.lastGridOn });
    });
    gridRow.appendChild(this.gridBtn);
    root.appendChild(gridRow);

    // UPS SOC row
    const socRow = kvRow("UPS SOC", this.socPctEl);
    root.appendChild(socRow);
    const socBarWrap = document.createElement("div");
    socBarWrap.className = "soc-bar";
    this.socBarEl.className = "soc-bar-fill";
    this.socBarEl.style.width = "100%";
    socBarWrap.appendChild(this.socBarEl);
    root.appendChild(socBarWrap);

    // Total + sim-time
    root.appendChild(kvRow("Total load", this.totalLoadEl));
    root.appendChild(kvRow("Sim time", this.simTimeEl));
  }

  private buildCircuits(): void {
    const root = document.getElementById("circuits")!;
    root.innerHTML = "";
    root.append(sectionTitle("Circuits"));
    for (const cid of CIRCUIT_ORDER) {
      const row = document.createElement("div");
      row.className = "circuit-row";

      const name = document.createElement("span");
      name.className = "name";
      name.textContent = CIRCUIT_DISPLAY[cid];

      const power = document.createElement("span");
      power.className = "power";
      power.textContent = "0 W";

      const pill = document.createElement("span");
      pill.className = "pill off";
      pill.textContent = "off";

      // Marker visibility toggle: filled dot when markers are visible,
      // hollow dot when hidden. No-op when the marker layer is absent
      // (the user passed ?no-markers).
      const visBtn = document.createElement("button");
      visBtn.className = "vis-toggle on";
      visBtn.type = "button";
      visBtn.title = "Show / hide markers for this circuit";
      visBtn.textContent = "●";  // filled circle
      this.circuitVisible.set(cid, true);
      if (!this.markers) {
        visBtn.disabled = true;
        visBtn.title = "Markers disabled (?no-markers)";
      }
      visBtn.addEventListener("click", () => {
        const nowVisible = !this.circuitVisible.get(cid);
        this.circuitVisible.set(cid, nowVisible);
        visBtn.classList.toggle("on", nowVisible);
        visBtn.textContent = nowVisible ? "●" : "○";  // ● / ○
        this.markers?.setCircuitVisible(cid, nowVisible);
      });

      row.append(name, power, pill, visBtn);
      root.appendChild(row);

      this.circuitRows.set(cid, { rowEl: row, powerEl: power, pillEl: pill, visBtn });
    }
  }

  private buildLoads(): void {
    const root = document.getElementById("loads")!;
    root.innerHTML = "";
    root.append(sectionTitle("Loads"));
    const row = document.createElement("div");
    row.className = "btn-row";
    for (const ld of LOADS) {
      const btn = document.createElement("button");
      btn.className = "toggle";
      btn.textContent = ld.label;
      btn.addEventListener("click", () => {
        const newOn = !btn.classList.contains("on");
        this.client.send({ type: "command", target: "load", id: ld.id, on: newOn });
      });
      row.appendChild(btn);
      this.loadBtns.set(ld.id, btn);
    }
    root.appendChild(row);
  }

  private buildLights(): void {
    const root = document.getElementById("lights")!;
    root.innerHTML = "";
    root.append(sectionTitle("Lights (room groups)"));
    const row = document.createElement("div");
    row.className = "btn-row";
    for (const rm of LIGHT_ROOMS) {
      const btn = document.createElement("button");
      btn.className = "toggle";
      btn.textContent = rm.label;
      btn.addEventListener("click", () => {
        const newOn = !btn.classList.contains("on");
        this.client.send({ type: "command", target: "lights", id: rm.id, on: newOn });
      });
      row.appendChild(btn);
      this.lightBtns.set(rm.id, btn);
    }
    root.appendChild(row);
  }

  private buildTimeScale(): void {
    const root = document.getElementById("time-scale")!;
    root.innerHTML = "";
    root.append(sectionTitle("Time scale"));
    const row = document.createElement("div");
    row.className = "btn-row";
    for (const v of TIME_SCALES) {
      const btn = document.createElement("button");
      btn.className = "ts-btn";
      btn.textContent = `${v}x`;
      btn.addEventListener("click", () => {
        this.client.send({ type: "command", target: "time_scale", value: v });
      });
      row.appendChild(btn);
      this.tsBtns.set(v, btn);
    }
    root.appendChild(row);
  }

  private buildFooterHint(): void {
    const root = document.getElementById("footer-hint")!;
    root.innerHTML = `
      Marker colour = circuit source state.
      <code>?pick</code> in the URL logs clicked world coordinates to the
      console -- use these to fill in <code>src/config/markers.json</code>.
    `;
  }
}

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------

function sectionTitle(text: string): HTMLElement {
  const el = document.createElement("div");
  el.className = "section-title";
  el.textContent = text;
  return el;
}

function kvRow(key: string, valueEl: HTMLElement): HTMLElement {
  const row = document.createElement("div");
  row.className = "kv-row";
  const k = document.createElement("span");
  k.textContent = key;
  valueEl.classList.add("v");
  row.append(k, valueEl);
  return row;
}

function formatSimTime(s: number): string {
  if (s < 60) return `${s.toFixed(1)} s`;
  if (s < 3600) return `${(s / 60).toFixed(1)} min`;
  return `${(s / 3600).toFixed(2)} h`;
}
