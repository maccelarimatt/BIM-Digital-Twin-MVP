/**
 * The room's LED beacons (visible-light transmitters), run by the Internet
 * of Light service and reached through the Pi (pysim/lights.py, which
 * proxies its Lights API v1 and keeps any API token off the page).
 *
 * Each light can be off, on (steady) or a beacon flickering at its
 * frequency for indoor positioning. From here a light can be switched,
 * dimmed (beacon strength 5-100 %, which the service applies in beacon
 * mode), blinked to find it, or made to send a short burst of bits. The
 * beacon frequency is shown but cannot be changed: the API leaves it to the
 * system owner. Names, ids and errors come from the service, so they are
 * escaped before reaching innerHTML.
 *
 * The service stores what each light should do and the light applies it
 * when connected, then reports back. So a change is only "done" once an
 * online light reports it: for an offline light the card says plainly that
 * the change is saved but nothing in the room will change, and for an
 * online one it shows "switching" until the light confirms.
 */

import { api } from "./plugsClient";

export type LightMode = "off" | "on" | "beacon";

export interface Light {
  id: string;
  name: string;
  online: boolean;
  mode: LightMode | null;
  power: number | null;
  frequencyHz: number | null;
  onSite: boolean;
  anchor: string | null;
  placement: { x: number; y: number; height: number; orientation: string; beamAngle: number } | null;
  reported: {
    mode: LightMode | null;
    frequencyHz: number | null;
    power: number | null;
    transmitting: boolean | null;
    identifying: boolean | null;
    at: string | null;
  } | null;
  lastSeen: string | null;
  /** The light's own Wi-Fi as the Pi last saw it: proof it is powered.
   * Null if not seen (or not checked; see LightsStatus.radio_checked). */
  radio?: { ssid: string; signal: number | null } | null;
}

export interface LightsStatus {
  available: boolean;
  error: string | null;
  api: string;
  age_seconds: number | null;
  lights: Light[];
  /** Whether the Pi could read its Wi-Fi scan (older servers omit it). */
  radio_checked?: boolean;
  limits: { power: [number, number]; bits: number; baud: [number, number] };
}

const POLL_MS = 3000;
/** How long a light's last result stays under it. */
const MESSAGE_MS = 15000;
const MODES: { mode: LightMode; label: string; title: string }[] = [
  { mode: "off", label: "Off", title: "Dark" },
  { mode: "on", label: "On", title: "Steady light, like an ordinary lamp" },
  { mode: "beacon", label: "Beacon", title: "Flickers at its frequency, too fast to see; receivers use it to locate themselves" },
];

function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]!);
}

