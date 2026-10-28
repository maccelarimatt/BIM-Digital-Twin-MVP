/**
 * The VLC room's ceiling camera as a still refreshed about once a second
 * (/api/vlc/camera.jpg, see pysim/vlc_camera.py), for checking who is where
 * while capturing and predicting positions.
 *
 * Each frame is requested only after the previous one settles, and nothing
 * is requested while the frame is off screen or the tab is hidden, so the
 * camera adds no load on the LNS-2.4G hotspot unless someone is watching.
 */

const REFRESH_MS = 1000;
const RETRY_MS = 5000;

export function cameraFrameHtml(): string {
  return `
    <div class="camera-frame vlc-camera-frame">
      <img data-role="camera-img" alt="Live still from the VLC room's ceiling camera" hidden>
      <div class="camera-empty" data-role="camera-empty">Connecting to the room camera…</div>
    </div>`;
}

/** Start refreshing the frame inside `container`. `onState` reports
 * whether the latest request produced a frame. */
export function mountRoomCamera(container: HTMLElement, onState?: (live: boolean) => void): void {
  const img = container.querySelector<HTMLImageElement>("[data-role='camera-img']")!;
  const empty = container.querySelector<HTMLElement>("[data-role='camera-empty']")!;
  let timer: number | undefined;

  const schedule = (ms: number) => {
    window.clearTimeout(timer);
    timer = window.setTimeout(request, ms);
  };
  const request = () => {
    if (document.hidden || container.offsetParent === null) {
      schedule(REFRESH_MS);
      return;
    }
    img.src = `/api/vlc/camera.jpg?t=${Date.now()}`;
  };

  img.addEventListener("load", () => {
    img.hidden = false;
    empty.hidden = true;
    onState?.(true);
    schedule(REFRESH_MS);
  });
  img.addEventListener("error", () => {
    img.hidden = true;
    empty.hidden = false;
    empty.textContent = "The room camera is not reachable.";
    onState?.(false);
    schedule(RETRY_MS);
  });
  request();
}
