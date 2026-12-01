/**
 * VLC Room page (the LightNet-Sense installation in the lab's north-east
 * pocket).
 *
 * Live state of the LightNet-Sense installation: each wall receiver's two
 * photodiodes (voltage, waveform, dominant frequency, data coverage), the
 * room's LED beacons (roomLights.ts), the ceiling camera, the
 * light-sensing position model, and the camera check of light sensing
 * (cameraCheck.ts), where the camera labels the photodiode readings. The model is
 * trained here: an empty-room reference, then captures with one person
 * standing on each marked position, then Train. The ceiling ESP (sensing
 * LEDs and AM2301) has been removed, so captures use the room's light as
 * it is.
 *
 * Everything shown is live or explicitly absent; a board that stops
 * reporting goes stale rather than keeping its last reading.
 */

import { cameraCheckHtml, installCameraCheck } from "../cameraCheck";
import { cameraFrameHtml, mountRoomCamera } from "../roomCamera";
import { mountRoomLights } from "../roomLights";
import {
  channelUsable,
  compareEstimates,
  comparisonHtml,
  escapeHtml as esc,
  latestVlc,
  onVlc,
  setVlcWindow,
  vlcActions,
  vlcUnreachable,
  type VlcPeople,
  type VlcPhotodiode,
  type VlcPosition,
  type VlcReceiver,
  type VlcStatus,
} from "../vlcClient";

const WINDOWS = [0.1, 0.5, 2, 4];
const WINDOW_KEY = "vlc.window";
const EXPECTED_RECEIVERS = 4;

let mounted = false;

