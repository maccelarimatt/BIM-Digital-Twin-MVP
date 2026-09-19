/**
 * Assets page -- catalogue of the lab's workstations.
 *
 * All values on this page are demo / placeholder -- the shared
 * dataset in data/workstations.ts is a deterministic pseudo-random
 * snapshot. When real IoT telemetry lands (see iot/README.md), the
 * live values will be joined onto these rows by asset id and the
 * demo notice at the top will read "Live" instead.
 *
 * Layout: a header with counts + a demo notice, a filter row, and a
 * single sortable table of workstations. No add / edit affordances;
 * the register is authoritative once IoT is wired.
 */

import {
  ACTIVE_COUNT,
  IDLE_COUNT,
  ROWS,
  STATION_COUNT,
  TOTAL_POWER_W,
  WORKSTATIONS,
  type Workstation,
} from "../data/workstations";

type FilterKey = "all" | "active" | "idle";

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
  render(root);
}

function render(root: HTMLElement): void {
  const kW = (TOTAL_POWER_W / 1000).toFixed(2);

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
          <span class="pill pill-ok">${ACTIVE_COUNT} active</span>
          <span class="pill pill-neutral">${IDLE_COUNT} idle</span>
          <span class="pill pill-warn">${kW} kW total</span>
        </div>
      </div>

      <div class="notice notice-info" role="note">
        <strong>Values shown are demo data.</strong>
        Real per-station telemetry will populate this table once the
        IoT pipeline is live (see <code>iot/README.md</code>).
        Until then the numbers below are generated in the browser
        from a fixed seed and stay identical on every refresh.
      </div>

      <section class="card">
        <header class="card-header assets-toolbar">
          <div>
            <h3>Bench inventory</h3>
            <div class="card-sub" id="assets-count">${STATION_COUNT} of ${STATION_COUNT}</div>
          </div>
          <div class="toolbar-controls">
            <div class="segmented" role="tablist" aria-label="Filter by status">
              ${(["all","active","idle"] as FilterKey[]).map((k) => `
                <button class="segmented-btn ${STATE.filter === k ? "on" : ""}" data-filter="${k}">
                  ${k === "all" ? "All" : k[0].toUpperCase() + k.slice(1)}
                </button>
              `).join("")}
            </div>
            <label class="control">
              <span class="control-label">Position</span>
              <select id="row-filter">
                <option value="all">All positions</option>
                ${ROWS.map((r) => `<option value="${r}" ${STATE.row === r ? "selected" : ""}>Position ${r}</option>`).join("")}
              </select>
            </label>
            <input class="search-input" id="query" type="search" placeholder="Search id or label..." value="${escapeAttr(STATE.query)}">
          </div>
        </header>

        <div class="table-wrap">
          <table class="asset-table">
            <thead>
              <tr>
                <th class="col-status">Status</th>
                <th class="col-id">Identifier</th>
                <th class="col-label">Label</th>
                <th class="col-row">Position</th>
                <th class="col-area">Area</th>
                <th class="col-power">Current draw</th>
              </tr>
            </thead>
            <tbody id="asset-tbody"></tbody>
          </table>
        </div>
      </section>
    </div>
  `;

  renderTable(root);
  wireControls(root);
}

function renderTable(root: HTMLElement): void {
  const tbody = root.querySelector<HTMLElement>("#asset-tbody")!;
  const count = root.querySelector<HTMLElement>("#assets-count")!;
  const rows = applyFilters(WORKSTATIONS);
  count.textContent = `${rows.length} of ${STATION_COUNT}`;

  if (rows.length === 0) {
    tbody.innerHTML = `
      <tr><td colspan="6" class="empty-cell">No workstations match the current filters.</td></tr>
    `;
    return;
  }

  tbody.innerHTML = rows.map((w) => `
    <tr>
      <td>
        <span class="status-dot ${w.active ? "status-active" : "status-idle"}"
              title="${w.active ? "Active" : "Idle"}"></span>
        <span class="status-text">${w.active ? "Active" : "Idle"}</span>
      </td>
      <td><code>${escapeHtml(w.id)}</code></td>
      <td>${escapeHtml(w.label)}</td>
      <td>${escapeHtml(w.row)}</td>
      <td class="muted">${escapeHtml(w.area)}</td>
      <td class="power-cell">${w.power_w} <span class="unit">W</span></td>
    </tr>
  `).join("");
}

function applyFilters(list: readonly Workstation[]): Workstation[] {
  const q = STATE.query.trim().toLowerCase();
  return list.filter((w) => {
    if (STATE.filter === "active" && !w.active) return false;
    if (STATE.filter === "idle"   &&  w.active) return false;
    if (STATE.row !== "all" && w.row !== STATE.row) return false;
    if (q && !w.id.toLowerCase().includes(q) && !w.label.toLowerCase().includes(q)) return false;
    return true;
  });
}

function wireControls(root: HTMLElement): void {
  // Segmented status filter
  root.querySelectorAll<HTMLButtonElement>(".segmented-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      STATE.filter = btn.dataset.filter as FilterKey;
      root.querySelectorAll<HTMLButtonElement>(".segmented-btn").forEach((b) => {
        b.classList.toggle("on", b === btn);
      });
      renderTable(root);
    });
  });

  // Table-position filter
  const rowSelect = root.querySelector<HTMLSelectElement>("#row-filter")!;
  rowSelect.addEventListener("change", () => {
    STATE.row = rowSelect.value;
    renderTable(root);
  });

  // Search
  const search = root.querySelector<HTMLInputElement>("#query")!;
  search.addEventListener("input", () => {
    STATE.query = search.value;
    renderTable(root);
  });
}

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&quot;");
}
function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/'/g, "&#39;");
}
