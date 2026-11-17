/**
 * Digital Twin page.
 *
 * Loads and displays the electronics-lab IFC in a 3D viewer. The scene
 * ships with per-IFC-class architectural materials (see sceneMaterials.ts)
 * and reads IFC bounding boxes both for camera framing and for positioning
 * the table/workstation overlays. Overlay values come from the smart plug
 * allocated to each station (or to each of its four instruments when the
 * station is split); unallocated stations are grey. Clicking a station
 * opens it in the sidebar's station panel, which shows its readings and
 * switches its plugs. The "DSL Lab" label by the VLC room, and the "VLC
 * Room" label in it, open the labels of that area's devices, each on a plug
 * of its own (areaLayer.ts); clicking one opens it in the same panel. The
 * room's desk equipment and power cables follow its power chain.
 *
 * The "Labels" dropdown in the top-right corner of the 3D view limits the
 * labels to stations and area devices in chosen states (remembered per
 * browser), and the
 * sidebar's "Power status" legend edits the shared in-use threshold and
 * colours (statusSettings.ts).
 *
 * Page is lazy-mounted the first time /twin is visited and left in
 * the DOM afterwards, so switching tabs doesn't rebuild the WebGL
 * scene.
 */

import * as OBC from "@thatopen/components";
import * as THREE from "three";

import {
  COMPONENTS,
  STATION_COUNT,
  AREAS,
  allAreaStates,
  stationStates,
  type WorkstationStatus,
} from "../data/workstations";
import { mountAreaLayer, type AreaLayer } from "../areaLayer";
import { onPlugs, saveStatusSettings } from "../plugsClient";
import { applyArchitecturalStyling } from "../sceneMaterials";
import {
  mountStationLayer,
  stationPlugStatuses,
  type LabelFilter,
  type StationLayer,
} from "../stationLayer";
import { mountStationPanel } from "../stationPanel";
import {
  DEFAULT_STATUS_SETTINGS,
  STATUSES,
  STATUS_LABELS,
  statusSettings,
} from "../statusSettings";
import { bootViewer, loadIfc } from "../viewer";
import { onVlc, vlcSummary, vlcUnreachable } from "../vlcClient";
import { addVlcRoomToLab } from "../vlcRoomInLab";

/** States of a plug that is reporting, grouped under "Online plugs". */
const ONLINE: readonly WorkstationStatus[] = ["on", "idle", "off"];
const FILTER_KEY = "twin.labelFilter";

let mounted = false;

