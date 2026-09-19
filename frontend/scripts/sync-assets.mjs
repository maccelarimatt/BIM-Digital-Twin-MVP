// Prepares the derived runtime assets in frontend/public/ so `vite build`
// ships them as static files:
//
//   electronicslab.frag    converted from ../model/electronicslab.ifc
//   fragments-worker.mjs   the worker matching the installed @thatopen/fragments
//
// During DEV the same URLs are served by the middleware in vite.config.ts
// straight from their canonical sources, so nothing here needs re-running
// after an IFC re-export.
//
// The generated files are gitignored.

import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { convertIfcToFragments } from "./convert-ifc.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = resolve(__dirname, "..");
const REPO_ROOT = resolve(FRONTEND_DIR, "..");
const PUBLIC_DIR = resolve(FRONTEND_DIR, "public");

const IFC_SRC = resolve(REPO_ROOT, "model", "electronicslab.ifc");
const FRAG_DST = resolve(PUBLIC_DIR, "electronicslab.frag");

// FragmentsManager.getWorker() downloads this from unpkg at runtime. The Pi
// hotspot is deliberately offline, so ship the exact worker instead.
const WORKER_SRC = resolve(
  FRONTEND_DIR, "node_modules", "@thatopen", "fragments", "dist", "Worker", "worker.mjs",
);
const WORKER_DST = resolve(PUBLIC_DIR, "fragments-worker.mjs");

// Earlier builds shipped the raw IFC and web-ifc WASM for in-browser
// conversion. Remove any stale copies so they do not bloat dist/.
const OBSOLETE = ["electronicslab.ifc", "apartment.ifc", "web-ifc.wasm", "web-ifc-mt.wasm"];

mkdirSync(PUBLIC_DIR, { recursive: true });

for (const src of [IFC_SRC, WORKER_SRC]) {
  if (!existsSync(src)) {
    console.error(`sync-assets: missing required source: ${src}`);
    process.exit(1);
  }
}

for (const name of OBSOLETE) rmSync(resolve(PUBLIC_DIR, name), { force: true });

copyFileSync(WORKER_SRC, WORKER_DST);
console.log("sync-assets: fragments-worker.mjs  ->  public/fragments-worker.mjs");

const t0 = performance.now();
const frag = await convertIfcToFragments(IFC_SRC);
writeFileSync(FRAG_DST, frag);
console.log(
  `sync-assets: electronicslab.ifc  ->  public/electronicslab.frag ` +
  `(${(frag.byteLength / 1024).toFixed(0)} KB, ${((performance.now() - t0) / 1000).toFixed(1)} s)`,
);