export function mountSensingPage(root: HTMLElement): void {
  if (mounted) return;
  mounted = true;

  const savedWindow = loadWindow();
  root.classList.add("page-sensing");
  root.innerHTML = `
    <div class="page-inner">
      <div class="page-header">
        <div>
          <h2 class="page-title">
            <span class="page-title-light">VLC Room</span>
            <span class="page-title-bold">Sensing</span>
          </h2>
        </div>
        <div class="page-actions">
          <a class="btn" href="#/room">Room in 3D</a>
          <span class="pill pill-neutral" id="vlc-net">Connecting…</span>
        </div>
      </div>

      <div class="notice" id="vlc-notice" hidden></div>
      <div class="kpi-row" id="vlc-kpis"></div>

      <section class="card vlc-card">
        <header class="card-header">
          <div>
            <h3>Wall receivers</h3>
            <div class="card-sub">Two BPW34 photodiodes per board · 4,000 samples/s · straight to the Pi over Wi-Fi</div>
          </div>
          <div class="segmented" id="vlc-window" role="group" aria-label="Waveform window">
            ${WINDOWS.map((w) => `<button class="segmented-btn${w === savedWindow ? " on" : ""}"
                type="button" data-window="${w}">${w < 1 ? `${w * 1000} ms` : `${w} s`}</button>`).join("")}
          </div>
        </header>
        <div class="vlc-receivers" id="vlc-receivers">
          <div class="empty-state">Waiting for the wall receivers…</div>
        </div>
      </section>

      <section class="card vlc-card">
        <header class="card-header">
          <div>
            <h3>Room lights</h3>
            <div class="card-sub">LED beacons on the Internet of Light service · switch, dim, find or send data</div>
          </div>
          <span class="pill pill-neutral" id="lights-pill">Connecting…</span>
        </header>
        <div class="lights-list" id="lights-list"></div>
      </section>

      <div class="grid-2">
        <section class="card vlc-card">
          <header class="card-header">
            <div>
              <h3>Position model</h3>
              <div class="card-sub">Coarse single-person position from photodiode fingerprints</div>
            </div>
            <span class="pill pill-neutral" id="vlc-pos-pill">—</span>
          </header>
          <div class="vlc-pos" id="vlc-pos"></div>
        </section>

        <section class="card vlc-card" id="vlc-camera">
          <header class="card-header">
            <div>
              <h3>Room camera</h3>
              <div class="card-sub">Ceiling camera · about 1 frame/s while this page is open · tracks people for comparison with light sensing</div>
            </div>
            <span class="pill pill-neutral" id="vlc-camera-pill">Connecting</span>
          </header>
          ${cameraFrameHtml()}
          <div class="vlc-tracking">
            <div class="vlc-step-head"><strong>Camera people tracking</strong>
              <span class="pill pill-neutral" id="vlc-people-pill">—</span></div>
            <div class="muted" id="vlc-people-reason"></div>
            <div id="vlc-compare"></div>
            <div class="vlc-tracking-actions">
              <button class="btn" type="button" id="vlc-camera-ref">Capture camera reference</button>
              <button class="btn" type="button" id="vlc-camera-realign"
                      title="The camera turned on its mount: measure the turn and correct its pose and reference">Re-align camera</button>
              <span class="muted">Capture with nobody in the room. Re-align after the camera has been knocked; anyone may be in the room.</span>
            </div>
            <p class="vlc-action-error" id="vlc-camera-ref-error" role="alert" hidden></p>
            <p class="muted" id="vlc-camera-ref-note" role="status" hidden></p>
          </div>
        </section>
      </div>

      ${cameraCheckHtml()}
    </div>`;

  setVlcWindow("sensing", savedWindow);
  // The Digital Twin needs no waveforms; only ask for them while visible.
  window.addEventListener("twin:route", (e) => {
    setVlcWindow("sensing", (e as CustomEvent).detail === "sensing" ? currentWindow(root) : 0);
  });

  root.querySelector("#vlc-window")!.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-window]");
    if (!btn) return;
    root.querySelectorAll("#vlc-window .segmented-btn").forEach((b) => b.classList.toggle("on", b === btn));
    const w = Number(btn.dataset.window);
    setVlcWindow("sensing", w);
    try { localStorage.setItem(WINDOW_KEY, String(w)); } catch { /* not remembered */ }
  });

  installPositionControls(root);
  mountRoomLights(root.querySelector<HTMLElement>("#lights-list")!, root.querySelector<HTMLElement>("#lights-pill")!);
  installCameraReference(root);
  installCameraCheck(root);
  const cameraPill = root.querySelector<HTMLElement>("#vlc-camera-pill")!;
  mountRoomCamera(root.querySelector<HTMLElement>("#vlc-camera")!, (live) => {
    const cam = latestVlc()?.camera;
    cameraPill.className = `pill ${live ? "pill-ok" : "pill-warn"}`;
    cameraPill.textContent = live ? "Live" : cam?.online ? "Camera fault" : "Offline";
  });
  window.addEventListener("twin:theme", () => drawAllWaves(root));
  window.addEventListener("resize", () => drawAllWaves(root));

  onVlc((s) => render(root, s));
}

function loadWindow(): number {
  try {
    const w = Number(localStorage.getItem(WINDOW_KEY));
    if (WINDOWS.includes(w)) return w;
  } catch { /* default */ }
  return 0.1;
}

function currentWindow(root: HTMLElement): number {
  return Number(root.querySelector<HTMLElement>("#vlc-window .on")?.dataset.window ?? 0.1);
}

// ---------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------

function render(root: HTMLElement, s: VlcStatus | null): void {
  const net = root.querySelector<HTMLElement>("#vlc-net")!;
  const notice = root.querySelector<HTMLElement>("#vlc-notice")!;
  const unreachable = vlcUnreachable() || !s;
  const live = s?.receivers.filter((r) => r.status === "live").length ?? 0;

  if (unreachable) {
    net.className = "pill pill-warn";
    net.textContent = "Reconnecting to the Pi…";
  } else if (!s.available) {
    net.className = "pill pill-crit";
    net.textContent = "Listener offline";
  } else {
    net.className = `pill ${live ? "pill-ok" : "pill-warn"}`;
    net.textContent = live ? "Boards connected" : "Waiting for ESPs";
  }

  notice.hidden = !unreachable && !!s?.available && s.receivers.length > 0;
  if (unreachable) {
    notice.innerHTML = "<strong>The Pi is not answering.</strong> Readings resume when it does.";
  } else if (!s.available) {
    notice.innerHTML = `<strong>The VLC room is not connected.</strong> ${esc(s.message)}`;
  } else {
    notice.innerHTML = `<strong>No ESPs are reporting.</strong> Every board joins the twin's own
      Wi-Fi and reports to the MQTT broker at ${esc(s.broker)}. ${s.connected
        ? "Check that the boards are powered; each one restarts itself if it cannot reach the broker for two minutes."
        : esc(s.message)}`;
  }

  if (!s) return;
  renderKpis(root, s);
  renderReceivers(root, s.receivers);
  renderPosition(root, s);
  renderPeople(root, s);
}

