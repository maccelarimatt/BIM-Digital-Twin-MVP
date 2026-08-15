/**
 * Station overlay layer for the Digital Twin page.
 *
 * The IFC ships as authored, so any equipment / props visible on the
 * benches come from the source model itself. This module does one
 * thing on top: place a compact live-style label above each bench
 * showing the station id and its current power draw, coloured by
 * whether the station is active or idle. This is the direct
 * replacement of the old load_fridge / load_geyser marker system.
 *
 * The labels are matched to the 90 dummy workstation records in
 * data/workstations.ts. Steps:
 *
 *   1. Discover each workbench in the loaded IFC by querying for
 *      IfcFurniture items, falling back to IfcBuildingElementProxy.
 *   2. Sort them spatially into row-major order so labels track the
 *      way a human reads the room.
 *   3. Zip that ordered list with the 90 workstation records and
 *      attach one CSS2D label per bench.
 */

import * as THREE from "three";
import type * as FRAGS from "@thatopen/fragments";

import { CSS2DObject } from "three/examples/jsm/renderers/CSS2DRenderer.js";

import { WORKSTATIONS, type Workstation } from "./data/workstations";

const BENCH_CATEGORY_PATTERNS: RegExp[] = [
  /IfcFurniture/i,
  /IfcBuildingElementProxy/i,
];

/** Height above the bench top where the label anchor sits. */
const LABEL_ANCHOR_HEIGHT = 0.85;

// ---------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------

export interface StationLayerHost {
  overlayGroup: THREE.Group;
}

export async function mountStationLayer(
  host: StationLayerHost,
  model: FRAGS.FragmentsModel,
): Promise<void> {
  const boxes = await discoverBenchBoxes(model);
  if (boxes.length === 0) {
    console.warn(
      "stationLayer: no candidate workbench meshes found in the IFC. " +
        "Skipping station overlays.",
    );
    return;
  }
  const sorted = spatialSort(boxes);
  const n = Math.min(sorted.length, WORKSTATIONS.length);
  console.info(
    `stationLayer: matched ${n} bench mesh(es) to workstation records ` +
      `(IFC had ${sorted.length}, dummy data has ${WORKSTATIONS.length})`,
  );

  for (let i = 0; i < n; i++) {
    addStationLabel(host, sorted[i], WORKSTATIONS[i]);
  }
}

// ---------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------

async function discoverBenchBoxes(model: FRAGS.FragmentsModel): Promise<THREE.Box3[]> {
  for (const pattern of BENCH_CATEGORY_PATTERNS) {
    let byCategory: Record<string, number[]>;
    try {
      byCategory = await model.getItemsOfCategories([pattern]);
    } catch (err) {
      console.warn(`stationLayer: getItemsOfCategories(${pattern}) failed`, err);
      continue;
    }
    const ids = Object.values(byCategory).flat();
    if (ids.length < 5) continue;
    const key = Object.keys(byCategory)[0];
    console.info(
      `stationLayer: using category "${key}" (${ids.length} items) as benches`,
    );
    return await mergedBoxesFor(model, ids);
  }
  return [];
}

async function mergedBoxesFor(
  model: FRAGS.FragmentsModel, ids: number[],
): Promise<THREE.Box3[]> {
  const boxes: THREE.Box3[] = [];
  for (const id of ids) {
    try {
      const box = await model.getMergedBox([id]);
      if (!box.isEmpty()) boxes.push(box);
    } catch {
      // ignore individual failures
    }
  }
  return boxes;
}

/** Sort boxes so we walk them the way a human reads the room. */
function spatialSort(boxes: THREE.Box3[]): THREE.Box3[] {
  const ROW_TOLERANCE = 1.0;
  const rows: { z: number; items: { box: THREE.Box3; x: number }[] }[] = [];
  for (const box of boxes) {
    const c = box.getCenter(new THREE.Vector3());
    let bucket = rows.find((r) => Math.abs(r.z - c.z) <= ROW_TOLERANCE);
    if (!bucket) {
      bucket = { z: c.z, items: [] };
      rows.push(bucket);
    }
    bucket.items.push({ box, x: c.x });
  }
  rows.sort((a, b) => a.z - b.z);
  for (const r of rows) r.items.sort((a, b) => a.x - b.x);
  return rows.flatMap((r) => r.items.map((i) => i.box));
}

// ---------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------

function addStationLabel(
  host: StationLayerHost, bbox: THREE.Box3, ws: Workstation,
): void {
  const centre = bbox.getCenter(new THREE.Vector3());
  const topY = bbox.max.y;

  // Small floating sphere as the label anchor. The CSS2DObject
  // needs a THREE.Object3D to hang off, and the sphere is a useful
  // visual fallback if the CSS2D layer is ever disabled.
  const anchorGeo = new THREE.SphereGeometry(0.03, 8, 6);
  const anchorMat = new THREE.MeshBasicMaterial({
    color: ws.active ? 0x22c55e : 0x6b7386,
    depthTest: false,
    transparent: true,
    opacity: 0.9,
  });
  const anchor = new THREE.Mesh(anchorGeo, anchorMat);
  anchor.position.set(centre.x, topY + LABEL_ANCHOR_HEIGHT, centre.z);
  anchor.renderOrder = 999;
  host.overlayGroup.add(anchor);

  const el = document.createElement("div");
  el.className = `station-node ${ws.active ? "active" : "idle"}`;
  el.innerHTML = `
    <span class="station-node-dot" aria-hidden="true"></span>
    <span class="station-node-name">${ws.label}</span>
    <span class="station-node-power">${ws.power_w} W</span>
  `;
  const labelObj = new CSS2DObject(el);
  labelObj.position.set(0, 0.05, 0);
  anchor.add(labelObj);
}
