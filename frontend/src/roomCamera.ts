/**
 * The VLC room's ceiling camera as a still refreshed about once a second
 * (/api/vlc/camera.jpg, see pysim/vlc_camera.py), for checking who is where
 * while capturing and predicting positions.
 *
 * Each frame is requested only after the previous one settles, and nothing
 * is requested while the frame is off screen or the tab is hidden, so the
 * camera adds no load on the Wi-Fi unless someone is watching.
 *
 * The camera Pi sends stills over Wi-Fi, so now and then one arrives late.
 * A single miss keeps the last frame up (marked as waiting) instead of
 * blanking it; only a few misses in a row count as the camera being down,
 * and then the server's reason is shown rather than a generic message.
 */

const REFRESH_MS = 1000;
const RETRY_MS = 3000;
/** Misses in a row before the frame is taken down. */
const MISSES_BEFORE_DOWN = 3;
/** The server waits up to 4 s for a frame; give it a little longer. */
const REQUEST_TIMEOUT_MS = 8000;

export function cameraFrameHtml(): string {
  return `
    <div class="camera-frame vlc-camera-frame">
      <img data-role="camera-img" alt="Live still from the VLC room's ceiling camera" hidden>
      <div class="camera-empty" data-role="camera-empty">Connecting to the room camera…</div>
      <div class="camera-stale" data-role="camera-stale" hidden>Waiting for the camera…</div>
    </div>`;
}

/** Fetch one still, or throw with the server's reason. */
async function fetchFrame(): Promise<Blob> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(`/api/vlc/camera.jpg?t=${Date.now()}`, { cache: "no-store", signal: ctrl.signal });
  } catch {
    throw new Error(ctrl.signal.aborted ? "The camera took too long to answer." : "The Pi is not reachable.");
  } finally {
    window.clearTimeout(timer);
  }
  if (!res.ok) {
    let reason = `The Pi answered ${res.status}.`;
    try {
      const body = await res.json();
      if (body && typeof body.error === "string") reason = body.error;
    } catch { /* not JSON */ }
    throw new Error(reason);
  }
  return res.blob();
}

/** Start refreshing the frame inside `container`. `onState` reports
 * whether the camera is live, and why not when it is down. */
export function mountRoomCamera(
  container: HTMLElement,
  onState?: (live: boolean, reason: string | null) => void,
): void {
  const img = container.querySelector<HTMLImageElement>("[data-role='camera-img']")!;
  const empty = container.querySelector<HTMLElement>("[data-role='camera-empty']")!;
  const stale = container.querySelector<HTMLElement>("[data-role='camera-stale']")!;
  let timer: number | undefined;
  let misses = 0;
  let objectUrl: string | null = null;

  const schedule = (ms: number) => {
    window.clearTimeout(timer);
    timer = window.setTimeout(request, ms);
  };

  const request = async () => {
    if (document.hidden || container.offsetParent === null) {
      schedule(REFRESH_MS);
      return;
    }
    try {
      const blob = await fetchFrame();
      const url = URL.createObjectURL(blob);
      img.src = url;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = url;
      misses = 0;
      img.hidden = false;
      empty.hidden = true;
      stale.hidden = true;
      onState?.(true, null);
      schedule(REFRESH_MS);
    } catch (err) {
      misses += 1;
      const reason = (err as Error).message;
      if (misses < MISSES_BEFORE_DOWN && !img.hidden) {
        // Probably one late frame over Wi-Fi: keep the last one up.
        stale.hidden = false;
        schedule(REFRESH_MS);
        return;
      }
      img.hidden = true;
      stale.hidden = true;
      empty.hidden = false;
      empty.textContent = reason;
      onState?.(false, reason);
      schedule(RETRY_MS);
    }
  };

  void request();
}