type KpiStatus = "normal" | "warning" | "critical";

function renderKpis(root: HTMLElement, s: VlcStatus): void {
  const live = s.receivers.filter((r) => r.status === "live");
  const usable = s.receivers.flatMap((r) => r.photodiodes.filter((pd) => channelUsable(r, pd))).length;
  const fitted = s.receivers.flatMap((r) => r.photodiodes.filter((pd) => pd.installed)).length;
  const pred = s.position.live.prediction;
  const predLive = pred?.status === "live";
  const mark = s.position.marks.find((m) => m.id === pred?.label);

  const kpis: { label: string; value: string; unit?: string; status: KpiStatus; sub: string }[] = [
    { label: "Wall receivers live", value: `${live.length}/${EXPECTED_RECEIVERS}`,
      status: live.length === EXPECTED_RECEIVERS ? "normal" : live.length ? "warning" : "critical",
      sub: `${usable} of ${fitted} fitted photodiodes at full rate; slower ones make captures take longer` },
    { label: "Room camera",
      value: !s.camera.online ? "Offline" : s.camera.fault ? "Fault" : "Online",
      status: !s.camera.online ? "warning" : s.camera.fault || s.camera.power_warning ? "warning" : "normal",
      sub: !s.camera.online ? "The camera Pi is not on the twin's Wi-Fi"
        : s.camera.fault ? `The Pi is connected; its camera: ${s.camera.fault}`
        : s.camera.power_warning ? `Camera Pi power: ${s.camera.power_warning}`
        : "Stills over MQTT while a VLC page is open" },
    { label: "Light-sensing position", value: predLive && mark ? mark.label : "—",
      status: "normal",
      sub: predLive && pred.label ? `${Math.round((pred.scores[pred.label] ?? 0) * 100)}% score · ${ago(pred.updated_at)}`
        : s.position.live.running ? (pred?.reason ?? "Collecting a fingerprint") : "Live prediction is off" },
  ];
  root.querySelector<HTMLElement>("#vlc-kpis")!.innerHTML = kpis.map((k) => `
    <article class="kpi-card kpi-${k.status}">
      <header class="kpi-header">
        <div class="kpi-label">${k.label}</div>
        <span class="status-dot status-${k.status}" title="${k.status}"></span>
      </header>
      <div class="kpi-value">
        <span class="kpi-num">${esc(k.value)}</span>
        ${k.unit ? `<span class="kpi-unit">${k.unit}</span>` : ""}
      </div>
      <div class="kpi-sub">${esc(k.sub)}</div>
    </article>`).join("");
}

function ago(epochSeconds: number | null): string {
  if (!epochSeconds) return "";
  const s = Math.max(0, Date.now() / 1000 - epochSeconds);
  return s < 2 ? "just now" : `${Math.round(s)} s ago`;
}

// --- receivers -------------------------------------------------------

const FREQUENCY_STATUS: Record<string, string> = {
  waiting: "Waiting",
  collecting: "Collecting",
  no_periodic_signal: "No modulation",
  sample_gaps: "Sample gaps",
  outside_sampling_range: "Out of range",
  stale: "Stale",
};

/** Latest waveform per canvas, so a theme flip or resize can redraw. */
const waves = new WeakMap<HTMLCanvasElement, VlcPhotodiode["waveform"]>();

