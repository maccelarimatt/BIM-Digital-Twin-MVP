/**
 * WebSocket client for the pysim apartment simulator.
 *
 * Mirrors the exact schema pysim publishes -- see pysim/README.md and
 * pysim/server.py. Reconnects on close with a 1 s back-off.
 */

// ---------------------------------------------------------------------
// Wire schema (server -> client)
// ---------------------------------------------------------------------

export type CircuitId =
  | "circuit_lights"
  | "circuit_kitchen_power"
  | "circuit_washing_machine"
  | "circuit_geyser"
  | "circuit_general_plugs"
  | "circuit_essential";

export type SourceState = "grid" | "ups" | "off";

export interface CircuitState {
  power_w: number;
  source: SourceState;
}

export interface SimState {
  type: "state";
  sim_time_s: number;
  time_scale: number;
  grid_on: boolean;
  ups_soc_percent: number;
  circuits: Record<CircuitId, CircuitState>;
  loads: Record<string, boolean>;
  lights: Record<"main" | "bedroom" | "bathroom", boolean>;
}

// ---------------------------------------------------------------------
// Wire schema (client -> server)
// ---------------------------------------------------------------------

export type Command =
  | { type: "command"; target: "grid";       on: boolean }
  | { type: "command"; target: "load";       id: string;  on: boolean }
  | { type: "command"; target: "lights";     id: "main" | "bedroom" | "bathroom"; on: boolean }
  | { type: "command"; target: "time_scale"; value: number };

// ---------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------

export type ConnState = "connecting" | "connected" | "disconnected";

export interface SimClientCallbacks {
  onState(state: SimState): void;
  onConn(state: ConnState): void;
}

export class SimClient {
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private readonly url: string;
  private readonly callbacks: SimClientCallbacks;

  constructor(url: string, callbacks: SimClientCallbacks) {
    this.url = url;
    this.callbacks = callbacks;
  }

  connect(): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    this.callbacks.onConn("connecting");
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.addEventListener("open", () => {
      this.callbacks.onConn("connected");
    });
    ws.addEventListener("message", (e) => {
      let msg: unknown;
      try {
        msg = JSON.parse(typeof e.data === "string" ? e.data : "");
      } catch {
        console.warn("Bad JSON from server", e.data);
        return;
      }
      if (this.isState(msg)) this.callbacks.onState(msg);
    });
    ws.addEventListener("close", () => {
      this.callbacks.onConn("disconnected");
      this.scheduleReconnect();
    });
    ws.addEventListener("error", () => {
      // Browsers fire 'error' shortly before 'close'; the close handler
      // is the one that reschedules. No state change here.
    });
  }

  send(cmd: Command): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(cmd));
    } else {
      console.warn("WS not open; dropping", cmd);
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) return;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, 1000);
  }

  private isState(m: unknown): m is SimState {
    if (typeof m !== "object" || m === null) return false;
    const obj = m as Record<string, unknown>;
    return obj.type === "state" && typeof obj.grid_on === "boolean"
      && typeof obj.ups_soc_percent === "number"
      && typeof obj.circuits === "object";
  }
}
