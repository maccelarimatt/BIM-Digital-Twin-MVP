/**
 * Assets & Plugs page -- every powered asset in the lab and the Tasmota
 * smart plug that feeds it, in one table.
 *
 * One row per asset: the 90 workstations (a split station lists one row
 * per instrument), then the DSL Lab and VLC Room devices. Each row shows
 * the allocated plug with its switch and live readings, and the plug can
 * be changed, renamed or (when offline) removed from the row. Plugs that
 * feed nothing yet are listed first as spare plugs, each with a picker for
 * what it powers. Adding a new plug is below the table (plugSetup.ts).
 *
 * Everything is LIVE: the server (pysim/plugs.py) mirrors each plug's MQTT
 * state and plugsClient.ts polls it. An asset without a plug says so rather
 * than showing a value. Plug names, topics and errors come from devices or
 * the server, so they are always escaped before reaching innerHTML.
 */

import {
  AREAS,
  COMPONENTS,
  ROWS,
  STATION_COUNT,
  WORKSTATIONS,
  allAreaStates,
  formatWatts,
  stationStates,
  targetId,
  targetLabel,
  type AreaDeviceState,
  type PlugState,
  type StationState,
} from "../data/workstations";
import { installPlugSetup, plugSetupHtml } from "../plugSetup";
import {
  allocatePlug,
  api,
  latestPlugs,
  onPlugs,
  plugsStale,
  setPlugPower,
  setStationSplit,
  type Plug,
  type PlugStatus,
} from "../plugsClient";

type FilterKey = "all" | "allocated" | "unallocated" | "spare";

const FILTER_LABELS: Record<FilterKey, string> = {
  all: "All",
  allocated: "With plug",
  unallocated: "No plug",
  spare: "Spare plugs",
};

const COLUMNS = 11;

interface AssetsState {
  filter: FilterKey;
  /** "all", "pos:<A-F>" or "area:<id>". */
  location: string;
  query: string;
}

const STATE: AssetsState = { filter: "all", location: "all", query: "" };

let mounted = false;

export function mountAssetsPage(root: HTMLElement): void {
  root.classList.add("page-assets");
  if (mounted) return;
  mounted = true;

  root.innerHTML = `
    <div class="page-inner">
      <div class="page-header">
        <div>
          <h2 class="page-title">
            <span class="page-title-light">Asset catalogue</span>
            <span class="page-title-bold">Assets &amp; plugs</span>
          </h2>
        </div>
        <div class="page-controls">
          <span class="pill pill-neutral" id="assets-allocated">—</span>
          <span class="pill pill-neutral" id="plugs-count">—</span>
          <span class="pill pill-neutral" id="assets-power">—</span>
          <span class="pill pill-neutral" id="plugs-broker">Connecting…</span>
        </div>
      </div>

      <div class="notice notice-info" id="plugs-notice" role="note" hidden></div>

      <section class="card">
        <header class="card-header assets-toolbar">
          <div>
            <h3>Assets and their plugs</h3>
            <div class="card-sub" id="assets-count">Tasmota plugs on the lab MQTT broker · live</div>
          </div>
          <div class="toolbar-controls">
            <div class="segmented" role="tablist" aria-label="Filter by plug">
              ${(Object.keys(FILTER_LABELS) as FilterKey[]).map((k) => `
                <button class="segmented-btn ${STATE.filter === k ? "on" : ""}" data-filter="${k}">
                  ${FILTER_LABELS[k]}
                </button>
              `).join("")}
            </div>
            <label class="control">
              <span class="control-label">Location</span>
              <select id="location-filter">
                <option value="all">Everywhere</option>
                ${ROWS.map((r) => `<option value="pos:${r}">Position ${r}</option>`).join("")}
                ${AREAS.map((a) => `<option value="area:${a.id}">${a.label}</option>`).join("")}
              </select>
            </label>
            <input class="search-input" id="query" type="search" placeholder="Search asset or plug...">
          </div>
        </header>

        <div class="table-wrap">
          <table class="asset-table device-table">
            <thead>
              <tr>
                <th class="col-status">Status</th>
                <th>Asset</th>
                <th class="col-row">Location</th>
                <th class="col-split" title="Give each of the four instruments its own plug">Split</th>
                <th>Smart plug</th>
                <th>Power</th>
                <th class="num">Load</th><th class="num">Voltage</th><th class="num">Current</th>
                <th class="num">Today</th><th class="num">Signal</th>
              </tr>
            </thead>
            <tbody id="asset-tbody"></tbody>
          </table>
        </div>
      </section>

      ${plugSetupHtml()}
    </div>
  `;

  wireControls(root);
  installPlugSetup(root);
  onPlugs(() => render(root));
}

