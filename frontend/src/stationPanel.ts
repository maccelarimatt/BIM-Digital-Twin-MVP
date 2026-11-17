/**
 * Station panel for the Digital Twin sidebar.
 *
 * Shows everything known about one workstation and lets the user act on
 * it without leaving the model: switch its plug(s) on and off, change
 * which plug feeds it, and toggle it between one whole-station plug (the
 * default) and four instrument plugs (multimeter, oscilloscope, DC power
 * supply, function generator). It shows the devices of the DSL Lab (two
 * monitors and an oscilloscope) and the VLC Room (mains supply, UPS, PC,
 * monitor and lights) the same way, each on a single plug; the room's
 * power-chain links also show what feeds them.
 *
 * A station or device is picked by clicking its label in the 3D view or
 * from the dropdown here; the two stay in sync through the callbacks in
 * twin.ts. Plug names come from devices, so they are always escaped.
 */

import {
  AREAS,
  WORKSTATIONS,
  allAreaStates,
  areaOf,
  formatWatts,
  stationStates,
  targetLabel,
  type AreaDeviceState,
  type PlugState,
} from "./data/workstations";
import {
  allocatePlug,
  latestPlugs,
  onPlugs,
  plugsStale,
  setPlugPower,
  setStationSplit,
  type PlugStatus,
} from "./plugsClient";

export interface StationPanel {
  /** Show a station or area device (or nothing, for null). Does not
   * call onPick. */
  show(id: string | null): void;
}

/** Mounts into `host` and calls `onPick` when the user picks a station or
 * device from the panel's own dropdown or closes it (null). */
export function mountStationPanel(
  host: HTMLElement,
  onPick: (stationId: string | null) => void,
): StationPanel {
  let selected: string | null = null;

  host.classList.add("station-panel");
  host.innerHTML = `
    <label class="station-panel-pick">
      <span class="station-legend-title">Station</span>
      <select class="search-input" data-role="pick" aria-label="Choose a workstation or area device">
        <option value="">Choose a station…</option>
        ${WORKSTATIONS.map((ws) => `<option value="${ws.id}">${ws.label} · position ${ws.row}</option>`).join("")}
        ${AREAS.map((area) => `<optgroup label="${area.label}">
          ${area.devices.map((d) => `<option value="${d.id}">${d.label}</option>`).join("")}
        </optgroup>`).join("")}
      </select>
    </label>
    <div class="station-panel-body" aria-live="polite"></div>
  `;
  const pick = host.querySelector<HTMLSelectElement>('[data-role="pick"]')!;
  const body = host.querySelector<HTMLElement>(".station-panel-body")!;

  const render = (force = false) => {
    // Leave the panel alone while one of its pickers is open.
    const active = document.activeElement;
    if (!force && active instanceof HTMLSelectElement && body.contains(active)) return;
    pick.value = selected ?? "";
    body.innerHTML = !selected ? emptyHtml()
      : areaOf(selected) ? deviceHtml(latestPlugs(), selected)
        : stationHtml(latestPlugs(), selected);
  };

  pick.addEventListener("change", () => {
    selected = pick.value || null;
    render(true);
    pick.blur();
    onPick(selected);
  });
  body.addEventListener("click", (e) => void onClick(e));
  body.addEventListener("change", (e) => void onChange(e));

  async function onClick(e: Event): Promise<void> {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-action]");
    if (!btn || !selected) return;
    if (btn.dataset.action === "close") {
      selected = null;
      render(true);
      onPick(null);
      return;
    }
    if (btn.dataset.action !== "all") return;
    const on = btn.dataset.state === "ON";
    const state = stationStates(latestPlugs()).find((s) => s.station.id === selected);
    const topics = (state?.split ? state.components : state ? [state] : [])
      .filter((p) => p.plug?.online)
      .map((p) => p.topic!);
    await act(btn, () => Promise.all(topics.map((t) => setPlugPower(t, on))), "switch the plugs");
  }

  async function onChange(e: Event): Promise<void> {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    if (!selected) return;
    const action = el.dataset.action;
    if (action === "split" && el instanceof HTMLInputElement) {
      await act(el, () => setStationSplit(selected!, el.checked), "change the station mode",
                () => { el.checked = !el.checked; });
    } else if (action === "power" && el instanceof HTMLInputElement) {
      await act(el, () => setPlugPower(el.dataset.topic!, el.checked), "switch the plug",
                () => { el.checked = !el.checked; });
    } else if (action === "plug" && el instanceof HTMLSelectElement) {
      const previous = el.dataset.current ?? "";
      const target = el.dataset.target!;
      // Picking a plug displaces the target's old one on the server;
      // "No plug" has to unallocate the old one explicitly.
      await act(el, () => el.value ? allocatePlug(el.value, target)
                                   : previous ? allocatePlug(previous, "") : Promise.resolve(),
                "allocate the plug");
    }
  }

  async function act(
    el: HTMLElement & { disabled: boolean },
    run: () => Promise<unknown>,
    what: string,
    undo?: () => void,
  ): Promise<void> {
    el.disabled = true;
    try {
      await run();
    } catch (err) {
      undo?.();
      alert(`Could not ${what}: ${(err as Error).message}`);
    }
    el.disabled = false;
    el.blur();
    render(true);
  }

  onPlugs(() => render());

  return {
    show(stationId) {
      selected = stationId;
      render(true);
    },
  };
}

