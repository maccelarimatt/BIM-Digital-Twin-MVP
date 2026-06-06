/**
 * Recolours actual IFC element meshes in response to live state.
 *
 * Discovers tagged elements by walking the FragmentsModel for items
 * whose IsDefinedBy relation points at a Pset called
 * `Pset_BidvestDigitalTwin`. For each, captures `id` and
 * `parentCircuitId` from the pset's HasProperties.
 *
 * Each tick:
 *   * derives a status colour per discovered asset (rule below),
 *   * buckets local IDs by colour,
 *   * calls `model.setColor(bucket, colour)` only when the bucket's
 *     contents have changed (delta-only).
 *
 * Colour rule per the brief:
 *   - load_light_*  : reflect circuit_lights source directly. There
 *                     are fewer IFC light meshes than register lights
 *                     and lights are room-grouped, not per-asset, so
 *                     trying to map mesh -> room -> on/off is fragile.
 *                     The brief says "simply reflect circuit_lights
 *                     state" -- so we do.
 *   - everything else: grey when the load is off (state.loads[id] ===
 *                     false); otherwise follow the parent circuit's
 *                     source ("grid" / "ups" / "off").
 *
 * Discovery is one-shot at init. The cache of "what colour did I last
 * paint each id" means typical ticks call setColor zero or one times.
 */

import * as THREE from "three";
import * as FRAGS from "@thatopen/fragments";

import { COLOURS } from "./colours";
import type { SimState, SourceState } from "./websocket";

const PSET_NAME = "Pset_BidvestDigitalTwin";

interface TaggedAsset {
  localId: number;
  assetId: string;
  parentCircuitId: string;
}

export class MeshHighlighter {
  private readonly model: FRAGS.FragmentsModel;
  private readonly core: FRAGS.FragmentsModels;
  private readonly assets: TaggedAsset[] = [];
  /** Last colour we painted each localId, for delta-only updates. */
  private readonly lastPainted: Map<number, SourceState> = new Map();
  /** True once init() has finished discovery. */
  private ready = false;
  /** Logged once on the first update() so we can see the first paint. */
  private firstUpdateLogged = false;

  constructor(model: FRAGS.FragmentsModel, core: FRAGS.FragmentsModels) {
    this.model = model;
    this.core = core;
  }

  /** Walk the model, find tagged items, populate `this.assets`.
   * Logs a summary so the discovery is auditable. */
  async init(): Promise<void> {
    let ids: number[];
    try {
      ids = await this.model.getItemsIdsWithGeometry();
    } catch (err) {
      console.warn("MeshHighlighter: getItemsIdsWithGeometry failed", err);
      return;
    }

    // Pull everything: all default attributes, and every relation
    // expanded one level (with the related items' own attributes AND
    // their next-level relations). An apartment-sized model has tens
    // of items so the payload is small; this avoids guessing which
    // relation slot the fragments engine exposes Psets under.
    let data: FRAGS.ItemData[];
    try {
      data = await this.model.getItemsData(ids, {
        attributesDefault: true,
        relationsDefault: { attributes: true, relations: true },
      });
    } catch (err) {
      console.warn("MeshHighlighter: getItemsData failed", err);
      return;
    }

    // Log the first item that actually has at least one relation, so
    // we can see what shape the engine emits if discovery still fails.
    const probe = data.find((d) =>
      d && Object.values(d).some((v) => Array.isArray(v) && v.length > 0),
    );
    if (probe) {
      console.debug("MeshHighlighter: sample item with relations =", probe);
      console.debug("MeshHighlighter: relation slots present =",
        Object.entries(probe)
          .filter(([, v]) => Array.isArray(v))
          .map(([k]) => k));
    } else {
      console.warn(
        "MeshHighlighter: none of the items have any relations populated. " +
          "The IfcLoader likely stripped them at import time. Check the " +
          "IfcImporter config in viewer.ts loadIfc().",
      );
    }

    for (let i = 0; i < ids.length; i++) {
      const tagged = this.extractTaggedAsset(ids[i], data[i]);
      if (tagged) this.assets.push(tagged);
    }

    this.ready = true;
    if (this.assets.length === 0) {
      console.warn(
        `MeshHighlighter: no ${PSET_NAME} found on any of ${ids.length} ` +
          "items with geometry. Live mesh highlighting will be inactive. " +
          "Verify the IFC was exported with the digital-twin Pset.",
      );
      return;
    }

    const summary = this.assets.map((a) => a.assetId).sort();
    console.info(
      `MeshHighlighter: discovered ${this.assets.length} tagged asset(s): ` +
        summary.join(", "),
    );

    // Diagnostic: log each tagged asset's centroid in world coordinates.
    // Compare these against where each fixture actually sits in the
    // model -- if e.g. `load_light_bedroom_1` shows a centroid in the
    // main area, that light is mis-tagged in the IFC and needs fixing
    // in Bonsai. Wrapped in its own try/catch so a failure here does
    // not break the highlighter.
    this.logAssetPositions().catch((err) => {
      console.debug("MeshHighlighter: position dump failed", err);
    });
  }

