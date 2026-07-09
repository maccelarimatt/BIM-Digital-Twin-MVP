/**
 * Assets page.
 *
 * Lists every asset that exists in the canonical register
 * (`frontend/src/data/sample-assets.json`), plus any "demo" assets the
 * user has added locally. Demo assets live in localStorage so you can
 * populate the twin without touching the backend or the register.
 *
 * Demo assets carry a `demo: true` flag and a small `demoValues` bag
 * for hand-typed live values (power, source, on/off). When a future
 * dashboard / twin consumer needs data for an asset that has no live
 * feed, it can fall back to the demo values instead of drawing a
 * blank.
 *
 * Nothing on this page mutates the WebSocket connection; the
 * relationship is deliberately one-way -- the register is the truth,
 * demo entries only exist in this browser.
 */

import register from "../data/sample-assets.json" with { type: "json" };

// ---------------------------------------------------------------------
// Types + storage
// ---------------------------------------------------------------------

type SourceState = "grid" | "ups" | "off";

interface RegisterAsset {
  id: string;
  type: string;
  name: string;
  spaceId?: string;
  parentCircuitId?: string;
  rated_power_w?: number;
  criticality?: string;
  notes?: string;
  // ...other fields tolerated but not needed here.
}

interface DemoAsset {
  id: string;
  type: string;
  name: string;
  parentCircuitId?: string;
  rated_power_w?: number;
  demo: true;
  demoValues: {
    on: boolean;
    source: SourceState;
    power_w: number;
  };
}

const STORAGE_KEY = "twin.demoAssets";

function readDemoAssets(): DemoAsset[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed;
  } catch {
    return [];
  }
}

function writeDemoAssets(list: DemoAsset[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
  } catch { /* private mode etc. */ }
}

// ---------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------

let mounted = false;

export function mountAssetsPage(root: HTMLElement): void {
  root.classList.add("page-assets");
  render(root);
  if (mounted) return;
  mounted = true;
}

function render(root: HTMLElement): void {
  const registerAssets = (register as { assets: RegisterAsset[] }).assets;
  const demos = readDemoAssets();
  const byType = groupByType(registerAssets);
  const totals = { register: registerAssets.length, demo: demos.length };

  root.innerHTML = `
    <div class="page-inner">
      <div class="page-header">
        <div>
          <div class="page-sub">Asset management</div>
          <h2 class="page-title">Registered + demo assets</h2>
        </div>
        <div class="page-controls">
          <span class="pill pill-info">${totals.register} registered</span>
          <span class="pill pill-info">${totals.demo} demo</span>
          <button class="btn btn-primary" id="btn-add-demo">+ Add demo asset</button>
        </div>
      </div>

      <div class="grid-2">
        <section class="card">
          <header class="card-header">
            <div>
              <h3>Demo assets (local)</h3>
              <div class="card-sub">Stored in this browser; do not sync with the register.</div>
            </div>
          </header>
          <div id="demo-list" class="asset-list"></div>
        </section>

        <section class="card">
          <header class="card-header">
            <div>
              <h3>Registered assets</h3>
              <div class="card-sub">Sourced from sample-assets.json. Read-only here.</div>
            </div>
          </header>
          <div class="asset-groups" id="register-groups"></div>
        </section>
      </div>
    </div>

    <div class="modal-backdrop" id="modal-backdrop" hidden>
      <div class="modal" role="dialog" aria-modal="true">
        <header class="modal-header">
          <h3>Add demo asset</h3>
          <button class="icon-btn" id="modal-close" aria-label="Close">✕</button>
        </header>
        <form id="demo-form" class="modal-body">
          <label class="field">
            <span>Asset ID</span>
            <input name="id" required pattern="[A-Za-z0-9_\\-]+" placeholder="e.g. load_demo_toaster">
          </label>
          <label class="field">
            <span>Type</span>
            <select name="type">
              <option>load</option>
              <option>light</option>
              <option>sensor</option>
              <option>meter</option>
              <option>other</option>
            </select>
          </label>
          <label class="field">
            <span>Display name</span>
            <input name="name" required placeholder="e.g. Demo Toaster">
          </label>
          <label class="field">
            <span>Parent circuit</span>
            <select name="parentCircuitId">
              <option value="">(none)</option>
              ${uniqueCircuits(registerAssets).map((c) => `<option value="${c}">${c}</option>`).join("")}
            </select>
          </label>
          <label class="field">
            <span>Rated power (W)</span>
            <input name="rated_power_w" type="number" min="0" value="0">
          </label>
          <fieldset class="field-group">
            <legend>Initial demo values</legend>
            <label class="field-inline">
              <input name="on" type="checkbox" checked>
              <span>On</span>
            </label>
            <label class="field">
              <span>Source</span>
              <select name="source">
                <option value="grid">grid</option>
                <option value="ups">ups</option>
                <option value="off">off</option>
              </select>
            </label>
            <label class="field">
              <span>Live power (W)</span>
              <input name="power_w" type="number" min="0" value="0">
            </label>
          </fieldset>
          <footer class="modal-footer">
            <button type="button" class="btn" id="modal-cancel">Cancel</button>
            <button type="submit" class="btn btn-primary">Add</button>
          </footer>
        </form>
      </div>
    </div>
  `;

  renderDemoList(root, demos);
  renderRegisterGroups(root, byType);
  wireEvents(root);
}

