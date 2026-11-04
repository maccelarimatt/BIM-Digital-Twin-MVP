/**
 * Interactive table/workstation overlays for the Digital Twin page.
 *
 * The IFC contains 15 IfcFurniture tables and 90 IfcElectricAppliance
 * workstation assemblies. Each table summary is positioned over its table.
 * Clicking it reveals six compact labels, each centred over the bounding box
 * of the corresponding appliance rather than inside a dropdown panel. The
 * appliance geometry itself uses the same status colour as its label.
 *
 * Status comes from the smart plug allocated to each station and updates
 * on every plug poll. Stations with no plug allocated are grey. A station
 * split into its four instruments shows one dot per instrument; the IFC
 * models each station as a single appliance, so its geometry takes the
 * most urgent instrument status. Clicking a station label selects it, which
 * opens it in the twin's station panel (stationPanel.ts).
 *
 * A label filter (the twin's "Label visibility" box) limits the labels to
 * stations in chosen states; tables with no such station are hidden. With
 * `showAll`, matching station labels show without opening their table.
 * Colours come from the shared, customisable status settings.
 */

import * as THREE from "three";
import type * as FRAGS from "@thatopen/fragments";

import { CSS2DObject } from "three/examples/jsm/renderers/CSS2DRenderer.js";

import {
  COMPONENTS,
  STATION_COUNT,
  TABLE_COUNT,
  WORKSTATIONS,
  WORKSTATIONS_PER_TABLE,
  formatWatts,
  overallStatus,
  stationStates,
  type StationState,
  type Workstation,
  type WorkstationStatus,
} from "./data/workstations";
import { filterItemIdsByName } from "./ifcItems";
import { onPlugs } from "./plugsClient";
import { STATUSES, statusColour } from "./statusSettings";

const BENCH_CATEGORY_PATTERNS: RegExp[] = [
  /IfcFurniture/i,
  /IfcBuildingElementProxy/i,
];
const WORKSTATION_CATEGORY_PATTERN = /IfcElectricAppliance/i;

/** World-space height above the table and device bounding boxes. */
const TABLE_LABEL_HEIGHT = 0.85;
const WORKSTATION_LABEL_HEIGHT = 0.18;

interface BoxedItem {
  id: number;
  box: THREE.Box3;
}

interface WorkstationMarker {
  workstation: Workstation;
  /** IFC item id of the appliance geometry. */
  itemId: number;
  object: CSS2DObject;
  element: HTMLElement;
}

interface TableOverlay {
  /** World-space bounds of the table. */
  box: THREE.Box3;
  label: HTMLElement;
  button: HTMLButtonElement;
  anchor: THREE.Mesh;
  anchorMaterial: THREE.MeshBasicMaterial;
  markers: WorkstationMarker[];
}

export interface LabelFilter {
  /** Stations shown: those with a plug (or, when split, an instrument
   * plug) in one of these states. */
  statuses: ReadonlySet<WorkstationStatus>;
  /** Show matching station labels without opening their table. */
  showAll: boolean;
}

/** The states a station's plugs are in, for the label filter. */
export function stationPlugStatuses(state: StationState): WorkstationStatus[] {
  if (!state.split) return [state.status];
  const fed = state.components.filter((c) => c.topic);
  return fed.length ? fed.map((c) => c.status) : ["none"];
}

export interface StationLayerHost {
  overlayGroup: THREE.Group;
  fragments: FRAGS.FragmentsModels;
  /** Called when the user clicks a station label. */
  onSelect?: (stationId: string) => void;
  /** Called with a table's bounds when it is opened, and null when the
   * open table is closed. */
  onTableOpen?: (box: THREE.Box3 | null) => void;
}

export interface StationLayer {
  /** Highlight a station and open its table, or clear the highlight. */
  select(stationId: string | null): void;
  /** Limit which table and station labels are shown. */
  setFilter(filter: LabelFilter): void;
}

// ---------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------

