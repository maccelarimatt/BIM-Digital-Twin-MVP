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

// Palette tuned to the electronics-lab photo, warmed up so the shell
// reads with colour rather than looking washed-grey:
//   - mid-tone charcoal rubber tile floor (lighter than pitch black
//     so shadows read, not gloomy)
//   - painted plaster walls, warm cream
//   - saturated red service door (the visible door in the photo)
//   - light beech workbench top -- clearly wood
const STYLES: CategoryStyle[] = [
  // Slightly lighter, cooler charcoal so it looks like real rubber
  // floor tiles rather than tarmac.
  { pattern: /IfcSlab/i,      color: 0x41474f, label: "slabs (floor)" },
  // Cream-white plaster, warm.
  { pattern: /IfcWall/i,      color: 0xf2ede0, label: "walls" },
  // Saturated brick-red, closer to the actual door hue.
  { pattern: /IfcDoor/i,      color: 0xa8443c, label: "doors" },
  // Warmer beech workbench top -- clearly wood.
  { pattern: /IfcFurniture/i, color: 0xd6b789, label: "furniture / benches" },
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