// ---------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------

function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]!);
}

function emptyHtml(): string {
  return `
    <p class="info-note">
      Open a table (or the DSL Lab or VLC Room) in the model and click one of its
      stations or devices, or choose one above, to see its live plug
      readings, switch it on or off, or pick its plug.
    </p>`;
}

function unreachableHtml(s: PlugStatus | null): string {
  return s?.available && !plugsStale() ? ""
    : `<div class="notice notice-info">Smart plugs are not reachable, so readings and switches are unavailable. Start the site with <code>./run.sh</code>.</div>`;
}

/** An area device: always one plug, so no split toggle. A power-chain link
 * also shows what feeds it. */
function deviceHtml(s: PlugStatus | null, deviceId: string): string {
  const d = allAreaStates(s).find((x) => x.device.id === deviceId);
  if (!d) return emptyHtml();
  return `
    <div class="station-panel-head status-${d.status}">
      <span class="station-legend-swatch status-${d.status}" aria-hidden="true"></span>
      <div class="station-panel-title">
        <strong>${esc(d.device.label)}</strong>
        <span>${esc(d.area.label)} · ${esc(d.detail)}</span>
      </div>
      <span class="station-panel-power">${formatWatts(d.powerW)}</span>
      <button class="link-btn" data-action="close" title="Close this device">Close</button>
    </div>
    ${unreachableHtml(s)}
    ${d.chain ? chainHtml(s, deviceId) : ""}
    <div class="plug-cards">${plugCard(s, d, d.device.label, null)}</div>`;
}

const CHAIN_PATH: Record<string, string[]> = {
  vlc_mains: ["vlc_mains"],
  vlc_ups: ["vlc_mains", "vlc_ups"],
  vlc_pc: ["vlc_mains", "vlc_ups", "vlc_pc"],
  vlc_monitor: ["vlc_mains", "vlc_ups", "vlc_monitor"],
};
const SUPPLY_WORDS = { mains: "Mains", battery: "UPS battery", none: "No power", unknown: "Unknown" };

/** The links from the mains socket to this device, each with its state. */
function chainHtml(s: PlugStatus | null, deviceId: string): string {
  const chain = s?.power_chain;
  const path = CHAIN_PATH[deviceId];
  if (!chain || !path) return "";
  const states = new Map<string, AreaDeviceState>(allAreaStates(s).map((x) => [x.device.id, x]));
  const node = chain.nodes[deviceId];
  return `
    <div class="power-path" aria-label="Power chain">
      <div class="station-legend-title">Power chain · ${esc(SUPPLY_WORDS[node.supply])}</div>
      <ol>
        ${path.map((id) => {
          const n = chain.nodes[id];
          return `<li class="power-path-step supply-${n.supply}${id === deviceId ? " current" : ""}">
            <span class="power-path-dot" aria-hidden="true"></span>
            <strong>${esc(states.get(id)?.device.label ?? id)}</strong>
            <span class="muted">${esc(n.summary)}</span>
          </li>`;
        }).join("")}
      </ol>
    </div>`;
}

function stationHtml(s: PlugStatus | null, stationId: string): string {
  const st = stationStates(s).find((x) => x.station.id === stationId);
  if (!st) return emptyHtml();
  const fed = st.split ? st.components.filter((c) => c.plug?.online) : st.plug?.online ? [st] : [];

  const header = `
    <div class="station-panel-head status-${st.status}">
      <span class="station-legend-swatch status-${st.status}" aria-hidden="true"></span>
      <div class="station-panel-title">
        <strong>${esc(st.station.label)}</strong>
        <span>${esc(st.detail)}</span>
      </div>
      <span class="station-panel-power">${formatWatts(st.powerW)}</span>
      <button class="link-btn" data-action="close" title="Close this station">Close</button>
    </div>
    ${unreachableHtml(s)}
    <label class="station-panel-toggle">
      <span>
        <strong>Split into components</strong>
        <span class="muted">${st.split
          ? "Each instrument has its own plug"
          : "Off: the whole station is on one plug"}</span>
      </span>
      <span class="switch">
        <input type="checkbox" data-action="split" ${st.split ? "checked" : ""}
               aria-label="Split ${esc(st.station.label)} into its four instruments">
        <span class="switch-slider"></span>
      </span>
    </label>`;

  const cards = st.split
    ? st.components.map((c) => plugCard(s, c, c.component.label, c.component.short)).join("")
    : plugCard(s, st, "Whole station", null);

  const bulk = st.split && fed.length > 1 ? `
    <div class="station-panel-bulk">
      <button class="btn" data-action="all" data-state="ON">All on</button>
      <button class="btn" data-action="all" data-state="OFF">All off</button>
    </div>` : "";

  const otherMode = st.split
    ? (s?.stations?.[st.station.id] ? `The whole-station plug stays allocated and returns when you switch splitting off.` : "")
    : (st.components.some((c) => c.topic) ? `Its instrument plugs stay allocated and return when you split it again.` : "");

  return `${header}<div class="plug-cards">${cards}</div>${bulk}${
    otherMode ? `<p class="info-note">${otherMode}</p>` : ""}`;
}