function renderDemoList(root: HTMLElement, demos: DemoAsset[]): void {
  const host = root.querySelector<HTMLElement>("#demo-list")!;
  if (demos.length === 0) {
    host.innerHTML = `<div class="empty-hint">No demo assets yet. Click <em>+ Add demo asset</em> to create one.</div>`;
    return;
  }
  host.innerHTML = demos.map((a) => `
    <article class="asset-row" data-demo-id="${escapeAttr(a.id)}">
      <div class="asset-main">
        <div class="asset-title">
          <span class="asset-name">${escapeHtml(a.name)}</span>
          <span class="pill pill-info">demo</span>
        </div>
        <div class="asset-meta">
          <code>${escapeHtml(a.id)}</code>
          · ${escapeHtml(a.type)}
          ${a.parentCircuitId ? `· <span class="asset-circuit">${escapeHtml(a.parentCircuitId)}</span>` : ""}
        </div>
      </div>
      <div class="asset-values">
        <label class="field-inline">
          <input type="checkbox" data-field="on" ${a.demoValues.on ? "checked" : ""}>
          <span>On</span>
        </label>
        <label class="field-inline">
          <span>Src</span>
          <select data-field="source">
            ${(["grid","ups","off"] as const).map((s) =>
              `<option value="${s}" ${a.demoValues.source === s ? "selected" : ""}>${s}</option>`).join("")}
          </select>
        </label>
        <label class="field-inline">
          <span>Power</span>
          <input type="number" min="0" data-field="power_w" value="${a.demoValues.power_w}">
          <span class="muted">W</span>
        </label>
        <button class="icon-btn danger" data-action="remove" title="Remove demo asset">🗑</button>
      </div>
    </article>
  `).join("");
}

function renderRegisterGroups(root: HTMLElement, byType: Map<string, RegisterAsset[]>): void {
  const host = root.querySelector<HTMLElement>("#register-groups")!;
  const order = ["space", "db_board", "ups", "circuit", "load"];
  const groups = [...byType.entries()].sort(([a], [b]) => {
    const ai = order.indexOf(a); const bi = order.indexOf(b);
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
  });
  host.innerHTML = groups.map(([type, list]) => `
    <details class="asset-group" open>
      <summary>
        <span class="asset-group-title">${type}</span>
        <span class="muted">(${list.length})</span>
      </summary>
      <div class="asset-list">
        ${list.map((a) => `
          <article class="asset-row asset-row-compact">
            <div class="asset-main">
              <div class="asset-title">
                <span class="asset-name">${escapeHtml(a.name || a.id)}</span>
                ${a.criticality ? `<span class="pill pill-${a.criticality === "critical" ? "crit" : a.criticality === "important" ? "warn" : "ok"}">${a.criticality}</span>` : ""}
              </div>
              <div class="asset-meta">
                <code>${escapeHtml(a.id)}</code>
                ${a.parentCircuitId ? `· <span class="asset-circuit">${escapeHtml(a.parentCircuitId)}</span>` : ""}
                ${a.rated_power_w != null ? `· ${a.rated_power_w} W` : ""}
              </div>
            </div>
          </article>
        `).join("")}
      </div>
    </details>
  `).join("");
}