export async function mountStationLayer(
  host: StationLayerHost,
  model: FRAGS.FragmentsModel,
): Promise<StationLayer | null> {
  const [benchItems, workstationItems] = await Promise.all([
    discoverCategoryBoxes(
      model,
      BENCH_CATEGORY_PATTERNS,
      TABLE_COUNT,
      "tables",
      /^Workbench:/i,
    ),
    discoverCategoryBoxes(
      model,
      [WORKSTATION_CATEGORY_PATTERN],
      STATION_COUNT,
      "workstations",
      /^Station_/i,
    ),
  ]);

  if (benchItems.length === 0 || workstationItems.length === 0) {
    console.warn(
      "stationLayer: table or workstation geometry is missing; " +
        "skipping station overlays.",
    );
    return null;
  }

  const sortedTables = spatialSort(benchItems, 1);
  const stationBoxesByTable = assignStationsToTables(
    sortedTables,
    workstationItems,
  );
  const workstationGroups = chunkWorkstations(WORKSTATIONS);
  const n = Math.min(sortedTables.length, workstationGroups.length);

  console.info(
    `stationLayer: matched ${n} tables and ${workstationItems.length} ` +
      "IFC workstation assemblies to the station catalogue",
  );

  const overlays: TableOverlay[] = [];
  let expandedOverlay: TableOverlay | null = null;
  let selectedMarker: WorkstationMarker | null = null;
  let states = new Map<string, StationState>();
  let filter: LabelFilter = { statuses: new Set(STATUSES), showAll: false };

  const matches = (marker: WorkstationMarker) => {
    const state = states.get(marker.workstation.id);
    return state
      ? stationPlugStatuses(state).some((s) => filter.statuses.has(s))
      : filter.statuses.has("none");
  };

  // The selected station always stays visible, even when filtered out.
  const applyVisibility = () => {
    for (const overlay of overlays) {
      let anyShown = false;
      for (const marker of overlay.markers) {
        const match = matches(marker);
        const visible = marker === selectedMarker
          || (match && (filter.showAll || overlay === expandedOverlay));
        marker.object.visible = visible;
        marker.element.hidden = !visible;
        anyShown ||= match || marker === selectedMarker;
      }
      overlay.anchor.visible = anyShown;
      overlay.label.hidden = !anyShown;
    }
  };

  const expand = (overlay: TableOverlay | null) => {
    if (expandedOverlay && expandedOverlay !== overlay) setTableExpanded(expandedOverlay, false);
    if (overlay) setTableExpanded(overlay, true);
    const changed = overlay !== expandedOverlay;
    expandedOverlay = overlay;
    applyVisibility();
    if (changed) host.onTableOpen?.(overlay?.box ?? null);
  };

  const select = (stationId: string | null) => {
    selectedMarker?.element.classList.remove("selected");
    selectedMarker = null;
    for (const overlay of overlays) {
      const marker = overlay.markers.find((m) => m.workstation.id === stationId);
      if (!marker) continue;
      marker.element.classList.add("selected");
      selectedMarker = marker;
      expand(overlay);
    }
    applyVisibility();
  };

  for (let i = 0; i < n; i++) {
    const overlay = addTableOverlay(
      host,
      sortedTables[i],
      stationBoxesByTable[i] ?? [],
      workstationGroups[i],
      i,
    );

    overlay.button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();

      expand(overlay.label.classList.contains("expanded") ? null : overlay);
    });
    for (const marker of overlay.markers) {
      marker.element.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        select(marker.workstation.id);
        host.onSelect?.(marker.workstation.id);
      });
    }
    overlays.push(overlay);
  }

  const painter = new GeometryPainter(host.fragments, model);
  onPlugs((status) => {
    states = new Map(stationStates(status).map((s) => [s.station.id, s]));
    for (const overlay of overlays) updateTableOverlay(overlay, states);
    painter.paint(overlays.flatMap((o) => o.markers), states);
    applyVisibility();
  });
  return {
    select,
    setFilter(next) {
      filter = next;
      applyVisibility();
    },
  };
}

function chunkWorkstations(
  workstations: readonly Workstation[],
): Workstation[][] {
  const groups: Workstation[][] = [];
  for (let i = 0; i < workstations.length; i += WORKSTATIONS_PER_TABLE) {
    groups.push(workstations.slice(i, i + WORKSTATIONS_PER_TABLE));
  }
  return groups;
}

// ---------------------------------------------------------------------
// IFC geometry discovery and spatial matching
// ---------------------------------------------------------------------

