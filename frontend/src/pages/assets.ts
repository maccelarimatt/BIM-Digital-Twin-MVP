/**
 * Assets page -- catalogue of the lab's workstations.
 *
 * Each station's status and draw come from the smart plug allocated to
 * it, and plugs can be allocated from here. A station can be split so
 * each of its four instruments has its own plug; it then lists one row
 * per instrument. A station without a plug says so rather than showing
 * a value.
 */

import {
  ROWS,
  STATION_COUNT,
  formatWatts,
  stationStates,
  targetLabel,
  type PlugState,
  type StationState,
} from "../data/workstations";
import { allocatePlug, latestPlugs, onPlugs, setStationSplit, type PlugStatus } from "../plugsClient";

type FilterKey = "all" | "allocated" | "unallocated";

const FILTER_LABELS: Record<FilterKey, string> = {
  all: "All",
  allocated: "With plug",
  unallocated: "No plug",
};

interface AssetsState {
  filter: FilterKey;
  row: string;     // "all" or one of the six table positions
  query: string;
}

const STATE: AssetsState = { filter: "all", row: "all", query: "" };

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
            <span class="page-title-bold">Workstations</span>
          </h2>
        </div>
        <div class="page-controls">
          <span class="pill pill-info">${STATION_COUNT} tracked</span>
          <span class="pill pill-neutral" id="assets-allocated">—</span>
          <span class="pill pill-neutral" id="assets-power">—</span>
        </div>
      </div>

      <section class="card">
        <header class="card-header assets-toolbar">
          <div>
            <h3>Bench inventory</h3>
            <div class="card-sub" id="assets-count">${STATION_COUNT} of ${STATION_COUNT}</div>
          </div>
          <div class="toolbar-controls">
            <div class="segmented" role="tablist" aria-label="Filter by plug allocation">
              ${(Object.keys(FILTER_LABELS) as FilterKey[]).map((k) => `
                <button class="segmented-btn ${STATE.filter === k ? "on" : ""}" data-filter="${k}">
                  ${FILTER_LABELS[k]}
                </button>
              `).join("")}
            </div>
            <label class="control">
              <span class="control-label">Position</span>
              <select id="row-filter">
                <option value="all">All positions</option>
                ${ROWS.map((r) => `<option value="${r}">Position ${r}</option>`).join("")}
              </select>
            </label>
            <input class="search-input" id="query" type="search" placeholder="Search station or plug...">
          </div>
        </header>

        <div class="table-wrap">
          <table class="asset-table">
            <thead>
              <tr>
                <th class="col-status">Status</th>
                <th class="col-label">Station</th>
                <th class="col-row">Position</th>
                <th class="col-split" title="Give each of the four instruments its own plug">Split</th>
                <th>Smart plug</th>
                <th class="col-power">Current draw</th>
              </tr>
            </thead>
            <tbody id="asset-tbody"></tbody>
          </table>
        </div>
      </section>
    </div>
  `;

  wireControls(root);
  onPlugs(() => render(root));
}

function render(root: HTMLElement): void {
  const s = latestPlugs();
  const states = stationStates(s);

  const allocated = states.filter((st) => st.plugCount > 0).length;
  const allocatedPill = root.querySelector<HTMLElement>("#assets-allocated")!;
  allocatedPill.textContent = `${allocated} with a plug`;
  allocatedPill.className = `pill ${allocated ? "pill-ok" : "pill-neutral"}`;

  const readings = states.filter((st) => st.powerW !== null);
  const powerPill = root.querySelector<HTMLElement>("#assets-power")!;
  powerPill.textContent = readings.length
    ? `${formatWatts(readings.reduce((sum, st) => sum + (st.powerW ?? 0), 0))} total`
    : "No power readings";
  powerPill.className = `pill ${readings.length ? "pill-warn" : "pill-neutral"}`;

  renderTable(root, s, states);
}

function renderTable(root: HTMLElement, s: PlugStatus | null, states: StationState[]): void {
  const tbody = root.querySelector<HTMLElement>("#asset-tbody")!;
  // Leave the table alone while a plug picker or split switch is in use.
  const active = document.activeElement;
  if (active && tbody.contains(active) && (active.tagName === "SELECT" || active.tagName === "INPUT")) return;

  const rows = applyFilters(states);
  root.querySelector<HTMLElement>("#assets-count")!.textContent = `${rows.length} of ${STATION_COUNT}`;

  if (rows.length === 0) {
    tbody.innerHTML = `
      <tr><td colspan="6" class="empty-cell">No workstations match the current filters.</td></tr>
    `;
    return;
  }

  tbody.innerHTML = rows.map((st) => `
    <tr data-station="${st.station.id}" class="${st.split ? "split-parent" : ""}">
      <td data-cell="status">
        <span class="status-dot ws-${st.status}" title="${escapeHtml(st.detail)}"></span>
        <span class="status-text">${escapeHtml(st.detail)}</span>
      </td>
      <td data-cell="name">${escapeHtml(st.station.label)} <code class="muted">${st.station.id}</code></td>
      <td data-cell="position" data-label="Position">${escapeHtml(st.station.row)}</td>
      <td data-cell="split" data-label="Split">
        <label class="switch" title="${st.split ? "Use one plug for the whole station" : "Give each instrument its own plug"}">
          <input type="checkbox" data-action="split" ${st.split ? "checked" : ""}
                 aria-label="Split ${escapeHtml(st.station.label)} into its four instruments">
          <span class="switch-slider"></span>
        </label>
      </td>
      <td data-cell="plug" data-label="Smart plug">${st.split
        ? `<span class="muted">${st.plugCount} of 4 instrument plugs</span>`
        : plugSelect(s, st)}</td>
      ${powerCell(st, st.plugCount > 0)}
    </tr>
    ${st.split ? st.components.map((c) => `
      <tr class="split-child" data-station="${st.station.id}">
        <td data-cell="status">
          <span class="status-dot ws-${c.status}" title="${escapeHtml(c.detail)}"></span>
          <span class="status-text">${escapeHtml(c.detail)}</span>
        </td>
        <td class="split-child-label" data-cell="name">${escapeHtml(c.component.label)}</td>
        <td data-cell="position"></td>
        <td data-cell="split"></td>
        <td data-cell="plug" data-label="Smart plug">${plugSelect(s, c)}</td>
        ${powerCell(c, !!c.topic)}
      </tr>`).join("") : ""}
  `).join("");
}

function powerCell(p: PlugState, hasPlug: boolean): string {
  return `<td class="power-cell" data-cell="power">${p.powerW === null
    ? `<span class="muted">${hasPlug ? "No data" : "—"}</span>`
    : `${Math.round(p.powerW)} <span class="unit">W</span>`}</td>`;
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
    return `<option value="${escapeHtml(plug.topic)}" ${plug.topic === p.topic ? "selected" : ""}>${escapeHtml(plug.name + note)}</option>`;
  });
  if (p.topic && !plugs.some((plug) => plug.topic === p.topic)) {
    options.unshift(`<option value="${escapeHtml(p.topic)}" selected>${escapeHtml(p.topic)} (not seen)</option>`);
  }
  return `<select class="search-input station-select" data-target="${escapeHtml(p.target)}"
            data-current="${escapeHtml(p.topic ?? "")}"
            title="Smart plug powering ${escapeHtml(targetLabel(p.target))}">
            <option value="" ${p.topic ? "" : "selected"}>No plug</option>${options.join("")}</select>`;
}

function applyFilters(list: StationState[]): StationState[] {
  const q = STATE.query.trim().toLowerCase();
  return list.filter((st) => {
    if (STATE.filter === "allocated" && !st.plugCount) return false;
    if (STATE.filter === "unallocated" && st.plugCount) return false;
    if (STATE.row !== "all" && st.station.row !== STATE.row) return false;
    if (q) {
      const fed = st.split ? st.components : [st];
      const haystack = [
        st.station.id, st.station.label,
        ...(st.split ? st.components.map((c) => c.component.label) : []),
        ...fed.flatMap((p) => [p.topic ?? "", p.plug?.name ?? ""]),
      ].join(" ").toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  });
}

function wireControls(root: HTMLElement): void {
  root.querySelectorAll<HTMLButtonElement>(".segmented-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      STATE.filter = btn.dataset.filter as FilterKey;
      root.querySelectorAll<HTMLButtonElement>(".segmented-btn").forEach((b) => {
        b.classList.toggle("on", b === btn);
      });
      render(root);
    });
  });

  const rowSelect = root.querySelector<HTMLSelectElement>("#row-filter")!;
  rowSelect.addEventListener("change", () => {
    STATE.row = rowSelect.value;
    render(root);
  });

  const search = root.querySelector<HTMLInputElement>("#query")!;
  search.addEventListener("input", () => {
    STATE.query = search.value;
    render(root);
  });

  root.querySelector("#asset-tbody")!.addEventListener("change", (e) => void onPlugChange(root, e));
}

async function onPlugChange(root: HTMLElement, e: Event): Promise<void> {
  const target = e.target as HTMLElement;
  if (target instanceof HTMLInputElement && target.dataset.action === "split") {
    const station = target.closest<HTMLElement>("tr")!.dataset.station!;
    target.disabled = true;
    try {
      await setStationSplit(station, target.checked);
    } catch (err) {
      target.checked = !target.checked;
      alert(`Could not change the station mode: ${(err as Error).message}`);
    }
    target.blur();
    render(root);
    return;
  }
  if (!(target instanceof HTMLSelectElement) || !target.classList.contains("station-select")) return;
  const select = target;
  const previous = select.dataset.current ?? "";
  select.disabled = true;
  try {
    // Picking a plug also displaces the target's old one on the server;
    // "No plug" has to unallocate the old one explicitly.
    if (select.value) await allocatePlug(select.value, select.dataset.target!);
    else if (previous) await allocatePlug(previous, "");
  } catch (err) {
    alert(`Could not allocate the plug: ${(err as Error).message}`);
  }
  select.blur();
  render(root);
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;");
}