// ---------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------

function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]!);
}

/** Targets that count in the current station modes. */
function activeTargets(s: PlugStatus | null): Set<string> {
  const split = new Set(s?.split ?? []);
  const targets = WORKSTATIONS.flatMap((ws) => split.has(ws.id)
    ? COMPONENTS.map((c) => targetId(ws.id, c.id))
    : [ws.id]);
  return new Set([...targets, ...AREAS.flatMap((a) => a.devices.map((d) => d.id as string))]);
}

/** Plugs that feed nothing that counts: unallocated, or kept for a
 * station's other mode. */
function sparePlugs(s: PlugStatus | null): Plug[] {
  if (!s) return [];
  const active = activeTargets(s);
  const feeding = new Set(Object.entries(s.stations ?? {})
    .filter(([target]) => active.has(target)).map(([, topic]) => topic));
  return s.plugs.filter((p) => !feeding.has(p.topic));
}

function render(root: HTMLElement): void {
  const s = latestPlugs();
  const stale = plugsStale();
  const stations = stationStates(s);
  const devices = allAreaStates(s);
  const spares = sparePlugs(s);
  const plugs = s?.plugs ?? [];

  const broker = root.querySelector<HTMLElement>("#plugs-broker")!;
  broker.className = `pill ${s?.available && !stale ? "pill-ok" : "pill-warn"}`;
  broker.textContent = stale ? "Reconnecting to the Pi…" : s?.available ? "Broker connected" : "Broker offline";

  const notice = root.querySelector<HTMLElement>("#plugs-notice")!;
  notice.hidden = !!s?.available;
  if (!s) {
    notice.innerHTML = "<strong>Smart plugs are unavailable.</strong> This server has no plug support. Start it with <code>./run.sh</code>.";
  } else if (!s.available) {
    notice.innerHTML = `<strong>Smart plugs are unavailable.</strong> ${esc(s.error)}. Start the site with <code>./run.sh</code> after running <code>./setup.sh</code>.`;
  }

  const fed = stations.filter((st) => st.plugCount > 0).length + devices.filter((d) => d.topic).length;
  const allocatedPill = root.querySelector<HTMLElement>("#assets-allocated")!;
  allocatedPill.textContent = `${fed} of ${STATION_COUNT + devices.length} assets with a plug`;
  allocatedPill.className = `pill ${fed ? "pill-ok" : "pill-neutral"}`;

  const online = plugs.filter((p) => p.online);
  const count = root.querySelector<HTMLElement>("#plugs-count")!;
  count.textContent = `${online.length}/${plugs.length} plugs online${spares.length ? ` · ${spares.length} spare` : ""}`;
  count.className = `pill ${online.length ? "pill-ok" : "pill-neutral"}`;

  const readings = online.filter((p) => typeof p.energy?.Power === "number");
  const powerPill = root.querySelector<HTMLElement>("#assets-power")!;
  powerPill.textContent = readings.length
    ? `${formatWatts(readings.reduce((sum, p) => sum + (p.energy!.Power ?? 0), 0))} total`
    : "No power readings";
  powerPill.className = `pill ${readings.length ? "pill-warn" : "pill-neutral"}`;

  renderTable(root, s, stations, devices, spares);
}