function renderReceivers(root: HTMLElement, receivers: VlcReceiver[]): void {
  const box = root.querySelector<HTMLElement>("#vlc-receivers")!;
  if (!receivers.length) {
    if (!box.querySelector(".empty-state")) {
      box.innerHTML = `<div class="empty-state">Waiting for the wall receivers…</div>`;
    }
    return;
  }
  box.querySelector(".empty-state")?.remove();
  const windowSeconds = currentWindow(root);
  for (const rx of receivers) {
    let panel = box.querySelector<HTMLElement>(`[data-mac="${rx.mac}"]`);
    if (!panel) {
      panel = document.createElement("article");
      panel.className = "vlc-rx";
      panel.dataset.mac = rx.mac;
      panel.innerHTML = `
        <header class="vlc-rx-head">
          <strong>${esc(rx.wall ? `${rx.wall} wall` : "Unmapped board")}</strong>
          <span class="pill" data-field="status"></span>
        </header>
        <div class="vlc-rx-meta" data-field="meta"></div>
        ${rx.photodiodes.map((pd) => `
          <div class="vlc-ch" data-side="${pd.side}">
            <div class="vlc-ch-head">
              <span class="vlc-ch-name">${pd.side.toUpperCase()}</span>
              <span class="vlc-ch-mv" data-field="mv"></span>
            </div>
            ${pd.installed ? `<canvas class="vlc-wave" height="56"></canvas>` : ""}
            <div class="vlc-ch-stats" data-field="stats"></div>
          </div>`).join("")}`;
      box.appendChild(panel);
    }
    const liveRx = rx.status === "live";
    const status = panel.querySelector<HTMLElement>("[data-field='status']")!;
    status.className = `pill ${liveRx ? "pill-ok" : "pill-warn"}`;
    status.textContent = liveRx ? "Live" : "Stale";
    panel.querySelector<HTMLElement>("[data-field='meta']")!.textContent =
      `${boardLink(rx)} · ${rx.mac} · updated ${rx.data_age_seconds.toFixed(1)} s ago`
      + (rx.gaps ? ` · ${rx.gaps} gap${rx.gaps === 1 ? "" : "s"} since boot` : "");

    for (const pd of rx.photodiodes) {
      const ch = panel.querySelector<HTMLElement>(`.vlc-ch[data-side="${pd.side}"]`);
      if (!ch) continue;
      const w = pd.waveform;
      const mv = ch.querySelector<HTMLElement>("[data-field='mv']")!;
      const stats = ch.querySelector<HTMLElement>("[data-field='stats']")!;
      ch.classList.toggle("vlc-ch-unfitted", !pd.installed);
      if (!pd.installed) {
        mv.textContent = "Not fitted";
        stats.textContent = "No photodiode on this input; readings are floating noise.";
        continue;
      }
      const usable = channelUsable(rx, pd);
      ch.classList.toggle("vlc-ch-poor", liveRx && !usable);
      mv.textContent = pd.mv === null ? "—" : `${pd.mv} mV`;
      const freq = w.frequency_status === "detected" && w.frequency_hz !== null
        ? `${w.frequency_hz.toFixed(1)} Hz` : FREQUENCY_STATUS[w.frequency_status] ?? w.frequency_status;
      stats.innerHTML = liveRx
        ? `<span title="Mean over the last 4 s">Mean ${fmt(w.mean_mv)}</span>
           <span title="AC RMS (standard deviation) over the last 4 s">AC ${fmt(w.rms_ac_mv)}</span>
           <span title="Dominant modulation frequency">${esc(freq)}</span>
           <span title="Share of the last 4 s actually received" class="${w.coverage_fraction < 0.85 ? "vlc-warn" : ""}">
             ${Math.round(w.coverage_fraction * 100)}% received</span>`
        : `<span>${esc(pd.status)}</span>`;
      const canvas = ch.querySelector<HTMLCanvasElement>("canvas");
      if (canvas) {
        waves.set(canvas, w);
        canvas.dataset.window = String(windowSeconds);
        drawWave(canvas, w, windowSeconds);
      }
    }
  }
}

