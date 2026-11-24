/**
 * "Camera check" card on the VLC Room page (pysim/vlc_camera_check.py).
 *
 * The ceiling camera's people tracking labels the photodiode readings while
 * someone simply uses the room, instead of hand-made captures on three taped
 * marks. Evaluate then tests light-sensing position against the camera on
 * spells of time it has not learnt from, and says plainly whether it beats
 * guessing the average position. With a model, a live estimate is shown
 * beside the camera's position on a floor map of the room.
 *
 * Reasons and labels come from the server; they are escaped before reaching
 * innerHTML.
 */

import { escapeHtml as esc, onVlc, vlcActions, type VlcCameraCheck, type VlcCheckEvaluation } from "./vlcClient";

const SCALE = 100; // SVG units per metre

export function cameraCheckHtml(): string {
  return `
    <section class="card vlc-card" id="vlc-check">
      <header class="card-header">
        <div>
          <h3>Camera check of light sensing</h3>
          <div class="card-sub">The camera labels the photodiode readings while someone uses the room;
            light-sensing position is then tested against the camera</div>
        </div>
        <span class="pill pill-neutral" id="check-pill">—</span>
      </header>
      <div class="check-body">
        <figure class="check-map" id="check-map" aria-label="Floor of the VLC room"></figure>
        <div class="check-side">
          <div id="check-status"></div>
          <div class="check-actions">
            <button class="btn btn-primary" type="button" data-check="record">Start recording</button>
            <button class="btn" type="button" data-check="evaluate">Evaluate</button>
            <button class="btn" type="button" data-check="live">Live estimate</button>
            <button class="link-btn" type="button" data-check="clear">Clear recording</button>
          </div>
          <p class="vlc-action-error" id="check-error" role="alert" hidden></p>
          <div id="check-result"></div>
          <div id="check-live"></div>
        </div>
      </div>
    </section>`;
}

export function installCameraCheck(root: HTMLElement): void {
  const card = root.querySelector<HTMLElement>("#vlc-check")!;
  const error = card.querySelector<HTMLElement>("#check-error")!;
  let latest: VlcCameraCheck | null = null;
  let busy = false;

  card.addEventListener("click", async (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-check]");
    if (!btn || busy) return;
    const action = btn.dataset.check;
    if (action === "clear" && !confirm("Delete every recorded reading and the last evaluation?")) return;
    busy = true;
    error.hidden = true;
    const label = btn.textContent;
    if (action === "evaluate") btn.textContent = "Evaluating…";
    card.querySelectorAll<HTMLButtonElement>("button[data-check]").forEach((b) => { b.disabled = true; });
    try {
      if (action === "record") latest = await vlcActions.checkRecord(!latest?.recording);
      else if (action === "live") latest = await vlcActions.checkLive(!latest?.live);
      else if (action === "evaluate") latest = await vlcActions.checkEvaluate();
      else if (action === "clear") latest = await vlcActions.checkClear();
    } catch (err) {
      error.textContent = (err as Error).message;
      error.hidden = false;
    } finally {
      busy = false;
      btn.textContent = label;
      if (latest) render(card, latest);
    }
  });

  onVlc((s) => {
    const c = s?.camera_check;
    card.hidden = !c;
    if (!c || busy) return;
    latest = c;
    render(card, c);
  });
}

// ---------------------------------------------------------------------

/** "0.40 m west, 1.20 m north" of the room centre (west is +x, north +z). */
function where(p: { x: number; z: number }): string {
  const part = (v: number, plus: string, minus: string) =>
    Math.abs(v) < 0.05 ? "" : `${Math.abs(v).toFixed(1)} m ${v > 0 ? plus : minus}`;
  return [part(p.x, "west", "east"), part(p.z, "north", "south")].filter(Boolean).join(", ") || "the centre";
}

function render(card: HTMLElement, c: VlcCameraCheck): void {
  const pill = card.querySelector<HTMLElement>("#check-pill")!;
  pill.className = `pill ${c.recording || c.live ? "pill-ok" : "pill-neutral"}`;
  pill.textContent = c.recording && c.live ? "Recording · live" : c.recording ? "Recording" : c.live ? "Live estimate" : "Paused";

  const button = (name: string) => card.querySelector<HTMLButtonElement>(`button[data-check="${name}"]`)!;
  button("record").textContent = c.recording ? "Stop recording" : "Start recording";
  button("record").className = `btn ${c.recording ? "" : "btn-primary"}`;
  button("record").disabled = !c.available;
  button("evaluate").disabled = !!c.job || c.counts.person === 0;
  button("live").textContent = c.live ? "Stop live estimate" : "Live estimate";
  button("live").disabled = !c.has_model && !c.live;
  button("live").title = c.has_model ? "Estimate position from the photodiodes every second" : "Evaluate first";
  button("clear").disabled = !!c.job || (c.counts.person + c.counts.empty === 0);

  card.querySelector<HTMLElement>("#check-status")!.innerHTML = statusHtml(c);
  card.querySelector<HTMLElement>("#check-result")!.innerHTML = c.evaluation ? resultHtml(c.evaluation) : "";
  card.querySelector<HTMLElement>("#check-live")!.innerHTML = c.live ? liveHtml(c) : "";
  card.querySelector<HTMLElement>("#check-map")!.innerHTML = mapSvg(c);
}