function plugCard(s: PlugStatus | null, p: PlugState, title: string, tag: string | null): string {
  const plug = p.plug;
  const e = plug?.energy ?? {};
  const on = plug?.power === "ON";
  const reading = (label: string, value: number | undefined | null, dp: number, unit: string) =>
    `<div><dt>${label}</dt><dd>${typeof value === "number" ? `${value.toFixed(dp)}<span class="unit">${unit}</span>` : "—"}</dd></div>`;

  const controls = p.topic ? `
      <label class="switch" title="${plug?.online ? (on ? "Switch off" : "Switch on") : "Plug offline"}">
        <input type="checkbox" data-action="power" data-topic="${esc(p.topic)}"
               ${on ? "checked" : ""} ${plug?.online ? "" : "disabled"}
               aria-label="Power for ${esc(title)}">
        <span class="switch-slider"></span>
      </label>` : "";

  const details = p.topic ? `
      <dl class="plug-readings">
        ${reading("Load", e.Power, 0, "W")}
        ${reading("Voltage", e.Voltage, 0, "V")}
        ${reading("Current", e.Current, 3, "A")}
        ${reading("Today", e.Today, 3, "kWh")}
        ${reading("Total", e.Total, 2, "kWh")}
        <div><dt>Signal</dt><dd>${plug?.signal == null ? "—" : `${plug.signal}<span class="unit">%</span>`}</dd></div>
      </dl>
      <div class="plug-card-meta muted">
        <code>${esc(p.topic)}</code>${plug?.ip ? ` · ${esc(plug.ip)}` : ""}${plug?.last_seen ? ` · seen ${esc(timeAgo(plug.last_seen))}` : ""}
      </div>` : "";

  return `
    <div class="plug-card status-${p.status}">
      <div class="plug-card-head">
        <span class="station-legend-swatch status-${p.status}" aria-hidden="true"></span>
        <div class="plug-card-title">
          <span><strong>${esc(title)}</strong>${tag ? ` <span class="plug-card-tag">${tag}</span>` : ""}</span>
          <span class="muted">${esc(p.topic ? `${p.detail}` : "No plug allocated")}</span>
        </div>
        ${controls}
      </div>
      ${plugSelect(s, p)}
      ${details}
    </div>`;
}

function plugSelect(s: PlugStatus | null, p: PlugState): string {
  const plugs = s?.plugs ?? [];
  if (!s?.available && !p.topic) return "";
  const targetOf = new Map(Object.entries(s?.stations ?? {}).map(([target, topic]) => [topic, target]));
  const options = plugs.map((plug) => {
    const elsewhere = targetOf.get(plug.topic);
    const note = elsewhere && elsewhere !== p.target
      ? ` (moves from ${targetLabel(elsewhere)})`
      : plug.online ? "" : " (offline)";
    return `<option value="${esc(plug.topic)}" ${plug.topic === p.topic ? "selected" : ""}>${esc(plug.name + note)}</option>`;
  });
  if (p.topic && !plugs.some((plug) => plug.topic === p.topic)) {
    options.unshift(`<option value="${esc(p.topic)}" selected>${esc(p.topic)} (not seen)</option>`);
  }
  return `
    <label class="plug-card-select">
      <span class="muted">Plug</span>
      <select class="search-input" data-action="plug" data-target="${esc(p.target)}"
              data-current="${esc(p.topic ?? "")}" aria-label="Plug for ${esc(targetLabel(p.target))}">
        <option value="" ${p.topic ? "" : "selected"}>No plug</option>${options.join("")}
      </select>
    </label>`;
}

function timeAgo(iso: string): string {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (Number.isNaN(seconds)) return iso;
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  return `${Math.round(seconds / 3600)} h ago`;
}