export async function mountTwinPage(root: HTMLElement): Promise<void> {
  if (mounted) return;
  mounted = true;

  const filterRow = (status: WorkstationStatus, label = STATUS_LABELS[status]) => `
    <label class="label-filter-row">
      <input type="checkbox" data-status="${status}">
      <span class="station-legend-swatch status-${status}" aria-hidden="true"></span>
      <span>${label}</span>
      <span class="label-filter-count" data-count="${status}">—</span>
    </label>`;

  root.classList.add("page-twin");
  root.innerHTML = `
    <div id="viewer">
      <div class="label-filter">
        <button class="label-filter-toggle" type="button" aria-expanded="false"
                aria-controls="label-filter-menu">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8Z" />
            <circle cx="8" cy="8" r="2" />
          </svg>
          <span>Labels</span>
          <span class="label-filter-summary">All</span>
          <svg class="label-filter-chevron" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M2.5 4.25 6 7.75l3.5-3.5" />
          </svg>
        </button>
        <div class="label-filter-menu" id="label-filter-menu" role="group"
             aria-label="Label visibility" hidden>
          <div class="station-legend-title">Label visibility</div>
          <label class="label-filter-row">
            <input type="checkbox" data-group="online">
            <span class="label-filter-online-dot" aria-hidden="true"></span>
            <span>Online plugs</span>
            <span class="label-filter-count" data-count="online">—</span>
          </label>
          <div class="label-filter-children">
            ${ONLINE.map((status) => filterRow(status)).join("")}
          </div>
          ${filterRow("offline", "Offline plugs")}
          ${filterRow("none")}
          <label class="label-filter-row label-filter-showall">
            <input type="checkbox" data-action="show-all">
            <span>Show every matching station without opening its table</span>
          </label>
        </div>
      </div>
    </div>
    <aside id="twin-info">
      <header>
        <div>
          <div class="page-sub">Model</div>
          <h2 class="twin-title">Electronics lab · main hall</h2>
        </div>
      </header>
      <section class="info-block" id="twin-station" aria-label="Selected workstation"></section>
      <section class="info-block" aria-label="VLC room">
        <div class="station-legend-title">VLC room · north-east pocket</div>
        <div class="muted" id="twin-vlc">Waiting for the Pi…</div>
        <div class="twin-vlc-links">
          <a class="btn" href="#/room">Room in 3D</a>
          <a class="btn" href="#/sensing">Sensing &amp; LEDs</a>
        </div>
      </section>
      <section class="info-block station-legend" aria-label="Workstation power status legend">
        <div class="station-legend-head">
          <div class="station-legend-title">Power status</div>
          <button class="link-btn" type="button" data-action="edit-legend"
                  aria-expanded="false">Edit</button>
        </div>
        <div class="station-legend-rows"></div>
        <form class="legend-editor" hidden>
          <label class="legend-editor-threshold">
            <span>In use above</span>
            <input type="number" name="threshold" min="0" max="10000" step="0.5" required>
            <span>W</span>
          </label>
          ${STATUSES.map((status) => `
            <label class="legend-editor-row">
              <input type="color" name="${status}">
              <span>${STATUS_LABELS[status]}</span>
            </label>`).join("")}
          <p class="legend-editor-note">Changes apply to every screen showing the twin.</p>
          <p class="legend-editor-error" role="alert" hidden></p>
          <div class="legend-editor-actions">
            <button class="btn btn-primary" type="submit">Save</button>
            <button class="btn" type="button" data-action="cancel-legend">Cancel</button>
            <button class="link-btn" type="button" data-action="reset-legend">Reset to defaults</button>
          </div>
        </form>
        <div class="station-legend-split">
          <span class="workstation-node-parts" aria-hidden="true">
            ${COMPONENTS.map((c) => `<span class="workstation-node-part status-none">${c.short[0]}</span>`).join("")}
          </span>
          <span>Split station: one dot per instrument
            (${COMPONENTS.map((c) => c.label.toLowerCase()).join(", ")})</span>
        </div>
      </section>
      <section class="info-block">
        <div class="info-row"><span class="info-key">Source</span><span class="info-val"><code>model/electronicslab.ifc</code></span></div>
        <div class="info-row"><span class="info-key">Loaded via</span><span class="info-val">Fragments (pre-converted)</span></div>
        <div class="info-row"><span class="info-key">Workstations</span><span class="info-val">${STATION_COUNT}</span></div>
        <div class="info-row"><span class="info-key">With a plug</span><span class="info-val" id="twin-allocated">—</span></div>
      </section>
      <section class="info-block">
        <div class="info-note">
          Each station shows the live reading of the smart plug allocated
          to it. Click a station to switch it, change its plug, or split it
          so each instrument has its own plug.
        </div>
      </section>
    </aside>
  `;

  let layer: StationLayer | null = null;
  let areas: AreaLayer[] = [];
  // A station or area device id; each layer highlights it if it is one of
  // its own and clears its highlight otherwise.
  let selected: string | null = null;
  const highlight = (id: string | null) => {
    layer?.select(id);
    for (const area of areas) area.select(id);
  };
  const panel = mountStationPanel(
    root.querySelector<HTMLElement>("#twin-station")!,
    (id) => {
      selected = id;
      highlight(id);
    },
  );
  const selectFromModel = (id: string) => {
    selected = id;
    highlight(id);
    panel.show(id);
  };

  const legend = mountLegend(root.querySelector<HTMLElement>(".station-legend")!);
  const filterBox = mountLabelFilter(
    root.querySelector<HTMLElement>(".label-filter")!,
    (filter) => {
      layer?.setFilter(filter);
      for (const area of areas) area.setFilter(filter);
    },
  );

  const vlcLine = root.querySelector<HTMLElement>("#twin-vlc")!;
  onVlc((s) => {
    if (!s || vlcUnreachable()) {
      vlcLine.textContent = "The Pi is not answering.";
      return;
    }
    const v = vlcSummary(s);
    vlcLine.textContent = [
      `${v.receiversLive}/${v.receiversExpected} wall receivers`,
      !v.ceilingLive ? "ceiling ESP not reporting" : v.ledHz !== null ? `LEDs at ${v.ledHz} Hz` : "LEDs at mixed frequencies",
      v.temperatureC !== null ? `${v.temperatureC.toFixed(1)} °C` : null,
      v.position ? `person at ${v.position}` : null,
    ].filter(Boolean).join(" · ");
  });

  const allocated = root.querySelector<HTMLElement>("#twin-allocated")!;
  onPlugs((s) => {
    const states = stationStates(s);
    allocated.textContent = `${states.filter((st) => st.plugCount > 0).length} of ${STATION_COUNT}`;
    filterBox.count([...states.map(stationPlugStatuses), ...allAreaStates(s).map((d) => [d.status])]);
    legend.refresh();
  });

  const viewerEl = root.querySelector<HTMLElement>("#viewer");
  if (!viewerEl) throw new Error("#viewer not found in twin page");

  const handles = await bootViewer(viewerEl);
  const loaded = await loadIfc(handles);
  if (loaded) {
    const fragments = handles.components.get(OBC.FragmentsManager);
    await applyArchitecturalStyling(loaded.model, fragments.core);
    // The VLC room in the north-east pocket (room and desk, no sensing
    // hardware), and the device labels of it and the DSL Lab beside it.
    const zoom = zoomToTableOnPhones(handles.world.camera.controls);
    const vlcArea = await addVlcRoomToLab(handles.scene, loaded.model);
    onPlugs(vlcArea.update);
    areas = AREAS.map((area) => mountAreaLayer(
      { overlayGroup: handles.overlayGroup, onOpen: zoom, onSelect: selectFromModel },
      area.id,
      vlcArea.anchors[area.id],
    ));
    for (const area of areas) area.setFilter(filterBox.filter());
    // Attach table summaries and IFC-positioned workstation labels after
    // the model geometry is styled.
    layer = await mountStationLayer(
      {
        overlayGroup: handles.overlayGroup,
        fragments: fragments.core,
        onSelect: selectFromModel,
        onTableOpen: zoom,
      },
      loaded.model,
    );
    layer?.setFilter(filterBox.filter());
    // A station or device picked from the panel while the model was loading.
    if (selected) highlight(selected);
  }
}