function statusHtml(c: VlcCameraCheck): string {
  if (!c.available) return `<p class="muted">Camera people tracking is not available on this host, so nothing can be labelled.</p>`;
  const n = c.needs;
  const progress = (have: number, need: number, what: string) =>
    `<li class="${have >= need ? "done" : ""}"><strong>${have.toLocaleString()}</strong> ${what}<span class="muted"> · ${need.toLocaleString()} needed</span></li>`;
  const last = c.last;
  const now = !c.recording && !c.live ? ""
    : !last ? `<p class="muted">Waiting for the first second…</p>`
    : last.kind === "skipped" ? `<p class="check-now warn">Not recording this second: ${esc(last.reason ?? "")}</p>`
    : `<p class="check-now">This second: ${last.kind === "person" ? "one person in view" : "the room is empty"}${last.note ? ` <span class="muted">(${esc(last.note)})</span>` : ""}</p>`;
  const skipped = c.skipped.length && (c.recording || c.live)
    ? `<details class="check-skipped"><summary>Seconds skipped</summary><ul>${c.skipped.map((s) =>
        `<li>${s.count.toLocaleString()} × ${esc(s.reason)}</li>`).join("")}</ul></details>` : "";
  return `
    <ul class="check-progress">
      ${progress(c.counts.person, n.person, "seconds of one person")}
      ${progress(c.counts.empty, n.empty, "empty-room readings")}
      ${progress(c.cells.length, n.cells, "half-metre squares of floor covered")}
    </ul>
    <p class="muted check-hint">Record while one person moves around the whole room normally, in several spells,
      and leave the room empty for a minute now and then. ${c.minutes ? `Recorded over ${c.minutes} min.` : ""}</p>
    ${now}${skipped}`;
}

const VERDICT_PILL: Record<VlcCheckEvaluation["verdict"], [string, string]> = {
  useful: ["pill-ok", "Light sensing works"],
  weak: ["pill-warn", "Coarse"],
  none: ["pill-crit", "No position information"],
  insufficient: ["pill-neutral", "Not enough data"],
};

function resultHtml(e: VlcCheckEvaluation): string {
  const [cls, label] = VERDICT_PILL[e.verdict];
  const when = new Date(e.evaluated).toLocaleString();
  const numbers = e.median_error_m === undefined ? "" : `
    <dl class="check-numbers">
      <dt>Light sensing</dt><dd>${e.median_error_m.toFixed(2)} m median error, ${e.p80_error_m!.toFixed(2)} m for 80%</dd>
      <dt>Guessing the average</dt><dd>${e.guess_median_error_m!.toFixed(2)} m median error</dd>
      ${e.presence_accuracy != null ? `<dt>Anybody there?</dt><dd>${Math.round(e.presence_accuracy * 100)}% right
        <span class="muted">(always giving the commoner answer: ${Math.round((e.presence_baseline ?? 0) * 100)}%)</span></dd>` : ""}
      <dt>Tested on</dt><dd>${(e.tested ?? 0).toLocaleString()} seconds held out, in ${e.blocks} spells</dd>
    </dl>`;
  const response = e.response?.length ? `
    <div class="check-response">
      <div class="control-label">How much each photodiode reacts to the person</div>
      ${e.response.map((r) => {
        const ratio = r.ratio ?? 0;
        const width = Math.min(100, (ratio / 4) * 100);
        const tone = ratio >= 2 ? "ok" : ratio >= 1.3 ? "warn" : "none";
        return `<div class="check-bar" title="Change with the person ${r.person_spread_mv.toFixed(2)} mV against ${r.empty_noise_mv?.toFixed(2) ?? "—"} mV of empty-room noise">
          <span>${esc(r.label)}</span><span class="check-track"><span class="check-fill ${tone}" style="width:${width}%"></span></span>
          <span class="muted">${r.ratio == null ? "—" : `${r.ratio.toFixed(1)}×`}</span></div>`;
      }).join("")}
      <div class="muted check-hint">Person-to-noise ratio: about 1× means the photodiode does not notice the person.</div>
    </div>` : "";
  const excluded = e.excluded.length
    ? `<p class="muted check-hint">Left out: ${e.excluded.map((x) => `${esc(x.label)} (${esc(x.reason)})`).join(", ")}.</p>` : "";
  return `
    <div class="check-result">
      <div class="vlc-step-head"><strong>Last evaluation</strong> <span class="pill ${cls}">${label}</span>
        <span class="muted">${esc(when)}</span></div>
      <p>${esc(e.summary)}</p>
      ${numbers}${response}${excluded}
    </div>`;
}

