/**
 * Per-IFC-class material colouring for the architectural shell.
 *
 * The fragments colour API only supports solid colours -- no texture maps,
 * normal maps, or PBR. To get a richer look than the raw IfcSurfaceStyle
 * defaults we tint each major architectural class with a distinct, muted
 * colour based on the real lab reference: charcoal rubber flooring,
 * neutral walls/concrete, muted oak benches, and cool-grey instruments.
 */

import * as THREE from "three";
import type * as FRAGS from "@thatopen/fragments";

import { filterItemIdsByName } from "./ifcItems";

interface CategoryStyle {
  pattern: RegExp;
  itemName?: RegExp;
  color: number;
  label: string;
}

// Only override objects that need a digital-twin palette. The updated IFC's
// windows, entrance door, stainless turnstiles, shelving and air-conditioning
// enclosures contain authored multi-material colours based on the reference
// photos; leaving those items untouched preserves their component detail.
const STYLES: CategoryStyle[] = [
  { pattern: /IfcSlab/i,                color: 0x383d3b, label: "slabs (rubber floor)" },
  { pattern: /IfcWall/i,                color: 0xebe3cf, label: "walls (warm cream)" },
  { pattern: /IfcColumn/i,              color: 0xbec0bc, label: "concrete columns" },
  {
    pattern: /IfcFurniture/i,
    itemName: /^Workbench:/i,
    color: 0xbfa276,
    label: "workbenches",
  },
  {
    pattern: /IfcElectricAppliance/i,
    itemName: /^Station_/i,
    color: 0xaab3b8,
    label: "test equipment",
  },
];

/** Apply persistent per-IFC-class colouring to the loaded model.
 * One-shot: call after IFC load and before status overlays are attached.
 *
 * `core` is awaited at the end to flush the highlight queue so the
 * LOD shader picks up the changes immediately. */
export async function applyArchitecturalStyling(
  model: FRAGS.FragmentsModel,
  core: FRAGS.FragmentsModels,
): Promise<void> {
  let byCategory: Record<string, number[]>;
  try {
    byCategory = await model.getItemsOfCategories(STYLES.map((s) => s.pattern));
  } catch (err) {
    console.warn("applyArchitecturalStyling: getItemsOfCategories failed", err);
    return;
  }

  // Pair each style with the matching key returned by the engine. The
  // key is the IFC category string (e.g. "IFCSLAB"); we find it by
  // re-running the regex over the keys.
  const promises: Promise<void>[] = [];
  for (const style of STYLES) {
    const key = Object.keys(byCategory).find((k) => style.pattern.test(k));
    if (!key) continue;
    const categoryIds = byCategory[key];
    const ids = style.itemName
      ? await filterItemIdsByName(model, categoryIds, style.itemName)
      : categoryIds;
    if (!ids || ids.length === 0) continue;

    promises.push(
      // setColor is persistent across Fragments LOD refreshes and preserves
      // each element's original opacity/rendering properties. A highlight
      // material can be discarded when the worker rebuilds a visible LOD.
      model.setColor(ids, new THREE.Color(style.color))
        .then(() => console.info(`applyArchitecturalStyling: ${ids.length} ${style.label}`))
        .catch((err: unknown) => console.warn(
          `applyArchitecturalStyling: ${style.label} failed`, err,
        )),
    );
  }
  if (promises.length === 0) {
    console.warn("applyArchitecturalStyling: no matching architectural items found");
    return;
  }

  await Promise.all(promises);
  // Flush the LOD queue so the new materials become visible right away.
  await core.update(true);
}