/** On a phone the whole lab fits in a few hundred pixels, so a table's six
 * station labels land on top of each other. Opening a table there zooms
 * the camera onto it, and closing it returns to the earlier view. Larger
 * screens keep their view. */
function zoomToTableOnPhones(
  controls: OBC.SimpleCamera["controls"],
): (box: THREE.Box3 | null) => void {
  const phone = window.matchMedia("(max-width: 700px)");
  let before: { position: THREE.Vector3; target: THREE.Vector3 } | null = null;
  return (box) => {
    if (box && phone.matches) {
      before ??= {
        position: controls.getPosition(new THREE.Vector3()),
        target: controls.getTarget(new THREE.Vector3()),
      };
      // Room around the table for the labels on its edges.
      void controls.fitToBox(box.clone().expandByVector(new THREE.Vector3(0.5, 0, 0.5)), true);
    } else if (!box && before) {
      const { position: p, target: t } = before;
      before = null;
      void controls.setLookAt(p.x, p.y, p.z, t.x, t.y, t.z, true);
    }
  };
}

// ---------------------------------------------------------------------
// Power status legend and its editor
// ---------------------------------------------------------------------

function mountLegend(section: HTMLElement): { refresh(): void } {
  const rows = section.querySelector<HTMLElement>(".station-legend-rows")!;
  const form = section.querySelector<HTMLFormElement>(".legend-editor")!;
  const edit = section.querySelector<HTMLButtonElement>("[data-action='edit-legend']")!;
  const error = form.querySelector<HTMLElement>(".legend-editor-error")!;
  const threshold = form.querySelector<HTMLInputElement>("input[name='threshold']")!;
  const colourInput = (status: WorkstationStatus) =>
    form.querySelector<HTMLInputElement>(`input[name='${status}']`)!;
  let shownKey = "";

  const ranges = (w: number): Record<WorkstationStatus, string> => ({
    none: "No data",
    offline: "Not reporting",
    idle: `0&ndash;${formatW(w)} W`,
    on: `&gt; ${formatW(w)} W`,
    off: "Plug off",
  });

  const refresh = () => {
    const s = statusSettings();
    const key = JSON.stringify(s);
    if (key === shownKey) return;
    shownKey = key;
    const range = ranges(s.in_use_above_w);
    rows.innerHTML = STATUSES.map((status) => `
      <div class="station-legend-row">
        <span class="station-legend-swatch status-${status}"></span>
        <span>${STATUS_LABELS[status]}</span>
        <span>${range[status]}</span>
      </div>`).join("");
  };

  const fill = (s: { in_use_above_w: number; colours: Record<WorkstationStatus, string> }) => {
    threshold.value = String(s.in_use_above_w);
    for (const status of STATUSES) colourInput(status).value = s.colours[status];
  };

  const setEditing = (editing: boolean) => {
    form.hidden = !editing;
    edit.hidden = editing;
    edit.setAttribute("aria-expanded", String(editing));
    error.hidden = true;
    if (editing) {
      fill(statusSettings());
      threshold.focus();
    }
  };

  const save = async (update: Parameters<typeof saveStatusSettings>[0]) => {
    const buttons = form.querySelectorAll<HTMLButtonElement>("button");
    buttons.forEach((b) => (b.disabled = true));
    try {
      await saveStatusSettings(update);
      setEditing(false);
      refresh();
    } catch (err) {
      error.textContent = `Could not save: ${(err as Error).message}`;
      error.hidden = false;
    } finally {
      buttons.forEach((b) => (b.disabled = false));
    }
  };

  edit.addEventListener("click", () => setEditing(true));
  form.addEventListener("click", (e) => {
    const action = (e.target as HTMLElement).closest<HTMLElement>("[data-action]")?.dataset.action;
    if (action === "cancel-legend") setEditing(false);
    if (action === "reset-legend") fill(DEFAULT_STATUS_SETTINGS);
  });
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const colours = Object.fromEntries(
      STATUSES.map((status) => [status, colourInput(status).value]),
    ) as Record<WorkstationStatus, string>;
    void save({ in_use_above_w: Number(threshold.value), colours });
  });
  form.addEventListener("keydown", (e) => {
    if (e.key === "Escape") setEditing(false);
  });

  refresh();
  return { refresh };
}