/** A board's Wi-Fi link: address and signal strength, from its MQTT info. */
function boardLink(board: { online: boolean | null; address: string | null; rssi_dbm: number | null }): string {
  if (board.online === false) return "Offline";
  const parts = [board.address ?? "Wi-Fi", board.rssi_dbm !== null ? `${board.rssi_dbm} dBm` : null];
  return parts.filter(Boolean).join(" · ");
}

function fmt(v: number | null): string {
  return v === null ? "—" : `${v.toFixed(1)} mV`;
}

function drawAllWaves(root: HTMLElement): void {
  root.querySelectorAll<HTMLCanvasElement>("canvas.vlc-wave").forEach((c) => {
    const w = waves.get(c);
    if (w) drawWave(c, w, Number(c.dataset.window ?? 0.1));
  });
}

function drawWave(canvas: HTMLCanvasElement, wave: VlcPhotodiode["waveform"], windowSeconds: number): void {
  const dpr = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight || 56;
  if (!width) return;
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }
  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const css = getComputedStyle(document.documentElement);
  const points = wave.points.filter((p): p is [number, number] => p !== null);
  if (!points.length) {
    ctx.fillStyle = css.getPropertyValue("--muted").trim();
    ctx.font = "12px sans-serif";
    ctx.fillText("No samples", 6, height / 2 + 4);
    return;
  }
  let lo = Math.min(...points.map((p) => p[1]));
  let hi = Math.max(...points.map((p) => p[1]));
  // A flat line still needs a visible band; 10 mV keeps noise readable.
  if (hi - lo < 10) { const mid = (hi + lo) / 2; lo = mid - 5; hi = mid + 5; }
  const pad = 4;
  const x = (t: number) => ((t + windowSeconds) / windowSeconds) * width;
  const y = (mv: number) => pad + (1 - (mv - lo) / (hi - lo)) * (height - 2 * pad);

  ctx.strokeStyle = css.getPropertyValue("--accent-line").trim() || "#1b99d6";
  ctx.lineWidth = 1.25;
  ctx.beginPath();
  let pen = false;
  for (const p of wave.points) {
    if (p === null) { pen = false; continue; }
    if (pen) ctx.lineTo(x(p[0]), y(p[1]));
    else ctx.moveTo(x(p[0]), y(p[1]));
    pen = true;
  }
  ctx.stroke();

  ctx.fillStyle = css.getPropertyValue("--muted").trim();
  ctx.font = "10px sans-serif";
  ctx.fillText(`${Math.round(hi)} mV`, 4, 11);
  ctx.fillText(`${Math.round(lo)} mV`, 4, height - 3);
}

// --- camera people tracking -------------------------------------------

const PEOPLE_STATUS: Record<VlcPeople["status"], [string, string]> = {
  live: ["pill-ok", "Tracking"],
  uncertain: ["pill-warn", "Uncertain"],
  stale: ["pill-warn", "Stale"],
  unavailable: ["pill-neutral", "Unavailable"],
  reference_required: ["pill-warn", "Reference needed"],
  reference_mismatch: ["pill-crit", "Recapture reference"],
  capacity_exceeded: ["pill-warn", "Too many"],
};

function renderPeople(root: HTMLElement, s: VlcStatus): void {
  const people = s.people;
  if (!people) return;
  const pill = root.querySelector<HTMLElement>("#vlc-people-pill")!;
  const [cls, text] = PEOPLE_STATUS[people.status] ?? ["pill-neutral", people.status];
  pill.className = `pill ${cls}`;
  pill.textContent = people.status === "live" ? `${text} · ${people.count ?? 0} ${people.count === 1 ? "person" : "people"}` : text;
  const reference = people.reference?.captured
    ? `Camera reference from ${new Date(people.reference.captured * 1000).toLocaleString()}.` : "";
  root.querySelector<HTMLElement>("#vlc-people-reason")!.textContent =
    [people.status === "live" ? null : people.reason, reference].filter(Boolean).join(" ");
  root.querySelector<HTMLElement>("#vlc-compare")!.innerHTML = comparisonHtml(compareEstimates(s));
  root.querySelector<HTMLButtonElement>("#vlc-camera-ref")!.hidden = !people.available;
}

