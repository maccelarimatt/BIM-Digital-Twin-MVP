/**
 * Interactive table/workstation overlays for the Digital Twin page.
 *
 * The IFC contains 15 IfcFurniture tables and 90 IfcElectricAppliance
 * workstation assemblies. Each table summary is positioned over its table.
 * Clicking it reveals six compact labels, each centred over the bounding box
 * of the corresponding appliance rather than inside a dropdown panel. The
 * appliance geometry itself uses the same status colour as its label.
 */

import * as THREE from "three";
import type * as FRAGS from "@thatopen/fragments";

import { CSS2DObject } from "three/examples/jsm/renderers/CSS2DRenderer.js";

import {
  STATION_COUNT,
  TABLE_COUNT,
  WORKSTATIONS,
  WORKSTATIONS_PER_TABLE,
  workstationPowerStatus,
  type Workstation,
  type WorkstationPowerStatus,
} from "./data/workstations";
import { filterItemIdsByName } from "./ifcItems";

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
  object: CSS2DObject;
  element: HTMLElement;
}

interface TableOverlay {
  label: HTMLElement;
  button: HTMLButtonElement;
  markers: WorkstationMarker[];
}

export interface StationLayerHost {
  overlayGroup: THREE.Group;
  fragments: FRAGS.FragmentsModels;
}

// ---------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------

export async function mountStationLayer(
  host: StationLayerHost,
  model: FRAGS.FragmentsModel,
): Promise<void> {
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
    return;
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
      "IFC workstation assemblies to the dummy data",
  );

  await applyWorkstationGeometryColours(
    host.fragments,
    model,
    stationBoxesByTable,
    workstationGroups,
    n,
  );

  let expandedOverlay: TableOverlay | null = null;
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

      if (expandedOverlay && expandedOverlay !== overlay) {
        setTableExpanded(expandedOverlay, false);
      }
      const willExpand = !overlay.label.classList.contains("expanded");
      setTableExpanded(overlay, willExpand);
      expandedOverlay = willExpand ? overlay : null;
    });
  }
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

/** Tint the actual IFC appliance items with the same state as their labels. */
async function applyWorkstationGeometryColours(
  fragments: FRAGS.FragmentsModels,
  model: FRAGS.FragmentsModel,
  stationItemsByTable: BoxedItem[][],
  workstationGroups: readonly (readonly Workstation[])[],
  tableCount: number,
): Promise<void> {
  const idsByStatus: Record<WorkstationPowerStatus, number[]> = {
    idle: [],
    on: [],
    issue: [],
  };

  for (let tableIndex = 0; tableIndex < tableCount; tableIndex++) {
    const stationItems = stationItemsByTable[tableIndex] ?? [];
    const workstations = workstationGroups[tableIndex] ?? [];
    const count = Math.min(stationItems.length, workstations.length);
    for (let stationIndex = 0; stationIndex < count; stationIndex++) {
      const status = workstationPowerStatus(workstations[stationIndex].power_w);
      idsByStatus[status].push(stationItems[stationIndex].id);
    }
  }

  const statuses: WorkstationPowerStatus[] = ["idle", "on", "issue"];
  await Promise.all(statuses.map(async (status) => {
    const ids = idsByStatus[status];
    if (ids.length === 0) return;
    try {
      await model.setColor(ids, new THREE.Color(statusColor(status)));
    } catch (err) {
      console.warn(`stationLayer: failed to colour ${status} workstations`, err);
    }
  }));

  // Flush the worker queue now so the colours are visible immediately and
  // remain attached when Fragments rebuilds a visible LOD.
  await fragments.update(true);
  console.info(
    "stationLayer: coloured IFC workstations " +
      `(${idsByStatus.idle.length} idle, ${idsByStatus.on.length} on, ` +
      `${idsByStatus.issue.length} issue)`,
  );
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
  const totalPower = workstations.reduce((sum, ws) => sum + ws.power_w, 0);
  const statuses = workstations.map((ws) => workstationPowerStatus(ws.power_w));
  const issueCount = statuses.filter((status) => status === "issue").length;
  const onCount = statuses.filter((status) => status === "on").length;
  const overallStatus: WorkstationPowerStatus = issueCount > 0
    ? "issue"
    : onCount > 0 ? "on" : "idle";
  const statusSummary = issueCount > 0
    ? `${issueCount} issue`
    : onCount > 0 ? `${onCount} on` : "all idle";

  const anchor = new THREE.Mesh(
    new THREE.SphereGeometry(0.03, 8, 6),
    new THREE.MeshBasicMaterial({
      color: statusColor(overallStatus),
      depthTest: false,
      transparent: true,
      opacity: 0.9,
    }),
  );
  anchor.position.set(
    tableCentre.x,
    tableItem.box.max.y + TABLE_LABEL_HEIGHT,
    tableCentre.z,
  );
  anchor.renderOrder = 999;
  host.overlayGroup.add(anchor);

  const label = document.createElement("div");
  label.className = `station-node status-${overallStatus}`;
  label.innerHTML = `
    <button class="station-node-summary" type="button" aria-expanded="false"
            aria-label="Show the six workstations at Table ${tableNumber}">
      <span class="station-node-dot" aria-hidden="true"></span>
      <span class="station-node-name">Table ${tableNumber}</span>
      <span class="station-node-count">${statusSummary}</span>
      <span class="station-node-power">${formatPower(totalPower)}</span>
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

  return { label, button, markers };
}

function addWorkstationMarker(
  host: StationLayerHost,
  stationItem: BoxedItem,
  workstation: Workstation,
): WorkstationMarker {
  const status = workstationPowerStatus(workstation.power_w);
  const centre = stationItem.box.getCenter(new THREE.Vector3());
  const element = document.createElement("div");
  element.className = `workstation-node status-${status}`;
  element.hidden = true;
  element.setAttribute(
    "aria-label",
    `${workstation.label}, ${status}, ${workstation.power_w} watts`,
  );
  element.innerHTML = `
    <span class="workstation-node-dot" aria-hidden="true"></span>
    <span class="workstation-node-name">${compactStationLabel(workstation.label)}</span>
    <span class="workstation-node-power">${workstation.power_w}W</span>
  `;

  const object = new CSS2DObject(element);
  object.name = `${workstation.id}-overlay`;
  object.position.set(
    centre.x,
    stationItem.box.max.y + WORKSTATION_LABEL_HEIGHT,
    centre.z,
  );
  object.visible = false;
  host.overlayGroup.add(object);
  return { object, element };
}

function setTableExpanded(overlay: TableOverlay, expanded: boolean): void {
  overlay.label.classList.toggle("expanded", expanded);
  overlay.button.setAttribute("aria-expanded", String(expanded));
  overlay.button.setAttribute(
    "aria-label",
    `${expanded ? "Hide" : "Show"} the six workstations at ` +
      `${overlay.label.querySelector(".station-node-name")?.textContent ?? "this table"}`,
  );
  for (const marker of overlay.markers) {
    marker.object.visible = expanded;
    marker.element.hidden = !expanded;
  }
}

function statusColor(status: WorkstationPowerStatus): number {
  if (status === "idle") return 0x22c55e;
  if (status === "on") return 0xfacc15;
  return 0xef4444;
}

function formatPower(watts: number): string {
  if (watts < 1000) return `${watts} W`;
  return `${(watts / 1000).toFixed(2)} kW`;
}

function compactStationLabel(label: string): string {
  return label.replace(/^Station\s+/i, "S");
}