function formatW(w: number): string {
  return Number.isInteger(w) ? String(w) : w.toFixed(1);
}

// ---------------------------------------------------------------------
// Label visibility
// ---------------------------------------------------------------------

function mountLabelFilter(
  section: HTMLElement,
  onChange: (filter: LabelFilter) => void,
): { filter(): LabelFilter; count(stations: WorkstationStatus[][]): void } {
  const boxes = new Map(STATUSES.map((status) => [
    status, section.querySelector<HTMLInputElement>(`input[data-status='${status}']`)!,
  ]));
  const online = section.querySelector<HTMLInputElement>("input[data-group='online']")!;
  const showAll = section.querySelector<HTMLInputElement>("input[data-action='show-all']")!;
  const toggle = section.querySelector<HTMLButtonElement>(".label-filter-toggle")!;
  const menu = section.querySelector<HTMLElement>(".label-filter-menu")!;
  const summary = section.querySelector<HTMLElement>(".label-filter-summary")!;

  const setOpen = (open: boolean) => {
    menu.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    section.classList.toggle("open", open);
  };
  toggle.addEventListener("click", () => setOpen(!section.classList.contains("open")));
  // Close on a click anywhere else (capture phase: the 3D labels stop
  // their clicks from bubbling), or on Escape.
  document.addEventListener("pointerdown", (e) => {
    if (!menu.hidden && !section.contains(e.target as Node)) setOpen(false);
  }, true);
  section.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !menu.hidden) {
      setOpen(false);
      toggle.focus();
    }
  });
  // Keep clicks, drags and scrolls here from moving the 3D camera.
  for (const eventName of ["pointerdown", "pointerup", "dblclick", "wheel"]) {
    section.addEventListener(eventName, (event) => event.stopPropagation());
  }

  const saved = loadFilter();
  for (const [status, box] of boxes) box.checked = saved.statuses.has(status);
  showAll.checked = saved.showAll;

  const filter = (): LabelFilter => ({
    statuses: new Set(STATUSES.filter((status) => boxes.get(status)!.checked)),
    showAll: showAll.checked,
  });

  const syncGroup = () => {
    const on = ONLINE.filter((status) => boxes.get(status)!.checked).length;
    online.checked = on === ONLINE.length;
    online.indeterminate = on > 0 && on < ONLINE.length;
    // Button summary, e.g. "All", "Offline, No plug" or "3 of 5".
    const shown = STATUSES.filter((status) => boxes.get(status)!.checked);
    summary.textContent = shown.length === STATUSES.length ? "All"
      : !shown.length ? "None"
        : shown.length <= 2 ? shown.map((status) => STATUS_LABELS[status]).join(", ")
          : `${shown.length} of ${STATUSES.length}`;
    section.classList.toggle("filtered", shown.length < STATUSES.length);
  };

  const changed = () => {
    syncGroup();
    const f = filter();
    try {
      localStorage.setItem(FILTER_KEY, JSON.stringify({ statuses: [...f.statuses], showAll: f.showAll }));
    } catch {
      // Private mode or blocked storage: the filter just is not remembered.
    }
    onChange(f);
  };

  online.addEventListener("change", () => {
    for (const status of ONLINE) boxes.get(status)!.checked = online.checked;
    changed();
  });
  for (const box of boxes.values()) box.addEventListener("change", changed);
  showAll.addEventListener("change", changed);
  syncGroup();

  return {
    filter,
    /** Stations and area devices with a plug in each state (a split
     * station counts once per state its instrument plugs are in). */
    count(stations) {
      const n = (pred: (statuses: WorkstationStatus[]) => boolean) =>
        String(stations.filter(pred).length);
      for (const status of STATUSES) {
        section.querySelector(`[data-count='${status}']`)!.textContent =
          n((statuses) => statuses.includes(status));
      }
      section.querySelector("[data-count='online']")!.textContent =
        n((statuses) => statuses.some((s) => ONLINE.includes(s)));
    },
  };
}

function loadFilter(): LabelFilter {
  try {
    const raw = JSON.parse(localStorage.getItem(FILTER_KEY) ?? "null");
    if (raw && Array.isArray(raw.statuses)) {
      return {
        statuses: new Set(STATUSES.filter((s) => raw.statuses.includes(s))),
        showAll: raw.showAll === true,
      };
    }
  } catch {
    // Unreadable or blocked storage: start with every label shown.
  }
  return { statuses: new Set(STATUSES), showAll: false };
}