function installCameraReference(root: HTMLElement): void {
  const btn = root.querySelector<HTMLButtonElement>("#vlc-camera-ref")!;
  const realign = root.querySelector<HTMLButtonElement>("#vlc-camera-realign")!;
  const error = root.querySelector<HTMLElement>("#vlc-camera-ref-error")!;
  const note = root.querySelector<HTMLElement>("#vlc-camera-ref-note")!;
  const run = async (button: HTMLButtonElement, action: () => Promise<string | null>) => {
    btn.disabled = realign.disabled = true;
    error.hidden = note.hidden = true;
    try {
      const text = await action();
      note.textContent = text ?? "";
      note.hidden = !text;
    } catch (err) {
      error.textContent = (err as Error).message;
      error.hidden = false;
    } finally {
      btn.disabled = realign.disabled = false;
      button.blur();
    }
  };
  btn.addEventListener("click", () => {
    if (!confirm("Capture the empty-room camera reference?\n\nNobody may be inside the room, and anything that will stay (the desk, the chair) should be in place.")) return;
    void run(btn, async () => (await vlcActions.captureCameraReference()).note ?? "Reference saved.");
  });
  realign.addEventListener("click", () => {
    void run(realign, async () => {
      const r = (await vlcActions.realignCamera()).realign;
      return r.turned
        ? `The camera had turned ${r.turn_degrees.toFixed(2)}°; pose and reference corrected (${r.inliers} of ${r.matches} room features agree).`
        : `The camera has not turned (${r.turn_degrees.toFixed(2)}°); nothing changed.`;
    });
  });
}

// --- position model --------------------------------------------------

let positionKey = "";
/** A refused action, shown for a while above the workflow. */
let actionError: { message: string; until: number } | null = null;