function renderTable(root: HTMLElement, s: PlugStatus | null, stations: StationState[],
                     devices: AreaDeviceState[], spares: Plug[]): void {
  const tbody = root.querySelector<HTMLElement>("#asset-tbody")!;
  // Leave the table alone while a picker or switch is in use.
  const active = document.activeElement;
  if (active && tbody.contains(active) && (active.tagName === "SELECT" || active.tagName === "INPUT")) return;

  const q = STATE.query.trim().toLowerCase();
  const matches = (...words: (string | null | undefined)[]) => !q || words.join(" ").toLowerCase().includes(q);
  const byFilter = (hasPlug: boolean) => STATE.filter === "all"
    || (STATE.filter === "allocated" && hasPlug) || (STATE.filter === "unallocated" && !hasPlug);
  const plugWords = (p: PlugState) => [p.topic, p.plug?.name];

  const spareRows = STATE.filter === "all" || STATE.filter === "spare"
    ? spares.filter((p) => STATE.location === "all" && matches(p.name, p.topic, "spare"))
    : [];
  const deviceRows = devices.filter((d) => byFilter(!!d.topic)
    && (STATE.location === "all" || STATE.location === `area:${d.area.id}`)
    && matches(d.device.label, d.device.id, d.area.label, ...plugWords(d)));
  const stationRows = stations.filter((st) => byFilter(st.plugCount > 0)
    && (STATE.location === "all" || STATE.location === `pos:${st.station.row}`)
    && matches(st.station.id, st.station.label,
      ...(st.split ? st.components.flatMap((c) => [c.component.label, ...plugWords(c)]) : plugWords(st))));

  const shown = spareRows.length + deviceRows.length + stationRows.length;
  const total = spares.length + devices.length + stations.length;
  root.querySelector<HTMLElement>("#assets-count")!.textContent =
    `${shown} of ${total} · Tasmota plugs on the lab MQTT broker · live`;

  if (!shown) {
    tbody.innerHTML = `<tr><td colspan="${COLUMNS}" class="empty-cell">${STATE.filter === "spare"
      ? "No spare plugs: every plug powers an asset. Add one below."
      : "Nothing matches the current filters."}</td></tr>`;
    return;
  }

  tbody.innerHTML = [
    ...spareRows.map((p) => spareRow(s!, p)),
    ...deviceRows.map((d) => `
      <tr data-target="${esc(d.target)}">
        ${statusCell(d.status, d.detail)}
        <td data-cell="name">${esc(d.device.label)}</td>
        <td data-cell="position" data-label="Location">${esc(d.area.label)}</td>
        <td data-cell="split"></td>
        ${plugCell(s, d)}
        ${plugControls(d.plug, !!d.topic)}
      </tr>`),
    ...stationRows.map((st) => stationRow(s, st)),
  ].join("");
}

function statusCell(status: string, detail: string): string {
  return `<td data-cell="status">
      <span class="status-dot ws-${status}" title="${esc(detail)}"></span>
      <span class="status-text">${esc(detail)}</span>
    </td>`;
}

function stationRow(s: PlugStatus | null, st: StationState): string {
  const parent = `
    <tr data-station="${st.station.id}" data-target="${esc(st.target)}" class="${st.split ? "split-parent" : ""}">
      ${statusCell(st.status, st.detail)}
      <td data-cell="name">${esc(st.station.label)} <code class="muted">${st.station.id}</code></td>
      <td data-cell="position" data-label="Location">Position ${esc(st.station.row)}</td>
      <td data-cell="split" data-label="Split">
        <label class="switch" title="${st.split ? "Use one plug for the whole station" : "Give each instrument its own plug"}">
          <input type="checkbox" data-action="split" ${st.split ? "checked" : ""}
                 aria-label="Split ${esc(st.station.label)} into its four instruments">
          <span class="switch-slider"></span>
        </label>
      </td>
      ${st.split
        ? `<td data-cell="plug" data-label="Smart plug"><span class="muted">${st.plugCount} of 4 instrument plugs</span></td>
           <td data-cell="switch"></td>
           <td class="power-cell" data-cell="reading" data-label="Load">${st.powerW === null ? "—" : watts(st.powerW)}</td>
           <td data-cell="reading"></td><td data-cell="reading"></td><td data-cell="reading"></td><td data-cell="reading"></td>`
        : `${plugCell(s, st)}${plugControls(st.plug, !!st.topic)}`}
    </tr>`;
  if (!st.split) return parent;
  return parent + st.components.map((c) => `
    <tr class="split-child" data-station="${st.station.id}" data-target="${esc(c.target)}">
      ${statusCell(c.status, c.detail)}
      <td class="split-child-label" data-cell="name">${esc(c.component.label)}</td>
      <td data-cell="position"></td>
      <td data-cell="split"></td>
      ${plugCell(s, c)}
      ${plugControls(c.plug, !!c.topic)}
    </tr>`).join("");
}

/** A plug that powers nothing yet: pick what it powers. */
function spareRow(s: PlugStatus, p: Plug): string {
  return `
    <tr class="spare-row" data-topic="${esc(p.topic)}">
      ${statusCell(p.online ? "none" : "offline", p.online ? "Spare plug" : "Spare · offline")}
      <td data-cell="name"><strong>${esc(p.name)}</strong></td>
      <td data-cell="position"></td>
      <td data-cell="split"></td>
      <td data-cell="plug" data-label="Powers">
        <div class="plug-pick">${targetSelect(s, p.topic)}</div>
        ${plugMeta(p)}
      </td>
      ${plugControls(p, true)}
    </tr>`;
}

