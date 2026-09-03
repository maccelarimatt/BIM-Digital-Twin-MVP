// Copies the apartment IFC and the web-ifc WASM files into
// frontend/public/ so `vite build` picks them up as static assets.
//
// During DEV the same files are served by the middleware in
// vite.config.ts -- so they live in their canonical locations
// (model/, node_modules/) and are not duplicated.
//
// During BUILD there is no dev server to run the middleware, so the
// files must be present in public/ for Vite to bundle them. This
// script runs as `prebuild` so `npm run build` always sees fresh
// copies.
//
// The copied files are gitignored; they are derived artefacts.

import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = resolve(__dirname, "..");
const REPO_ROOT = resolve(FRONTEND_DIR, "..");
const PUBLIC_DIR = resolve(FRONTEND_DIR, "public");

const ASSETS = [
  {
    src: resolve(REPO_ROOT, "model", "electronicslab.ifc"),
    dst: resolve(PUBLIC_DIR, "electronicslab.ifc"),
    label: "electronicslab.ifc",
    required: true,
  },
  {
    src: resolve(FRONTEND_DIR, "node_modules", "web-ifc", "web-ifc.wasm"),
    dst: resolve(PUBLIC_DIR, "web-ifc.wasm"),
    label: "web-ifc.wasm",
    required: true,
  },
  {
    src: resolve(FRONTEND_DIR, "node_modules", "web-ifc", "web-ifc-mt.wasm"),
    dst: resolve(PUBLIC_DIR, "web-ifc-mt.wasm"),
    label: "web-ifc-mt.wasm",
    required: true,
  },
  {
    // FragmentsManager.getWorker() downloads this from unpkg at runtime.
    // The Pi hotspot is deliberately offline, so ship the exact worker that
    // matches the installed @thatopen/fragments package instead.
    src: resolve(FRONTEND_DIR, "node_modules", "@thatopen", "fragments", "dist", "Worker", "worker.mjs"),
    dst: resolve(PUBLIC_DIR, "fragments-worker.mjs"),
    label: "fragments-worker.mjs",
    required: true,
  },
];

if (!existsSync(PUBLIC_DIR)) {
  mkdirSync(PUBLIC_DIR, { recursive: true });
}

let failures = 0;
for (const a of ASSETS) {
  if (!existsSync(a.src)) {
    if (a.required) {
      console.error(`sync-assets: missing required source: ${a.src}`);
      failures++;
    } else {
      console.warn(`sync-assets: skipping (not present): ${a.src}`);
    }
    continue;
  }
  copyFileSync(a.src, a.dst);
  console.log(`sync-assets: ${a.label}  ->  public/${a.label}`);
}

if (failures > 0) {
  process.exit(1);
}