function renderPosition(root: HTMLElement, s: VlcStatus): void {
  const p = s.position;
  const box = root.querySelector<HTMLElement>("#vlc-pos")!;
  const pill = root.querySelector<HTMLElement>("#vlc-pos-pill")!;
  const session = p.session;
  const receiving = s.receivers.some((r) => r.status === "live");

  const [pillClass, pillText] = p.live.running ? ["pill-info", "Live"]
    : p.job ? ["pill-info", "Capturing"]
    : !session ? ["pill-neutral", "No session"]
    : !session.reference ? ["pill-warn", "Reference needed"]
    : session.model ? ["pill-ok", "Trained"] : ["pill-neutral", "Collecting"];
  pill.className = `pill ${pillClass}`;
  pill.textContent = pillText;

  if (actionError && Date.now() > actionError.until) actionError = null;
  // Rebuild only on a change.
  const key = JSON.stringify([p.session, p.job, p.last, p.live, receiving, actionError]);
  if (key === positionKey) return;
  positionKey = key;

  const busy = p.job !== null;
  const disabled = (extra = false) => (busy || !receiving || extra ? "disabled" : "");
  const pct = (v: number | null) => v === null ? "—" : `${Math.round(v * 100)}%`;
  const parts: string[] = [];

  if (actionError) {
    parts.push(`<div class="vlc-last err" role="alert">${esc(actionError.message)}</div>`);
  }
  if (p.job) {
    const what = p.job.kind === "live" ? "Live prediction"
      : p.job.split === "reference" ? "Capturing the empty-room reference"
      : `Capturing ${markLabel(p, p.job.label)} (${p.job.split === "test" ? "test" : "training"})`;
    parts.push(`<div class="vlc-job"><span class="vlc-spinner" aria-hidden="true"></span>
      <div><strong>${esc(what)}</strong><div class="muted">${esc(p.job.message)}</div></div></div>`);
  }
  if (p.last && !p.live.running) {
    parts.push(`<div class="vlc-last ${p.last.ok ? "ok" : "err"}" role="status">${esc(p.last.message)}</div>`);
  }
  if (!receiving) {
    parts.push(`<div class="vlc-last err">No wall receiver is reporting, so captures and live prediction are unavailable.</div>`);
  }

  if (!session) {
    parts.push(`
      <p class="vlc-text">A session holds one empty-room reference, the labelled captures and the
        trained model. Captures use the room's light as it is, so keep the lighting the same
        for the reference, the captures and live prediction.</p>
      ${newSessionForm(busy)}`);
  } else {
    const counts = session.counts;
    const trainedAll = p.marks.every((m) => counts[m.id]?.train > 0);
    const anyRows = p.marks.some((m) => counts[m.id]?.train || counts[m.id]?.test);
    parts.push(`
      <div class="info-row"><span class="info-key">Session</span><span class="info-val">${esc(session.id)}</span></div>
      ${session.frequency_hz !== null ? `<div class="info-row"><span class="info-key">LED frequency</span><span class="info-val">${session.frequency_hz} Hz
        (trained with the ceiling LEDs, which are gone: start a new session)</span></div>` : ""}
      <div class="info-row"><span class="info-key">Photodiodes</span><span class="info-val">${
        session.channels.length ? esc(session.channels.map((c) => c.label).join(", ")) : "Chosen by the reference"}</span></div>

      <ol class="vlc-steps">
        <li class="${session.reference ? "done" : ""}">
          <div class="vlc-step-head"><strong>Empty-room reference</strong>
            ${session.reference ? `<span class="pill pill-ok">Saved</span>` : ""}</div>
          ${session.reference ? `<div class="muted">Fingerprints are measured relative to it. Start a new session if the room changes.</div>`
            : `<div class="muted">Everyone leaves the room; the box and lighting stay as they will be during use.
                 Photodiodes that cannot deliver enough samples within 30 s are left out.</div>
               <button class="btn btn-primary" type="button" data-capture="empty" data-split="reference" ${disabled()}>Capture reference</button>`}
        </li>
        <li class="${trainedAll ? "done" : ""}">
          <div class="vlc-step-head"><strong>Marked positions</strong></div>
          <div class="muted">One person stands on the mark, facing north, arms relaxed. Take at least one
            training capture per mark; test captures (separate visits) measure accuracy.</div>
          <table class="vlc-marks">
            <thead><tr><th>Mark</th><th class="num">Train</th><th class="num">Test</th><th></th></tr></thead>
            <tbody>${p.marks.map((m) => `
              <tr>
                <td>${esc(m.label)}</td>
                <td class="num">${counts[m.id]?.train ?? 0}</td>
                <td class="num">${counts[m.id]?.test ?? 0}</td>
                <td class="vlc-mark-actions">
                  <button class="btn" type="button" data-capture="${m.id}" data-split="train" ${disabled(!session.reference)}>Train capture</button>
                  <button class="btn" type="button" data-capture="${m.id}" data-split="test" ${disabled(!session.reference)}>Test capture</button>
                </td>
              </tr>`).join("")}
            </tbody>
          </table>
          ${anyRows ? `<button class="link-btn" type="button" data-action="undo" ${busy ? "disabled" : ""}>Remove the last capture</button>` : ""}
        </li>
        <li class="${session.model ? "done" : ""}">
          <div class="vlc-step-head"><strong>Train</strong></div>
          ${session.model ? `<div class="muted">Training accuracy ${pct(session.model.training_accuracy)}
              (${session.model.train_count} captures) · test accuracy ${pct(session.model.test_accuracy)}
              (${session.model.test_count} captures)</div>` : ""}
          <button class="btn ${session.model ? "" : "btn-primary"}" type="button" data-action="train"
                  ${busy || !trainedAll ? "disabled" : ""}>${session.model ? "Retrain" : "Train model"}</button>
        </li>
        <li class="${p.live.running ? "done" : ""}">
          <div class="vlc-step-head"><strong>Live prediction</strong></div>
          ${predictionView(p)}
          ${p.live.running
            ? `<button class="btn" type="button" data-action="live-stop">Stop live prediction</button>`
            : `<button class="btn btn-primary" type="button" data-action="live-start" ${disabled(!session.model)}>Start live prediction</button>`}
        </li>
      </ol>
      <details class="vlc-new-session">
        <summary>New session</summary>
        <p class="vlc-text">Starts over with a new reference. This session stays saved on the Pi.</p>
        ${newSessionForm(busy)}
      </details>`);
  }
  parts.push(`<p class="vlc-scope">${esc(p.scope)}</p>`);
  box.innerHTML = parts.join("");
}

