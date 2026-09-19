/**
 * Live telemetry client.
 *
 * Polls /api/telemetry (served by pysim/server.py) and fans the result
 * out to subscribers. Polling rather than a socket because the server
 * is stdlib-only -- see pysim/server.py.
 *
 * Hardware is optional. When the BME280 or camera is absent the server
 * still answers 200 with `available: false`, and so does this module
 * when the request itself fails (an older deploy with no /api route).
 * Callers therefore only ever branch on `available`, never on errors,
 * and keep their placeholder data when it is false.
 */

export interface Bme280Reading {
  available: boolean;
  chip?: string;
  address?: string;
  temperature_c?: number;
  pressure_hpa?: number;
  humidity_percent?: number;
  error?: string;
}

export interface CameraInfo {
  available: boolean;
  model?: string;
  snapshot_url?: string;
  error?: string;
}

export interface Telemetry {
  ts: string;
  available: boolean;
  sensors: { bme280: Bme280Reading; camera: CameraInfo };
}

export const POLL_INTERVAL_MS = 3000;

const UNAVAILABLE: Telemetry = {
  ts: "",
  available: false,
  sensors: {
    bme280: { available: false, error: "no telemetry endpoint" },
    camera: { available: false, error: "no telemetry endpoint" },
  },
};

type Listener = (t: Telemetry) => void;

const listeners = new Set<Listener>();
let latest: Telemetry = UNAVAILABLE;
let timer: number | undefined;

export function latestTelemetry(): Telemetry {
  return latest;
}

async function poll(): Promise<void> {
  let next: Telemetry;
  try {
    const res = await fetch("/api/telemetry", { cache: "no-store" });
    next = res.ok ? ((await res.json()) as Telemetry) : UNAVAILABLE;
  } catch {
    next = UNAVAILABLE;
  }
  latest = next;
  for (const fn of listeners) fn(next);
}

/** Subscribe to telemetry. Starts the shared poller on first use and
 * delivers the most recent reading immediately. */
export function onTelemetry(fn: Listener): () => void {
  listeners.add(fn);
  fn(latest);

  if (timer === undefined) {
    void poll();
    timer = window.setInterval(() => void poll(), POLL_INTERVAL_MS);
  }
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0 && timer !== undefined) {
      window.clearInterval(timer);
      timer = undefined;
    }
  };
}

/**
 * Rolling history of live temperature samples.
 *
 * Real history has to be accumulated as it arrives -- the sensor has no
 * backlog to read. The dashboard therefore shows its placeholder series
 * until hardware appears, then switches to this buffer rather than
 * splicing real points onto invented ones.
 */
const MAX_HISTORY = 120;
const history: { t: Date; c: number }[] = [];

export function recordTemperature(celsius: number): void {
  history.push({ t: new Date(), c: celsius });
  if (history.length > MAX_HISTORY) history.shift();
}

export function temperatureHistory(): { labels: string[]; values: number[] } {
  return {
    labels: history.map((p) =>
      `${String(p.t.getHours()).padStart(2, "0")}:${String(p.t.getMinutes()).padStart(2, "0")}:${String(p.t.getSeconds()).padStart(2, "0")}`,
    ),
    values: history.map((p) => p.c),
  };
}