function watts(w: number): string {
  return w < 1000 ? `${Math.round(w)}<span class="unit">W</span>` : `${(w / 1000).toFixed(2)}<span class="unit">kW</span>`;
}

function fmt(v: number | undefined, dp: number, unit: string): string {
  return v === undefined || v === null ? "—" : `${v.toFixed(dp)}<span class="unit">${unit}</span>`;
}

/** Switch, load, voltage, current, energy today and signal of a plug. */
function plugControls(p: Plug | null, hasPlug: boolean): string {
  if (!p) {
    const why = hasPlug ? `<span class="muted">No data</span>` : "";
    return `<td data-cell="switch"></td><td class="power-cell" data-cell="reading" data-label="Load">${why || "—"}</td>`
      + `<td data-cell="reading"></td><td data-cell="reading"></td><td data-cell="reading"></td><td data-cell="reading"></td>`;
  }
  const on = p.power === "ON";
  const e = p.online ? p.energy ?? {} : {};
  return `
    <td data-cell="switch" data-label="Power"><label class="switch" title="${p.online ? on ? "Switch off" : "Switch on" : "Plug offline"}">
        <input type="checkbox" data-action="power" data-topic="${esc(p.topic)}" ${on ? "checked" : ""} ${p.online ? "" : "disabled"}
               aria-label="Power for ${esc(p.name)}">
        <span class="switch-slider"></span></label></td>
    <td class="power-cell" data-cell="reading" data-label="Load">${fmt(e.Power, 0, "W")}</td>
    <td class="power-cell" data-cell="reading" data-label="Voltage">${fmt(e.Voltage, 0, "V")}</td>
    <td class="power-cell" data-cell="reading" data-label="Current">${fmt(e.Current, 3, "A")}</td>
    <td class="power-cell" data-cell="reading" data-label="Today">${fmt(e.Today, 3, "kWh")}</td>
    <td class="power-cell" data-cell="reading" data-label="Signal">${p.online && p.signal != null ? `${p.signal}<span class="unit">%</span>` : "—"}</td>`;
}

/** Topic and IP of a plug, with Rename, and Remove while it is offline. */
function plugMeta(p: Plug | null): string {
  if (!p) return "";
  return `<div class="muted plug-meta"><code>${esc(p.topic)}</code> · ${esc(p.ip ?? "no IP")}
      <button class="link-btn" data-action="rename" data-topic="${esc(p.topic)}" title="Rename this plug">Rename</button>
      ${p.online ? "" : `<button class="link-btn" data-action="forget" data-topic="${esc(p.topic)}" title="Forget this offline plug">Remove</button>`}
    </div>`;
}

/** The plug picker of an asset row, with its plug's details under it. */
function plugCell(s: PlugStatus | null, p: PlugState): string {
  return `<td data-cell="plug" data-label="Smart plug">
      <div class="plug-pick">${plugSelect(s, p)}</div>
      ${plugMeta(p.plug)}
    </td>`;
}

function plugSelect(s: PlugStatus | null, p: PlugState): string {
  const plugs = s?.plugs ?? [];
  if (!s?.available && !p.topic) return `<span class="muted">No plugs available</span>`;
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
  return `<select class="search-input station-select" data-action="plug" data-target="${esc(p.target)}"
            data-current="${esc(p.topic ?? "")}"
            title="Smart plug powering ${esc(targetLabel(p.target))}">
            <option value="" ${p.topic ? "" : "selected"}>No plug</option>${options.join("")}</select>`;
}