function markLabel(p: VlcPosition, id: string | null): string {
  return p.marks.find((m) => m.id === id)?.label ?? id ?? "";
}

function newSessionForm(busy: boolean): string {
  return `
    <form class="vlc-session-form">
      <button class="btn btn-primary" type="submit" ${busy ? "disabled" : ""}>Start session</button>
    </form>`;
}

function predictionView(p: VlcPosition): string {
  const pred = p.live.prediction;
  if (!pred || !p.live.running) return "";
  if (pred.status !== "live" || !pred.label) {
    return `<div class="vlc-pred muted">${esc(pred.reason ?? "Collecting a fingerprint")}</div>`;
  }
  return `
    <div class="vlc-pred">
      <div class="vlc-pred-label">${esc(markLabel(p, pred.label))}</div>
      ${p.marks.map((m) => {
        const v = pred.scores[m.id] ?? 0;
        return `<div class="vlc-score"><span>${esc(m.label)}</span>
          <span class="vlc-score-bar"><span style="width:${(v * 100).toFixed(0)}%"></span></span>
          <span class="num">${Math.round(v * 100)}%</span></div>`;
      }).join("")}
      <div class="muted">Updated ${ago(pred.updated_at)}</div>
    </div>`;
}

function installPositionControls(root: HTMLElement): void {
  const box = root.querySelector<HTMLElement>("#vlc-pos")!;
  const run = async (btn: HTMLButtonElement | null, action: () => Promise<unknown>) => {
    if (btn) btn.disabled = true;
    try {
      await action();
      actionError = null;
    } catch (err) {
      actionError = { message: (err as Error).message, until: Date.now() + 10_000 };
      const s = latestVlc();
      if (s) renderPosition(root, s);
    } finally {
      if (btn) btn.disabled = false;
    }
  };

  box.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button");
    if (!btn || btn.disabled) return;
    const p = latestVlc()?.position;
    if (btn.dataset.capture) {
      const label = btn.dataset.capture;
      const split = btn.dataset.split as "reference" | "train" | "test";
      const question = split === "reference"
        ? "Capture the empty-room reference?\n\nNobody may be inside the room for up to about thirty seconds, and the lighting should be as it will be during use."
        : `Capture ${markLabel(p!, label)} (${split === "test" ? "test" : "training"})?\n\nThe person should be standing on the ${markLabel(p!, label)} mark, facing north, and stay still for up to about thirty seconds.`;
      if (confirm(question)) void run(btn, () => vlcActions.capture(label, split));
    } else if (btn.dataset.action === "undo") {
      if (confirm("Remove the most recent labelled capture?")) void run(btn, () => vlcActions.undo());
    } else if (btn.dataset.action === "train") {
      void run(btn, () => vlcActions.train());
    } else if (btn.dataset.action === "live-start") {
      void run(btn, () => vlcActions.setLive(true));
    } else if (btn.dataset.action === "live-stop") {
      void run(btn, () => vlcActions.setLive(false));
    }
  });

  box.addEventListener("submit", (e) => {
    e.preventDefault();
    const form = e.target as HTMLFormElement;
    const btn = form.querySelector<HTMLButtonElement>("button");
    const existing = latestVlc()?.position.session;
    if (existing && !confirm("Start a new session? The current one stays saved but is no longer used.")) return;
    void run(btn, () => vlcActions.newSession());
  });
}
