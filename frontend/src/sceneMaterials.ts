/**
 * Per-IFC-class material colouring for the architectural shell.
 *
 * The fragments highlight API (`model.highlight`) only supports solid
 * colours -- no texture maps, no normal maps, no PBR. To get a richer
 * look than the raw IfcSurfaceStyle defaults we paint each major
 * architectural class with a distinct, muted colour. The live status
 * highlighter overwrites these on its own assets (load_fridge etc.)
 * every tick, so the green/amber/grey indicators always win.
 *
 * Categories that the live status colouring owns (IfcLightFixture,
 * IfcElectricAppliance, IfcOutlet, ...) are deliberately absent from
 * the palette so we don't fight the highlighter.
 */

import * as THREE from "three";
import * as FRAGS from "@thatopen/fragments";

interface CategoryStyle {
  pattern: RegExp;
  color: number;
  label: string;
}

const STYLES: CategoryStyle[] = [
  // Warm tan, suggests wood / vinyl plank flooring.
  { pattern: /IfcSlab/i,      color: 0xa9866b, label: "slabs (floor)" },
  // Subtle off-white plaster, leans warm so it doesn't clash with the
  // floor.
  { pattern: /IfcWall/i,      color: 0xe6e0d5, label: "walls" },
  // Medium-dark wood, clearly distinct from both walls and floor.
  { pattern: /IfcDoor/i,      color: 0x5a3a22, label: "doors" },
  // Neutral cabinet beige, slightly cooler than the walls.
  { pattern: /IfcFurniture/i, color: 0x9c8a76, label: "furniture" },
];

/** Apply per-IFC-class architectural colouring to the loaded model.
 * One-shot: call after IFC load but before the live highlighter starts.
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
    const ids = byCategory[key];
    if (!ids || ids.length === 0) continue;

    const material: FRAGS.MaterialDefinition = {
      color: new THREE.Color(style.color),
      renderedFaces: FRAGS.RenderedFaces.TWO,
      opacity: 1,
      transparent: false,
    };

    promises.push(
      model.highlight(ids, material)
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