// ---------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------

function wireEvents(root: HTMLElement): void {
  const backdrop = root.querySelector<HTMLElement>("#modal-backdrop")!;
  const openBtn = root.querySelector<HTMLButtonElement>("#btn-add-demo")!;
  const closeBtn = root.querySelector<HTMLButtonElement>("#modal-close")!;
  const cancelBtn = root.querySelector<HTMLButtonElement>("#modal-cancel")!;
  const form = root.querySelector<HTMLFormElement>("#demo-form")!;

  const show = () => backdrop.hidden = false;
  const hide = () => { backdrop.hidden = true; form.reset(); };
  openBtn.addEventListener("click", show);
  closeBtn.addEventListener("click", hide);
  cancelBtn.addEventListener("click", hide);
  backdrop.addEventListener("click", (e) => { if (e.target === backdrop) hide(); });

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const data = new FormData(form);
    const asset: DemoAsset = {
      id: String(data.get("id") ?? "").trim(),
      type: String(data.get("type") ?? "load"),
      name: String(data.get("name") ?? "").trim(),
      parentCircuitId: (String(data.get("parentCircuitId") ?? "") || undefined),
      rated_power_w: Number(data.get("rated_power_w") ?? 0),
      demo: true,
      demoValues: {
        on: data.get("on") === "on",
        source: (String(data.get("source") ?? "grid") as SourceState),
        power_w: Number(data.get("power_w") ?? 0),
      },
    };
    const list = readDemoAssets();
    if (list.some((x) => x.id === asset.id)) {
      alert(`An asset with id "${asset.id}" already exists.`);
      return;
    }
    list.push(asset);
    writeDemoAssets(list);
    hide();
    render(root);
  });

  // Demo-asset row interactions (inline edit + remove).
  const demoList = root.querySelector<HTMLElement>("#demo-list")!;
  demoList.addEventListener("change", (e) => {
    const target = e.target as HTMLElement;
    const row = target.closest<HTMLElement>(".asset-row");
    if (!row) return;
    const id = row.dataset.demoId!;
    const field = (target as HTMLInputElement).dataset.field;
    if (!field) return;
    const list = readDemoAssets();
    const asset = list.find((x) => x.id === id);
    if (!asset) return;
    if (field === "on") {
      asset.demoValues.on = (target as HTMLInputElement).checked;
    } else if (field === "source") {
      asset.demoValues.source = (target as HTMLSelectElement).value as SourceState;
    } else if (field === "power_w") {
      asset.demoValues.power_w = Number((target as HTMLInputElement).value);
    }
    writeDemoAssets(list);
  });
  demoList.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if ((target as HTMLElement).dataset.action !== "remove") return;
    const row = target.closest<HTMLElement>(".asset-row");
    if (!row) return;
    const id = row.dataset.demoId!;
    const list = readDemoAssets().filter((x) => x.id !== id);
    writeDemoAssets(list);
    render(root);
  });
}

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------

function groupByType(list: RegisterAsset[]): Map<string, RegisterAsset[]> {
  const out = new Map<string, RegisterAsset[]>();
  for (const a of list) {
    const bucket = out.get(a.type) ?? [];
    bucket.push(a);
    out.set(a.type, bucket);
  }
  return out;
}

function uniqueCircuits(list: RegisterAsset[]): string[] {
  const set = new Set<string>();
  for (const a of list) {
    if (a.type === "circuit") set.add(a.id);
  }
  return [...set].sort();
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&quot;");
}
function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/'/g, "&#39;");
}

/** Public accessor for other pages (e.g. a future dashboard hookup)
 * to read the current demo overrides. */
export function getDemoAssets(): DemoAsset[] {
  return readDemoAssets();
}