function liveHtml(c: VlcCameraCheck): string {
  const e = c.estimate;
  if (!e) return `<p class="muted">Live estimate: waiting for a reading…</p>`;
  const head = `<div class="vlc-step-head"><strong>Live estimate</strong>${c.live_median_error_m != null
    ? ` <span class="muted">median ${c.live_median_error_m.toFixed(2)} m from the camera over the last ${c.live_count} s with somebody in view</span>` : ""}</div>`;
  if (!e.position) return `<div class="check-live">${head}<p class="muted">${esc(e.reason ?? "No estimate")}</p></div>`;
  const occupied = e.occupied == null ? "" : e.occupied >= 0.5
    ? `Light sensing thinks somebody is in the room (${Math.round(e.occupied * 100)}% of its nearest readings).`
    : `Light sensing thinks the room is empty (${Math.round((1 - e.occupied) * 100)}% of its nearest readings).`;
  return `<div class="check-live">${head}
    <dl class="check-numbers">
      <dt><span class="check-dot vlc"></span>Light sensing</dt><dd>${where(e.position)}</dd>
      <dt><span class="check-dot cam"></span>Camera</dt><dd>${e.camera ? where(e.camera) : e.camera_view === "empty" ? "nobody in the room" : "not sure"}</dd>
      ${e.error_m != null ? `<dt>Apart</dt><dd><strong>${e.error_m.toFixed(2)} m</strong></dd>` : ""}
    </dl>
    <p class="muted check-hint">${occupied}</p></div>`;
}

/** Plan of the room, north up (west on the left): covered floor squares,
 * and the live camera and light-sensing positions. */
function mapSvg(c: VlcCameraCheck): string {
  const w = c.room.width * SCALE, d = c.room.depth * SCALE, cell = c.cell_m * SCALE;
  // Room frame: west +x, north +z, origin at the centre.
  const sx = (x: number) => w / 2 - x * SCALE;
  const sy = (z: number) => d / 2 - z * SCALE;
  const most = Math.max(1, ...c.cells.map((k) => k.n));
  const cells = c.cells.map((k) => {
    // Cell i spans x from i*cell - width/2 (east edge, larger screen x) upwards.
    const x0 = sx(k.i * c.cell_m - c.room.width / 2) - cell;
    const y0 = sy(k.j * c.cell_m - c.room.depth / 2) - cell;
    const opacity = 0.15 + 0.6 * Math.min(1, Math.log1p(k.n) / Math.log1p(most));
    return `<rect class="check-cell" x="${x0.toFixed(1)}" y="${y0.toFixed(1)}" width="${cell}" height="${cell}" style="opacity:${opacity.toFixed(2)}"><title>${k.n} s</title></rect>`;
  }).join("");
  const e = c.live ? c.estimate : null;
  const dot = (p: { x: number; z: number } | null | undefined, cls: string) =>
    p ? `<circle class="check-dot-svg ${cls}" cx="${sx(p.x).toFixed(1)}" cy="${sy(p.z).toFixed(1)}" r="13"/>` : "";
  const link = e?.position && e.camera
    ? `<line class="check-link" x1="${sx(e.camera.x)}" y1="${sy(e.camera.z)}" x2="${sx(e.position.x)}" y2="${sy(e.position.z)}"/>` : "";
  const pad = 26;
  return `
    <svg viewBox="${-pad} ${-pad} ${w + 2 * pad} ${d + 2 * pad}" role="img">
      <rect class="check-room" x="0" y="0" width="${w}" height="${d}"/>
      ${cells}${link}${dot(e?.camera, "cam")}${dot(e?.position, "vlc")}
      <text class="check-wall" x="${w / 2}" y="${-8}">N</text>
      <text class="check-wall" x="${w / 2}" y="${d + 20}">S</text>
      <text class="check-wall" x="${-14}" y="${d / 2 + 5}">W</text>
      <text class="check-wall" x="${w + 14}" y="${d / 2 + 5}">E</text>
    </svg>
    <figcaption class="muted">Shaded: floor covered by the recording.${c.live ? ` <span class="check-dot cam"></span> camera <span class="check-dot vlc"></span> light sensing` : ""}</figcaption>`;
}
