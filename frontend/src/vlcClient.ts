/**
 * Shared poller for the VLC room (/api/vlc, served by pysim/vlc.py and
 * pysim/vlc_position.py), plus the position-model and camera actions.
 *
 * One request a second feeds every listener. Pages ask for the waveform
 * window they display (setVlcWindow); the Overview needs none, so the
 * largest window any visible page wants is requested. Camera people
 * tracking (and so the camera's Wi-Fi traffic) runs only while a VLC room
 * page is open. Polling pauses while the tab is hidden.
 */

export interface VlcWaveform {
  /** [seconds before the newest sample, mV], with null marking a gap. */
  points: ([number, number] | null)[];
  frequency_hz: number | null;
  frequency_status: string;
  mean_mv: number | null;
  rms_ac_mv: number | null;
  peak_to_peak_mv: number | null;
  coverage_fraction: number;
  analysis_duration_seconds: number;
  sample_rate_hz: number | null;
}

export interface VlcPhotodiode {
  side: "left" | "right";
  gpio: number | null;
  /** ok, no_reading (the ADC gave no valid sample), stale or waiting. */
  status: string;
  mv: number | null;
  installed: boolean;
  waveform: VlcWaveform;
}

export interface VlcReceiver {
  mac: string;
  wall: string | null;
  status: "live" | "stale";
  /** From the board's retained MQTT status: null until it has reported. */
  online: boolean | null;
  data_age_seconds: number;
  address: string | null;
  rssi_dbm: number | null;
  firmware: string | null;
  sample_rate_hz: number | null;
  /** Breaks in the sample stream seen by the Pi since the board started. */
  gaps: number;
  dropped_blocks: number | null;
  adc_overflows: number | null;
  photodiodes: VlcPhotodiode[];
}

export interface VlcMark { id: string; label: string; x: number; z: number }

export interface VlcPrediction {
  status: "acquiring" | "live" | "unavailable" | "stale" | "stopped";
  label: string | null;
  position: { x: number; z: number } | null;
  scores: Record<string, number>;
  updated_at: number | null;
  reason: string | null;
}

export interface VlcEvaluation {
  trained: string;
  train_count: number;
  test_count: number;
  training_accuracy: number | null;
  test_accuracy: number | null;
}

export interface VlcSession {
  id: string;
  created: string;
  /** LED frequency of a session from before the ceiling ESP was removed. */
  frequency_hz: number | null;
  channels: { key: string; label: string }[];
  reference: boolean;
  counts: Record<string, { train: number; test: number }>;
  model: VlcEvaluation | null;
}

export interface VlcPosition {
  marks: VlcMark[];
  scope: string;
  session: VlcSession | null;
  job: { kind: "capture" | "live"; label: string | null; split: string | null; message: string } | null;
  last: { ok: boolean; message: string; at: string } | null;
  live: { running: boolean; prediction: VlcPrediction | null };
}

export interface VlcStatus {
  available: boolean;
  /** The MQTT broker the boards and camera report to, host:port. */
  broker: string;
  connected: boolean;
  message: string;
  receivers: VlcReceiver[];
  position: VlcPosition;
  /** The last still request: available is null until one is made. */
  camera: {
    url: string; online: boolean; available: boolean | null; error: string | null;
    /** What the camera Pi reports about its camera, if it will not run (older servers omit it). */
    fault?: string | null;
    /** Under-voltage or throttling the camera Pi reports, if any. */
    power_warning?: string | null;
  };
  people: VlcPeople;
  /** Light sensing labelled and checked by the camera (absent from older servers). */
  camera_check?: VlcCameraCheck;
}

/** Camera people tracking (pysim/vlc_people.py). */
export interface VlcPeople {
  available: boolean;
  status: "live" | "uncertain" | "stale" | "unavailable" | "reference_required"
    | "reference_mismatch" | "capacity_exceeded";
  reason: string | null;
  count: number | null;
  reference: { captured: number | null; source: string | null } | null;
  tracks: VlcTrack[];
}

export interface VlcTrack {
  id: string;
  position: { x: number; z: number };
  heightSensitivityMetres: number;
  visibility: "observed" | "occluded";
  /** Placed by the feet rather than the body's core (far from the camera,
   * or cut off by the frame edge). */
  fromFeet: boolean;
  /** Which way the person faces; null until they have walked. */
  heading: VlcHeading | null;
  /** How long the track has stayed within about 0.25 m (absent from older servers). */
  stillSeconds?: number;
}

export interface VlcHeading {
  /** Rotation about +Y turning a figure that faces +Z (north). */
  rotationY: number;
  /** Compass bearing: north 0, east 90. */
  bearingDegrees: number;
  /** "walking": direction of travel; "standing": shoulder line under the
   * camera, signed by the earlier heading. */
  source: "walking" | "standing";
  /** Seconds since it was last updated; it is held while there is no
   * new evidence. */
  ageSeconds: number;
}

const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