async function discoverCategoryBoxes(
  model: FRAGS.FragmentsModel,
  patterns: RegExp[],
  minimumItems: number,
  label: string,
  namePattern?: RegExp,
): Promise<BoxedItem[]> {
  for (const pattern of patterns) {
    let byCategory: Record<string, number[]>;
    try {
      byCategory = await model.getItemsOfCategories([pattern]);
    } catch (err) {
      console.warn(`stationLayer: getItemsOfCategories(${pattern}) failed`, err);
      continue;
    }

    const categoryIds = [...new Set(Object.values(byCategory).flat())];
    const ids = namePattern
      ? await filterItemIdsByName(model, categoryIds, namePattern)
      : categoryIds;
    if (ids.length < minimumItems) continue;
    const key = Object.keys(byCategory)[0];
    console.info(
      `stationLayer: using category "${key}" (${ids.length} matched items) for ${label}`,
    );
    return await boxesForItems(model, ids);
  }
  return [];
}

async function boxesForItems(
  model: FRAGS.FragmentsModel,
  ids: number[],
): Promise<BoxedItem[]> {
  const items = await Promise.all(ids.map(async (id): Promise<BoxedItem | null> => {
    try {
      const box = await model.getMergedBox([id]);
      return box.isEmpty() ? null : { id, box };
    } catch {
      return null;
    }
  }));
  return items.filter((item): item is BoxedItem => item !== null);
}

/** Sort items the way a person reads the room: rows in Z, then X. */
function spatialSort(items: BoxedItem[], rowTolerance: number): BoxedItem[] {
  const rows: { z: number; items: { item: BoxedItem; x: number }[] }[] = [];
  for (const item of items) {
    const centre = item.box.getCenter(new THREE.Vector3());
    let bucket = rows.find((row) => Math.abs(row.z - centre.z) <= rowTolerance);
    if (!bucket) {
      bucket = { z: centre.z, items: [] };
      rows.push(bucket);
    }
    bucket.items.push({ item, x: centre.x });
  }
  rows.sort((a, b) => a.z - b.z);
  for (const row of rows) row.items.sort((a, b) => a.x - b.x);
  return rows.flatMap((row) => row.items.map(({ item }) => item));
}

/**
 * Assign exactly six appliance boxes to each table. Candidate pairs are
 * ranked by horizontal distance to the table bounds; points inside their
 * own table score far ahead of appliances belonging to neighbouring tables.
 */
function assignStationsToTables(
  tables: BoxedItem[],
  stations: BoxedItem[],
): BoxedItem[][] {
  const groups = tables.map((): BoxedItem[] => []);
  const pairs: { tableIndex: number; stationIndex: number; score: number }[] = [];

  for (let tableIndex = 0; tableIndex < tables.length; tableIndex++) {
    for (let stationIndex = 0; stationIndex < stations.length; stationIndex++) {
      pairs.push({
        tableIndex,
        stationIndex,
        score: horizontalDistanceScore(tables[tableIndex].box, stations[stationIndex].box),
      });
    }
  }
  pairs.sort((a, b) => a.score - b.score);

  const assignedStations = new Set<number>();
  for (const pair of pairs) {
    if (assignedStations.has(pair.stationIndex)) continue;
    const group = groups[pair.tableIndex];
    if (group.length >= WORKSTATIONS_PER_TABLE) continue;
    group.push(stations[pair.stationIndex]);
    assignedStations.add(pair.stationIndex);
  }

  for (let i = 0; i < groups.length; i++) {
    // The two sides of a table are about 0.66 m apart, so a tighter row
    // tolerance than the room-level table sort keeps the 3 + 3 layout.
    groups[i] = spatialSort(groups[i], 0.25);
    if (groups[i].length !== WORKSTATIONS_PER_TABLE) {
      console.warn(
        `stationLayer: table ${i + 1} matched ${groups[i].length} ` +
          `workstations; expected ${WORKSTATIONS_PER_TABLE}`,
      );
    }
  }
  return groups;
}

function horizontalDistanceScore(table: THREE.Box3, station: THREE.Box3): number {
  const stationCentre = station.getCenter(new THREE.Vector3());
  const tableCentre = table.getCenter(new THREE.Vector3());
  const dx = Math.max(table.min.x - stationCentre.x, 0, stationCentre.x - table.max.x);
  const dz = Math.max(table.min.z - stationCentre.z, 0, stationCentre.z - table.max.z);
  const outsideDistance = Math.hypot(dx, dz);
  const centreDistance = Math.hypot(
    stationCentre.x - tableCentre.x,
    stationCentre.z - tableCentre.z,
  );
  return outsideDistance * 1000 + centreDistance;
}