  /** One-shot diagnostic. Logs `<assetId> -> centroid (x, y, z)` for
   * every discovered asset so the user can verify physical placement
   * against the Pset id. */
  private async logAssetPositions(): Promise<void> {
    for (const a of this.assets) {
      try {
        const box = await this.model.getMergedBox([a.localId]);
        const centre = box.getCenter(new THREE.Vector3());
        console.info(
          `  ${a.assetId.padEnd(24)} centroid = ` +
            `(${centre.x.toFixed(2)}, ${centre.y.toFixed(2)}, ${centre.z.toFixed(2)})`,
        );
      } catch {
        /* skip individual failures */
      }
    }
  }

  /** Compute marker anchor positions for every discovered asset.
   *
   * Returns a map keyed by the marker id used in `markers.json`:
   *   * 8 keys for individually-controlled loads (load_oven, ...),
   *     each anchored just above the top of its mesh.
   *   * 3 keys for the room light groups (lights_main, lights_bedroom,
   *     lights_bathroom), each anchored at the average top of the
   *     lights in that room.
   *
   * Items with no matching IFC mesh (e.g. lights for a room with no
   * fixtures) are omitted -- callers should fall back to the placeholder
   * coordinate in markers.json for those.
   */
  async getMarkerPositions(): Promise<Map<string, THREE.Vector3>> {
    const out = new Map<string, THREE.Vector3>();
    const lightTops: Record<string, THREE.Vector3[]> = {
      main: [], bedroom: [], bathroom: [],
    };

    for (const a of this.assets) {
      let topAnchor: THREE.Vector3;
      try {
        const box = await this.model.getMergedBox([a.localId]);
        const c = box.getCenter(new THREE.Vector3());
        // Anchor labels just above the mesh so they hover clearly.
        topAnchor = new THREE.Vector3(c.x, box.max.y + 0.2, c.z);
      } catch {
        continue;
      }

      const room = parseLightRoom(a.assetId);
      if (room) {
        // Group light tops by room; aggregate after the loop.
        lightTops[room].push(topAnchor);
      } else {
        // Direct match for loads with a marker id == asset id.
        out.set(a.assetId, topAnchor);
      }
    }

    // Aggregate the per-room light tops to one anchor each.
    for (const [room, tops] of Object.entries(lightTops)) {
      if (tops.length === 0) continue;
      const avg = new THREE.Vector3();
      for (const t of tops) avg.add(t);
      avg.divideScalar(tops.length);
      out.set(`lights_${room}`, avg);
    }

    return out;
  }

  /** Push a fresh state snapshot. Buckets ids by target colour and
   * applies `highlight` per bucket (only for ids whose colour changed).
   *
   * We use `highlight` rather than `setColor` because the LOD shader
   * in fragments 3.4 applies the highlight material directly, while
   * `setColor` operates through the highlight system but only after
   * an item has been registered with it -- in practice nothing
   * appeared in the viewer when we tried setColor on items that had
   * never been highlighted before. highlight() works first time. */
  update(state: SimState): void {
    if (!this.ready || this.assets.length === 0) return;

    const buckets: Record<SourceState, number[]> = { grid: [], ups: [], off: [] };
    for (const a of this.assets) {
      const desired = colourFor(a.assetId, a.parentCircuitId, state);
      if (this.lastPainted.get(a.localId) === desired) continue;
      this.lastPainted.set(a.localId, desired);
      buckets[desired].push(a.localId);
    }

    if (!this.firstUpdateLogged) {
      this.firstUpdateLogged = true;
      console.info(
        `MeshHighlighter: first paint -> grid=${buckets.grid.length}, ` +
          `ups=${buckets.ups.length}, off=${buckets.off.length}`,
      );
    }

    const promises: Promise<void>[] = [];
    for (const src of ["grid", "ups", "off"] as const) {
      const ids = buckets[src];
      if (ids.length === 0) continue;
      const material: FRAGS.MaterialDefinition = {
        color: new THREE.Color(COLOURS[src]),
        renderedFaces: FRAGS.RenderedFaces.TWO,
        opacity: 1,
        transparent: false,
      };
      promises.push(this.model.highlight(ids, material));
    }
    if (promises.length === 0) return;
    // Once all highlight requests have landed, force a core update so
    // the LOD shader refreshes with the new highlight materials. The
    // fragments engine queues highlight changes and only flushes them
    // on the next update(); without this the colour change is queued
    // but never appears on screen.
    Promise.all(promises)
      .then(() => this.core.update(true))
      .catch((err) => {
        console.warn("MeshHighlighter: highlight + update failed", err);
      });
  }