/** "NE · walking", "E · standing" or "N · 12 s ago". */
export function headingText(h: VlcHeading | null): string {
  if (!h) return "unknown until they walk";
  const point = COMPASS[Math.round(h.bearingDegrees / 45) % 8];
  return h.ageSeconds > 2 ? `${point} · ${Math.round(h.ageSeconds)} s ago` : `${point} · ${h.source}`;
}

export interface EstimateComparison {
  /** Why the two cannot be compared right now, if they cannot. */
  note: string | null;
  camera: { x: number; z: number } | null;
  heading: VlcHeading | null;
  /** The mark nearest the camera position, and how far away it is. */
  nearestMark: VlcMark | null;
  nearestDistance: number | null;
  /** The light-sensing prediction's mark. */
  vlcMark: VlcMark | null;
  /** Distance from the camera position to the predicted mark, in metres. */
  error: number | null;
  agree: boolean | null;
}

/** Compare the camera track with the light-sensing prediction. The light
 * model is single-person, so this needs exactly one tracked person. */
export function compareEstimates(s: VlcStatus): EstimateComparison {
  const marks = s.position.marks;
  const people = s.people;
  const tracks = people?.tracks ?? [];
  const pred = s.position.live.prediction;
  const vlcMark = s.position.live.running && pred?.status === "live"
    ? marks.find((m) => m.id === pred.label) ?? null : null;
  const empty: EstimateComparison = { note: null, camera: null, heading: null, nearestMark: null,
    nearestDistance: null, vlcMark, error: null, agree: null };
  if (!people?.available) return { ...empty, note: "Camera tracking is not available on this host." };
  if (people.status === "reference_required") return { ...empty, note: "Capture an empty-room camera reference first." };
  if (tracks.length === 0) return { ...empty, note: people.status === "live" ? "The camera sees nobody." : people.reason };
  if (tracks.length > 1) return { ...empty, note: `The camera tracks ${tracks.length} people; light sensing assumes one.` };
  const camera = tracks[0].position;
  const dist = (m: VlcMark) => Math.hypot(m.x - camera.x, m.z - camera.z);
  const nearestMark = marks.reduce<VlcMark | null>((best, m) => !best || dist(m) < dist(best) ? m : best, null);
  return {
    note: vlcMark ? null : "Start live prediction to compare.",
    camera, heading: tracks[0].heading, nearestMark, nearestDistance: nearestMark ? dist(nearestMark) : null, vlcMark,
    error: vlcMark ? dist(vlcMark) : null,
    agree: vlcMark && nearestMark ? vlcMark.id === nearestMark.id : null,
  };
}

type Listener = (s: VlcStatus | null) => void;

const POLL_MS = 1000;
/** Missed polls before the data counts as stale (server unreachable). */
const STALE_POLLS = 3;

const listeners = new Set<Listener>();
const windows = new Map<string, number>();
let latest: VlcStatus | null = null;
let failures = 0;
let timer: number | undefined;
let inFlight = false;
let tracking = false;

// main.ts announces every route change.
window.addEventListener("twin:route", (e) => {
  tracking = ["sensing", "room"].includes((e as CustomEvent).detail);
});

export function latestVlc(): VlcStatus | null {
  return latest;
}

/** True when the server itself has stopped answering. */
export function vlcUnreachable(): boolean {
  return failures >= STALE_POLLS;
}

/** Ask for `seconds` of waveform plot on behalf of `owner` (0 for none). */
export function setVlcWindow(owner: string, seconds: number): void {
  windows.set(owner, seconds);
}

export function onVlc(fn: Listener): void {
  listeners.add(fn);
  if (latest) fn(latest);
  if (timer === undefined) {
    timer = window.setInterval(() => void poll(), POLL_MS);
    void poll();
  }
}