/**
 * Tints the IFC appliance items with the same state as their labels.
 * Only stations whose colour changed (a new status, or a customised
 * colour) are repainted, and repaints are queued so two plug polls never
 * interleave their setColor calls.
 */
class GeometryPainter {
  private readonly fragments: FRAGS.FragmentsModels;
  private readonly model: FRAGS.FragmentsModel;
  private readonly painted = new Map<number, string>();
  private queue: Promise<void> = Promise.resolve();

  constructor(fragments: FRAGS.FragmentsModels, model: FRAGS.FragmentsModel) {
    this.fragments = fragments;
    this.model = model;
  }

  paint(markers: WorkstationMarker[], states: Map<string, StationState>): void {
    const changed = new Map<string, number[]>();
    for (const marker of markers) {
      const colour = statusColour(states.get(marker.workstation.id)?.status ?? "none");
      if (this.painted.get(marker.itemId) === colour) continue;
      this.painted.set(marker.itemId, colour);
      changed.set(colour, [...(changed.get(colour) ?? []), marker.itemId]);
    }
    if (changed.size === 0) return;

    this.queue = this.queue.then(async () => {
      await Promise.all([...changed].map(async ([colour, ids]) => {
        try {
          await this.model.setColor(ids, new THREE.Color(colour));
        } catch (err) {
          console.warn(`stationLayer: failed to colour workstations ${colour}`, err);
        }
      }));
      // Flush the worker queue now so the colours are visible immediately and
      // remain attached when Fragments rebuilds a visible LOD.
      await this.fragments.update(true);
    });
  }
}

// ---------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------

function addTableOverlay(
  host: StationLayerHost,
  tableItem: BoxedItem,
  stationItems: BoxedItem[],
  workstations: readonly Workstation[],
  tableIndex: number,
): TableOverlay {
  const tableCentre = tableItem.box.getCenter(new THREE.Vector3());
  const tableNumber = String(tableIndex + 1).padStart(2, "0");

  const anchorMaterial = new THREE.MeshBasicMaterial({
    color: statusColour("none"),
    depthTest: false,
    transparent: true,
    opacity: 0.9,
  });
  const anchor = new THREE.Mesh(new THREE.SphereGeometry(0.03, 8, 6), anchorMaterial);
  anchor.position.set(
    tableCentre.x,
    tableItem.box.max.y + TABLE_LABEL_HEIGHT,
    tableCentre.z,
  );
  anchor.renderOrder = 999;
  host.overlayGroup.add(anchor);

  const label = document.createElement("div");
  label.className = "station-node status-none";
  label.innerHTML = `
    <button class="station-node-summary" type="button" aria-expanded="false"
            aria-label="Show the six workstations at Table ${tableNumber}">
      <span class="station-node-dot" aria-hidden="true"></span>
      <span class="station-node-name">Table ${tableNumber}</span>
      <span class="station-node-count">no plugs</span>
      <span class="station-node-power">—</span>
      <svg class="station-node-chevron" viewBox="0 0 12 12" aria-hidden="true">
        <path d="M2.5 4.25 6 7.75l3.5-3.5" />
      </svg>
    </button>
  `;
  for (const eventName of ["pointerdown", "pointerup", "dblclick", "wheel"]) {
    label.addEventListener(eventName, (event) => event.stopPropagation());
  }

  const button = label.querySelector<HTMLButtonElement>(".station-node-summary");
  if (!button) throw new Error("stationLayer: table summary button was not created");
  const labelObject = new CSS2DObject(label);
  labelObject.position.set(0, 0.05, 0);
  anchor.add(labelObject);

  const markerCount = Math.min(stationItems.length, workstations.length);
  const markers: WorkstationMarker[] = [];
  for (let i = 0; i < markerCount; i++) {
    markers.push(addWorkstationMarker(host, stationItems[i], workstations[i]));
  }

  return { box: tableItem.box, label, button, anchor, anchorMaterial, markers };
}