/** What a spare plug powers: every station, instrument or area device. */
function targetSelect(s: PlugStatus, topic: string): string {
  const plugNames = new Map(s.plugs.map((p) => [p.topic, p.name]));
  const current = Object.keys(s.stations ?? {}).find((id) => s.stations[id] === topic) ?? "";
  const split = new Set(s.split ?? []);
  const option = (target: string, label: string) => {
    const holder = s.stations?.[target];
    const note = holder && holder !== topic ? ` (replaces ${plugNames.get(holder) ?? holder})` : "";
    return `<option value="${target}" ${target === current ? "selected" : ""}>${esc(label + note)}</option>`;
  };
  // A split station offers its instruments; any other offers the whole
  // station. Each shows only the targets that count in its current mode.
  const options = AREAS.map((area) => `<optgroup label="${area.label}">${area.devices.map((d) =>
      option(d.id, `${area.label} · ${d.label}`)).join("")}</optgroup>`).join("")
    + WORKSTATIONS.map((ws) => split.has(ws.id)
      ? `<optgroup label="${ws.label} (split)">${COMPONENTS.map((c) =>
          option(targetId(ws.id, c.id), `${ws.label} · ${c.label}`)).join("")}</optgroup>`
      : option(ws.id, ws.label)).join("");
  // An allocation kept for a station's other mode is still selectable.
  const stationId = current.split(":")[0];
  const inactive = current && split.has(stationId) !== current.includes(":")
    ? `<option value="${current}" selected>${esc(targetLabel(current))} (inactive: station ${split.has(stationId) ? "is split" : "not split"})</option>`
    : "";
  return `<select class="search-input station-select" data-action="target" data-topic="${esc(topic)}"
            title="What this plug powers">
            <option value="" ${current ? "" : "selected"}>Nothing yet</option>${inactive}${options}</select>`;
}

// ---------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------

function wireControls(root: HTMLElement): void {
  root.querySelectorAll<HTMLButtonElement>(".segmented-btn[data-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      STATE.filter = btn.dataset.filter as FilterKey;
      root.querySelectorAll<HTMLButtonElement>(".segmented-btn[data-filter]").forEach((b) => {
        b.classList.toggle("on", b === btn);
      });
      render(root);
    });
  });

  const location = root.querySelector<HTMLSelectElement>("#location-filter")!;
  location.addEventListener("change", () => {
    STATE.location = location.value;
    render(root);
  });

  const search = root.querySelector<HTMLInputElement>("#query")!;
  search.addEventListener("input", () => {
    STATE.query = search.value;
    render(root);
  });

  const tbody = root.querySelector<HTMLElement>("#asset-tbody")!;
  tbody.addEventListener("change", (e) => void onChange(root, e));
  tbody.addEventListener("click", (e) => void onClick(e));
}

async function onChange(root: HTMLElement, e: Event): Promise<void> {
  const target = e.target as HTMLInputElement | HTMLSelectElement;
  const action = target.dataset.action;
  target.disabled = true;
  try {
    if (action === "split" && target instanceof HTMLInputElement) {
      const station = target.closest<HTMLElement>("tr")!.dataset.station!;
      try {
        await setStationSplit(station, target.checked);
      } catch (err) {
        target.checked = !target.checked;
        alert(`Could not change the station mode: ${(err as Error).message}`);
      }
    } else if (action === "power" && target instanceof HTMLInputElement) {
      try {
        await setPlugPower(target.dataset.topic!, target.checked);
      } catch (err) {
        target.checked = !target.checked;
        alert(`Could not switch the plug: ${(err as Error).message}`);
      }
    } else if (action === "plug" && target instanceof HTMLSelectElement) {
      // Picking a plug also displaces the asset's old one on the server;
      // "No plug" has to unallocate the old one explicitly.
      const previous = target.dataset.current ?? "";
      try {
        if (target.value) await allocatePlug(target.value, target.dataset.target!);
        else if (previous) await allocatePlug(previous, "");
      } catch (err) {
        alert(`Could not allocate the plug: ${(err as Error).message}`);
      }
    } else if (action === "target" && target instanceof HTMLSelectElement) {
      try {
        await allocatePlug(target.dataset.topic!, target.value);
      } catch (err) {
        alert(`Could not allocate the plug: ${(err as Error).message}`);
      }
    }
  } finally {
    target.disabled = false;
    target.blur();
    render(root);
  }
}

async function onClick(e: Event): Promise<void> {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-action]");
  if (!btn) return;
  const topic = btn.dataset.topic!;
  const plug = latestPlugs()?.plugs.find((p) => p.topic === topic);
  try {
    if (btn.dataset.action === "rename") {
      const name = prompt("New name for this plug", plug?.name ?? "");
      if (!name?.trim()) return;
      await api("POST", `/api/plugs/${encodeURIComponent(topic)}/name`, { name });
    } else if (btn.dataset.action === "forget") {
      if (!confirm(`Forget ${plug?.name ?? topic}? It comes back if it reconnects.`)) return;
      await api("DELETE", `/api/plugs/${encodeURIComponent(topic)}`);
    }
  } catch (err) {
    alert((err as Error).message);
  }
}