export async function poll(): Promise<void> {
  if (inFlight || document.hidden) return;
  inFlight = true;
  const window_ = Math.max(0, ...windows.values());
  try {
    const res = await fetch(`/api/vlc?window=${window_}${tracking ? "&track=1" : ""}`, { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    latest = await res.json() as VlcStatus;
    failures = 0;
  } catch {
    failures += 1;
    if (failures < STALE_POLLS) return;
  } finally {
    inFlight = false;
  }
  for (const fn of listeners) fn(latest);
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`/api/vlc/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  void poll();
  return data as T;
}

/** pysim/vlc_camera_check.py: photodiode readings labelled by the camera. */
export interface VlcCameraCheck {
  available: boolean;
  recording: boolean;
  live: boolean;
  job: string | null;
  counts: { person: number; empty: number };
  minutes: number;
  /** Half-metre floor squares with person readings: i from the east wall, j from the south wall. */
  cells: { i: number; j: number; n: number }[];
  cell_m: number;
  room: { width: number; depth: number };
  needs: { person: number; empty: number; cells: number; blocks: number };
  last: { kind: "person" | "empty" | "skipped"; reason?: string; note?: string | null; age_seconds: number } | null;
  skipped: { reason: string; count: number }[];
  evaluation: VlcCheckEvaluation | null;
  has_model: boolean;
  estimate: {
    camera: { x: number; z: number } | null;
    camera_view: "person" | "empty" | "unsure";
    position: { x: number; z: number } | null;
    /** Share of the nearest readings that had somebody in the room. */
    occupied: number | null;
    error_m: number | null;
    reason: string | null;
    age_seconds: number;
  } | null;
  live_median_error_m: number | null;
  live_count: number;
}

export interface VlcCheckEvaluation {
  evaluated: string;
  verdict: "insufficient" | "useful" | "weak" | "none";
  summary: string;
  channels: { key: string; label: string }[];
  excluded: { key: string; label: string; reason: string }[];
  person_readings: number;
  empty_readings: number;
  blocks: number;
  cells: number;
  median_error_m?: number;
  p80_error_m?: number;
  guess_median_error_m?: number;
  tested?: number;
  presence_accuracy?: number | null;
  presence_baseline?: number | null;
  response?: { key: string; label: string; person_shift_mv: number; person_spread_mv: number;
               empty_noise_mv: number | null; ratio: number | null }[];
}

export const vlcActions = {
  newSession: () => post<VlcPosition>("position/session", {}),
  capture: (label: string, split: "reference" | "train" | "test") =>
    post<VlcPosition>("position/capture", { label, split }),
  undo: () => post<VlcPosition>("position/undo", {}),
  train: () => post<VlcPosition>("position/train", {}),
  setLive: (running: boolean) => post<VlcPosition>("position/live", { running }),
  captureCameraReference: () => post<VlcPeople & { note?: string | null }>("camera/reference", {}),
  realignCamera: () => post<VlcPeople & { realign: { turned: boolean; turn_degrees: number; inliers: number;
                                                      matches: number; residual_degrees: number } }>("camera/realign", {}),
  checkRecord: (running: boolean) => post<VlcCameraCheck>("check/record", { running }),
  checkLive: (running: boolean) => post<VlcCameraCheck>("check/live", { running }),
  checkEvaluate: () => post<VlcCameraCheck>("check/evaluate", {}),
  checkClear: () => post<VlcCameraCheck>("check/clear", {}),
};

/** One-line comparison for the Sensing page and the Digital Twin sidebar. */
export function comparisonHtml(c: EstimateComparison): string {
  const m = (v: number) => `${v.toFixed(2)} m`;
  const rows: string[] = [];
  if (c.camera) {
    rows.push(`<div class="info-row"><span class="info-key">Camera</span><span class="info-val">
      ${c.camera.x.toFixed(2)}, ${c.camera.z.toFixed(2)} m
      ${c.nearestMark ? ` · nearest ${escapeHtml(c.nearestMark.label)} (${m(c.nearestDistance!)})` : ""}</span></div>`);
    rows.push(`<div class="info-row"><span class="info-key">Facing</span><span class="info-val">${escapeHtml(headingText(c.heading))}</span></div>`);
  }
  if (c.vlcMark) {
    rows.push(`<div class="info-row"><span class="info-key">Light sensing</span><span class="info-val">${escapeHtml(c.vlcMark.label)}</span></div>`);
  }
  if (c.error !== null) {
    rows.push(`<div class="info-row"><span class="info-key">Difference</span><span class="info-val">
      <span class="pill ${c.agree ? "pill-ok" : "pill-warn"}">${c.agree ? "Same mark" : "Different mark"}</span>
      ${m(c.error)}</span></div>`);
  }
  if (c.note) rows.push(`<div class="muted vlc-compare-note">${escapeHtml(c.note)}</div>`);
  return rows.join("");
}

/** Wall and side of a channel key ("mac:side"), for display. */
export function channelName(receivers: VlcReceiver[], mac: string, side: string): string {
  const wall = receivers.find((r) => r.mac === mac)?.wall ?? mac;
  return `${wall} ${side.toUpperCase()}`;
}

/** Whether a photodiode is arriving at (nearly) full rate: at least 85% of
 * its last four seconds of samples. A slower one still works for position
 * captures, which then take longer (pysim/vlc_position.py). */
export function channelUsable(rx: VlcReceiver, pd: VlcPhotodiode): boolean {
  const w = pd.waveform;
  return rx.status === "live" && pd.installed && pd.status === "ok"
    && w.coverage_fraction >= 0.85 && w.analysis_duration_seconds >= 3.9
    && ["detected", "no_periodic_signal", "sample_gaps"].includes(w.frequency_status)
    && w.mean_mv !== null && w.rms_ac_mv !== null;
}

/** Headline figures for the room, shared by the Overview and the lab twin. */
export interface VlcSummary {
  receiversLive: number;
  receiversExpected: number;
  /** The live light-sensing prediction's mark, when one is running. */
  position: string | null;
  cameraOnline: boolean;
}

export function vlcSummary(s: VlcStatus): VlcSummary {
  const pred = s.position.live.prediction;
  const mark = pred?.status === "live" ? s.position.marks.find((m) => m.id === pred.label) : undefined;
  return {
    receiversLive: s.receivers.filter((r) => r.status === "live").length,
    receiversExpected: 4,
    position: s.position.live.running && mark ? mark.label : null,
    cameraOnline: s.camera.online,
  };
}

export function escapeHtml(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]!);
}