function when(iso: string | null): string {
  if (!iso) return "never";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "an unknown time";
  return d.toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function ago(iso: string | null): string {
  if (!iso) return "never";
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (!Number.isFinite(s)) return "unknown";
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

/** ASCII text as bits, 8 per character; anything already 0s and 1s is sent as is. */
function toBits(input: string): string {
  const raw = input.replace(/\s+/g, "");
  if (raw && /^[01]+$/.test(raw)) return raw;
  return Array.from(new TextEncoder().encode(input), (b) => b.toString(2).padStart(8, "0")).join("");
}

export function lightLabel(l: Light): string {
  return l.name || l.id;
}

/** Mount the Room lights card body into `host`, polling while it is visible. */
export function mountRoomLights(host: HTMLElement, pill: HTMLElement): void {
  let latest: LightsStatus | null = null;
  let failed = false;
  /** A light whose controls are mid-request, so a poll does not redraw them. */
  const busy = new Set<string>();
  const messages = new Map<string, { text: string; error: boolean; warn?: boolean; at: number }>();
  /** Lights whose "Send data" panel is open, kept open across redraws. */
  const sending = new Set<string>();

  async function poll(): Promise<void> {
    if (document.hidden || host.offsetParent === null) return;
    try {
      const s = await api<LightsStatus>("GET", "/api/lights");
      if (!Array.isArray(s?.lights)) {
        // A server started before the lights support answers with the page.
        latest = {
          available: false, api: "", age_seconds: null, lights: [],
          limits: { power: [0.05, 1], bits: 500, baud: [1, 1000] },
          error: "This server has no lights support yet: restart ./run.sh on the Pi.",
        };
      } else {
        latest = s;
      }
      failed = false;
    } catch {
      failed = true;
    }
    render();
  }

  function render(): void {
    const s = latest;
    const online = s?.lights.filter((l) => l.online).length ?? 0;
    const total = s?.lights.length ?? 0;
    pill.className = `pill ${failed || s?.error || online < total ? "pill-warn" : online ? "pill-ok" : "pill-neutral"}`;
    pill.textContent = failed ? "Pi unreachable"
      : !s ? "Connecting…"
      : s.error && !s.available ? (s.api ? "Service unreachable" : "Needs a restart")
      : `${online}/${s.lights.length} online`;

    // Leave the controls alone while one is being used.
    const active = document.activeElement;
    if (active && host.contains(active) && (active.tagName === "INPUT" || active.tagName === "SELECT")) return;

    if (!s || (!s.available && !s.error)) {
      host.innerHTML = `<div class="empty-state">Asking the lights service…</div>`;
      return;
    }
    const notice = s.error
      ? `<div class="notice lights-notice" role="status"><strong>${s.available ? "Showing the last answer." : s.api ? "The lights service is unreachable." : "Room lights are unavailable."}</strong> ${esc(s.error)}</div>`
      : "";
    if (!s.lights.length) {
      host.innerHTML = notice + (s.available ? `<div class="empty-state">The service lists no lights.</div>` : "");
      return;
    }
    host.innerHTML = notice + offlineNotice(s.lights, !!s.radio_checked) + s.lights.map((l) => lightRow(l, s)).join("");
  }

  /** Say plainly when lights are not connected: the service then accepts
   * changes and the buttons move, but nothing happens in the room. */
  function offlineNotice(lights: Light[], radioChecked: boolean): string {
    const offline = lights.filter((l) => !l.online);
    if (!offline.length) return "";
    const powered = offline.filter((l) => l.radio);
    if (radioChecked && powered.length === offline.length) {
      const ssids = [...new Set(powered.map((l) => l.radio!.ssid).filter(Boolean))];
      return `<div class="notice lights-notice" role="status"><strong>${offline.length === lights.length ? "The lights are powered but none is connected to the lights service." : `${offline.length} of ${lights.length} lights are powered but not connected to the lights service.`}</strong>
        The Pi can see each light's own Wi-Fi${ssids.length ? ` (<code>${ssids.map(esc).join("</code>, <code>")}</code>)` : ""},
        so they are on, but they are not getting through to the service on the internet: the Wi-Fi they
        connect through is missing, changed or has no internet. Until that is fixed the service only saves
        what you set here, and Identify and Send data are refused. The twin itself reaches the service fine.</div>`;
    }
    const latest = offline.map((l) => l.lastSeen).filter((t): t is string => !!t).sort().pop() ?? null;
    const head = offline.length === lights.length
      ? `None of the ${lights.length} room lights is connected to the lights service${latest ? ` (last heard ${when(latest)}, ${ago(latest)})` : ""}.`
      : `${offline.length} of ${lights.length} room lights ${offline.length === 1 ? "is" : "are"} not connected to the lights service: ${offline.map((l) => esc(lightLabel(l))).join(", ")}.`;
    return `<div class="notice lights-notice" role="status"><strong>${head}</strong>
      The service saves what you set here, but ${offline.length === lights.length ? "the lights" : "those lights"} will not
      respond until they reconnect, and Identify and Send data need them online. The twin reaches the service
      fine; check that the lights have power and their own network connection.</div>`;
  }

  function lightRow(l: Light, s: LightsStatus): string {
    const pct = Math.round((l.power ?? 1) * 100);
    const min = Math.round(s.limits.power[0] * 100);
    const r = l.reported;
    const freqNote = r?.frequencyHz != null && r.frequencyHz !== l.frequencyHz
      ? ` · reports ${esc(r.frequencyHz)} Hz` : "";
    let msg = messages.get(l.id);
    if (msg && Date.now() - msg.at > MESSAGE_MS) {
      messages.delete(l.id);
      msg = undefined;
    }
    const pending = l.online && r?.mode != null && l.mode != null && r.mode !== l.mode;
    const status = l.online
      ? r?.identifying ? "Identifying" : r?.transmitting ? "Sending data"
        : pending ? `Online · switching to ${esc(l.mode)} (still reports ${esc(r!.mode)})`
        : `Online · ${esc(r?.mode ?? "nothing reported yet")}`
      : `Offline since ${when(l.lastSeen)} (${ago(l.lastSeen)})${l.radio
          ? ` · powered (its Wi-Fi is in range, ${l.radio.signal ?? "?"}%)`
          : s.radio_checked ? " · its Wi-Fi is not in range" : ""} · last reported ${esc(r?.mode ?? "unknown")}`;
    const disabled = busy.has(l.id) ? "disabled" : "";
    return `
      <div class="light-row" data-light="${esc(l.id)}">
        <div class="light-meta">
          <span class="status-dot status-${l.online ? "normal" : "critical"}"></span>
          <div>
            <div class="light-name"><strong>${esc(lightLabel(l))}</strong>
              ${l.name ? `<code class="muted">${esc(l.id)}</code>` : ""}
              ${l.onSite ? `<span class="pill pill-info" title="Used for indoor positioning while it is a beacon">Positioning${l.anchor ? ` · ${esc(l.anchor)}` : ""}</span>` : ""}
            </div>
            <div class="muted light-status">${status}${l.online ? "" : ". Changes are saved and applied when it reconnects."}</div>
          </div>
        </div>
        <div class="segmented light-modes" role="group" aria-label="Mode of ${esc(lightLabel(l))}">
          ${MODES.map((m) => `<button class="segmented-btn${l.mode === m.mode ? " on" : ""}" type="button"
              data-action="mode" data-mode="${m.mode}" title="${m.title}" ${disabled}>${m.label}</button>`).join("")}
        </div>
        <label class="light-control" title="Beacon strength; the service applies it in beacon mode">
          <span class="control-label">Brightness</span>
          <input type="range" min="${min}" max="100" step="5" value="${pct}" data-action="power" ${disabled}
                 aria-label="Brightness of ${esc(lightLabel(l))}">
          <output>${pct}%</output>
          ${l.mode === "beacon" ? "" : `<span class="muted light-hint">applies in beacon mode</span>`}
        </label>
        <div class="light-control" title="Set by the system owner; the Lights API cannot change it">
          <span class="control-label">Frequency</span>
          <strong>${l.frequencyHz == null ? "—" : `${esc(l.frequencyHz)} Hz`}</strong>
          <span class="muted light-hint">set by the system owner${freqNote}</span>
        </div>
        <div class="light-actions">
          <button class="btn" type="button" data-action="identify" ${l.online && !busy.has(l.id) ? "" : "disabled"}
                  title="${l.online ? "Blink at 2 Hz for 8 s" : "The light must be online"}">Identify</button>
          <details class="light-send" ${sending.has(l.id) ? "open" : ""}>
            <summary>Send data</summary>
            <form data-action="transmit">
              <input class="search-input" name="data" maxlength="62" placeholder="Text, or bits like 01000001" required>
              <label class="control"><span class="control-label">ms/bit</span>
                <input class="search-input light-baud" name="baud" type="number" min="${s.limits.baud[0]}" max="${s.limits.baud[1]}" value="10" required></label>
              <button class="btn" type="submit" ${l.online && !busy.has(l.id) ? "" : "disabled"}>Send</button>
            </form>
          </details>
        </div>
        <p class="light-msg${msg?.error ? " error" : msg?.warn ? " warn" : ""}" role="status" ${msg ? "" : "hidden"}>${esc(msg?.text ?? "")}</p>
      </div>`;
  }

  /** The result of a change, said honestly: the service has it, but only an
   * online light acts on it. */
  function outcome(saved: Light | null, done: string, later: string): { text: string; warn: boolean } {
    const light = saved && typeof saved.online === "boolean" ? saved : latest?.lights.find((l) => l.id === saved?.id);
    if (light && !light.online) {
      return {
        text: `Saved on the lights service, but this light is offline (last seen ${ago(light.lastSeen)}), so nothing changes in the room until it reconnects; then it ${later}.`,
        warn: true,
      };
    }
    return { text: `${done} Sent to the light; it confirms within a few seconds.`, warn: false };
  }

  async function act(id: string, run: () => Promise<string | { text: string; warn: boolean }>): Promise<void> {
    busy.add(id);
    messages.delete(id);
    render();
    try {
      const result = await run();
      const { text, warn } = typeof result === "string" ? { text: result, warn: false } : result;
      messages.set(id, { text, error: false, warn, at: Date.now() });
    } catch (err) {
      messages.set(id, { text: (err as Error).message, error: true, at: Date.now() });
    } finally {
      busy.delete(id);
      (document.activeElement as HTMLElement | null)?.blur?.();
      await poll();
    }
  }

  host.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-action]");
    const row = btn?.closest<HTMLElement>("[data-light]");
    if (!btn || !row) return;
    const id = row.dataset.light!;
    const light = latest?.lights.find((l) => l.id === id);
    if (btn.dataset.action === "mode") {
      const mode = btn.dataset.mode as LightMode;
      if (light?.mode === mode) return;
      if (light?.onSite && light.mode === "beacon" && mode !== "beacon" && !confirm(
        `${lightLabel(light)} helps locate people only while it is a beacon. Switch it ${mode} anyway?`)) return;
      void act(id, async () => {
        const saved = await api<Light>("POST", `/api/lights/${encodeURIComponent(id)}`, { mode });
        return outcome(saved, `Set to ${mode}.`, `switches ${mode}`);
      });
    } else if (btn.dataset.action === "identify") {
      void act(id, async () => {
        await api("POST", `/api/lights/${encodeURIComponent(id)}/identify`, {});
        return "Blinking for 8 seconds.";
      });
    }
  });

  host.addEventListener("input", (e) => {
    const input = e.target as HTMLInputElement;
    if (input.dataset.action === "power") input.nextElementSibling!.textContent = `${input.value}%`;
  });

  // Sent on release, not while dragging: the service allows 30 changes a minute per light.
  host.addEventListener("change", (e) => {
    const input = e.target as HTMLInputElement;
    if (input.dataset.action !== "power") return;
    const id = input.closest<HTMLElement>("[data-light]")!.dataset.light!;
    const power = Number(input.value) / 100;
    void act(id, async () => {
      const saved = await api<Light>("POST", `/api/lights/${encodeURIComponent(id)}`, { power });
      const beacon = (saved?.mode ?? latest?.lights.find((l) => l.id === id)?.mode) === "beacon";
      return outcome(saved, `Brightness ${input.value}%${beacon ? "." : " (takes effect in beacon mode)."}`,
        `takes brightness ${input.value}%${beacon ? "" : " in beacon mode"}`);
    });
  });

  host.addEventListener("submit", (e) => {
    e.preventDefault();
    const form = e.target as HTMLFormElement;
    const id = form.closest<HTMLElement>("[data-light]")!.dataset.light!;
    const data = new FormData(form);
    const bits = toBits(String(data.get("data") ?? ""));
    const baud = Number(data.get("baud"));
    const max = latest?.limits.bits ?? 500;
    if (!bits || bits.length > max) {
      messages.set(id, { text: `That is ${bits.length} bits; the service takes 1 to ${max}.`, error: true, at: Date.now() });
      render();
      return;
    }
    void act(id, async () => {
      await api("POST", `/api/lights/${encodeURIComponent(id)}/transmit`, { bits, baud });
      return `Sending ${bits.length} bits, ${(bits.length * baud / 1000).toFixed(1)} s.`;
    });
  });

  // toggle does not bubble, so listen in the capture phase.
  host.addEventListener("toggle", (e) => {
    const details = e.target as HTMLDetailsElement;
    const id = details.closest<HTMLElement>("[data-light]")?.dataset.light;
    if (!id || !details.classList.contains("light-send")) return;
    if (details.open) sending.add(id);
    else sending.delete(id);
  }, true);

  window.addEventListener("twin:route", () => void poll());
  document.addEventListener("visibilitychange", () => void poll());
  render();
  void poll();
  window.setInterval(() => void poll(), POLL_MS);
}