  /** Extract a TaggedAsset from one item's data. The Pset may live
   * under any array-typed slot (IsDefinedBy, HasAssociations, etc. --
   * the fragments engine's convention varies). We just walk every
   * relation-shaped field looking for a child whose Name matches. */
  private extractTaggedAsset(
    localId: number,
    item: FRAGS.ItemData | undefined,
  ): TaggedAsset | null {
    if (!item) return null;
    const pset = findRelatedByName(item, PSET_NAME);
    if (!pset) return null;

    const flat = flattenPsetProperties(pset);
    const id = flat["id"];
    const parentCircuitId = flat["parentCircuitId"];
    if (typeof id === "string" && typeof parentCircuitId === "string") {
      return { localId, assetId: id, parentCircuitId };
    }
    // Found the Pset but missing fields -- log and move on.
    console.warn(
      `MeshHighlighter: ${PSET_NAME} on localId ${localId} is missing ` +
        `id or parentCircuitId (got id=${String(id)}, parentCircuitId=${String(parentCircuitId)}). Skipping.`,
    );
    return null;
  }
}

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------

function colourFor(
  assetId: string,
  parentCircuitId: string,
  state: SimState,
): SourceState {
  const circuitSource = state.circuits[parentCircuitId as keyof typeof state.circuits]
    ?.source ?? "off";

  // Lights: map back to their room group (load_light_main_n -> "main")
  // and follow the room's on/off. If the room is off, grey; otherwise
  // follow circuit source (green on grid, amber on UPS).
  if (assetId.startsWith("load_light_")) {
    const room = parseLightRoom(assetId);
    const on = room ? state.lights[room] ?? false : false;
    return on ? circuitSource : "off";
  }

  // Other loads: grey if the load is off, otherwise follow the circuit.
  const on = state.loads[assetId] ?? false;
  return on ? circuitSource : "off";
}

/** Extract the room group from a light asset id, e.g.
 * `load_light_bedroom_1` -> `"bedroom"`. Returns null if the id does
 * not match the expected pattern. */
function parseLightRoom(assetId: string): "main" | "bedroom" | "bathroom" | null {
  const m = /^load_light_(main|bedroom|bathroom)_/.exec(assetId);
  return m ? (m[1] as "main" | "bedroom" | "bathroom") : null;
}

/** Pull the Name attribute off an ItemData. IFC entities expose Name
 * as an attribute whose value is a string. */
function nameOf(item: FRAGS.ItemData): string | null {
  const name = (item.Name as { value?: unknown } | undefined)?.value;
  return typeof name === "string" ? name : null;
}

/** Search every array-typed field on `item` for a child whose Name
 * matches `target`. Returns the first match, or null. Slot-name
 * agnostic so we don't have to guess whether the engine puts Psets
 * under IsDefinedBy, HasAssociations, or something else. */
function findRelatedByName(item: FRAGS.ItemData, target: string): FRAGS.ItemData | null {
  for (const value of Object.values(item)) {
    if (!Array.isArray(value)) continue;
    for (const related of value) {
      if (!related || typeof related !== "object") continue;
      if (nameOf(related as FRAGS.ItemData) === target) {
        return related as FRAGS.ItemData;
      }
    }
  }
  return null;
}

/** Walk a Pset's properties and return a flat {name: value} object.
 * The property array could live under HasProperties (IfcPropertySet),
 * Quantities (IfcElementQuantity), or another slot; treat any array
 * of child items as candidate properties. Each property exposes Name
 * and NominalValue (or Value / etc.) as ItemAttributes. */
function flattenPsetProperties(pset: FRAGS.ItemData): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const value of Object.values(pset)) {
    if (!Array.isArray(value)) continue;
    for (const p of value) {
      if (!p || typeof p !== "object") continue;
      const name = nameOf(p as FRAGS.ItemData);
      if (!name) continue;
      const nominal = readPropertyValue(p as FRAGS.ItemData);
      out[name] = nominal;
    }
  }
  return out;
}

/** Pull the value of a property entity. IfcPropertySingleValue exposes
 * it on NominalValue; other variants might use Value or LengthValue.
 * Returns the raw value (typically string | number | boolean). */
function readPropertyValue(prop: FRAGS.ItemData): unknown {
  for (const key of ["NominalValue", "Value", "LengthValue", "AreaValue", "VolumeValue"]) {
    const slot = prop[key] as { value?: unknown } | undefined;
    if (slot && "value" in slot) return slot.value;
  }
  return undefined;
}