function updateTableOverlay(overlay: TableOverlay, states: Map<string, StationState>): void {
  const list = overlay.markers
    .map((m) => states.get(m.workstation.id))
    .filter((s): s is StationState => s !== undefined);
  const overall = overallStatus(list);
  const count = list.filter((s) => s.status === overall).length;
  const summary = overall === "none" ? "no plugs" : `${count} ${SUMMARY_WORDS[overall]}`;
  const readings = list.filter((s) => s.powerW !== null);
  const total = readings.length ? readings.reduce((sum, s) => sum + (s.powerW ?? 0), 0) : null;

  setStatusClass(overlay.label, overall);
  overlay.label.querySelector(".station-node-count")!.textContent = summary;
  overlay.label.querySelector(".station-node-power")!.textContent = formatWatts(total);
  overlay.anchorMaterial.color.set(statusColour(overall));

  for (const marker of overlay.markers) {
    const state = states.get(marker.workstation.id);
    const watts = state?.powerW ?? null;
    const detail = state?.detail ?? "No plug";
    setStatusClass(marker.element, state?.status ?? "none");
    marker.element.querySelector(".workstation-node-power")!.textContent =
      watts === null ? detail : formatWatts(watts);
    const split = state?.split ?? false;
    marker.element.classList.toggle("split", split);
    marker.element.querySelectorAll<HTMLElement>(".workstation-node-part").forEach((dot, i) => {
      const part = state?.components[i];
      setStatusClass(dot, part?.status ?? "none");
      dot.title = `${COMPONENTS[i].label}: ${part?.detail ?? "No plug"}`;
    });
    const parts = split && state
      ? `: ${state.components.map((c) => `${c.component.label} ${c.detail}`).join(", ")}`
      : "";
    marker.element.setAttribute(
      "aria-label",
      `${marker.workstation.label}, ${detail}${watts === null ? "" : `, ${formatWatts(watts)}`}${parts}. ` +
        "Open in the station panel",
    );
  }
}

export const SUMMARY_WORDS: Record<WorkstationStatus, string> = {
  none: "no plug",
  offline: "offline",
  on: "in use",
  idle: "idle",
  off: "off",
};

export function setStatusClass(element: HTMLElement, status: WorkstationStatus): void {
  for (const s of STATUSES) element.classList.toggle(`status-${s}`, s === status);
}

function addWorkstationMarker(
  host: StationLayerHost,
  stationItem: BoxedItem,
  workstation: Workstation,
): WorkstationMarker {
  const centre = stationItem.box.getCenter(new THREE.Vector3());
  const element = document.createElement("button");
  element.type = "button";
  element.className = "workstation-node status-none";
  element.hidden = true;
  element.setAttribute("aria-label", `${workstation.label}, No plug. Open in the station panel`);
  element.innerHTML = `
    <span class="workstation-node-dot" aria-hidden="true"></span>
    <span class="workstation-node-parts" aria-hidden="true">
      ${COMPONENTS.map((c) => `<span class="workstation-node-part status-none">${c.short[0]}</span>`).join("")}
    </span>
    <span class="workstation-node-name">${compactStationLabel(workstation.label)}</span>
    <span class="workstation-node-power">No plug</span>
  `;
  for (const eventName of ["pointerdown", "pointerup", "dblclick", "wheel"]) {
    element.addEventListener(eventName, (event) => event.stopPropagation());
  }

  const object = new CSS2DObject(element);
  object.name = `${workstation.id}-overlay`;
  object.position.set(
    centre.x,
    stationItem.box.max.y + WORKSTATION_LABEL_HEIGHT,
    centre.z,
  );
  object.visible = false;
  host.overlayGroup.add(object);
  return { workstation, itemId: stationItem.id, object, element };
}

function setTableExpanded(overlay: TableOverlay, expanded: boolean): void {
  overlay.label.classList.toggle("expanded", expanded);
  overlay.button.setAttribute("aria-expanded", String(expanded));
  overlay.button.setAttribute(
    "aria-label",
    `${expanded ? "Hide" : "Show"} the six workstations at ` +
      `${overlay.label.querySelector(".station-node-name")?.textContent ?? "this table"}`,
  );
}

function compactStationLabel(label: string): string {
  return label.replace(/^Station\s+/i, "S");
}
