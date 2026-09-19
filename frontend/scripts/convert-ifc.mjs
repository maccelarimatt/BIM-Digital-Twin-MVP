// IFC -> Fragments conversion, run ahead of time instead of in the browser.
//
// This is the same FRAGS.IfcImporter call, with the same web-ifc settings,
// that OBC.IfcLoader.load() performs client-side, so the resulting geometry is
// identical. Doing it once at build time means visitors download a ~130 KB
// .frag instead of the 6 MB IFC plus the web-ifc WASM, and skip several
// seconds of parsing and tessellation on every page load.
//
// Rendering quality is unaffected: graphicsQuality and LOD mode are applied
// when the viewer loads the fragments (see src/viewer.ts), not here.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as FRAGS from "@thatopen/fragments";

const FRONTEND_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Mirrors OBC.IfcFragmentSettings.webIfc, which IfcLoader passes through.
const WEB_IFC_SETTINGS = { COORDINATE_TO_ORIGIN: true };

/** @param {string} ifcPath @returns {Promise<Uint8Array>} */
export async function convertIfcToFragments(ifcPath) {
  const importer = new FRAGS.IfcImporter();
  importer.wasm = {
    absolute: true,
    path: resolve(FRONTEND_DIR, "node_modules", "web-ifc") + "/",
  };
  importer.webIfcSettings = WEB_IFC_SETTINGS;
  return importer.process({ bytes: new Uint8Array(readFileSync(ifcPath)) });
}
