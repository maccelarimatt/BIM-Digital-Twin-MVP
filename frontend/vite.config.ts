/**
 * Vite config.
 *
 * The apartment IFC lives at `model/electronicslab.ifc` (the project's BIM
 * source folder), not in `frontend/public/`. Rather than duplicating it
 * into `public/`, this middleware serves it directly from the source
 * location under the URL `/electronicslab.ifc`. Single source of truth, no
 * copy to keep in sync, and updates to the IFC are picked up on the
 * next reload.
 *
 * Dev-server only; `vite build` would need a different approach if we
 * ever ship a static bundle.
 */

import { defineConfig } from "vite";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

// File aliases served by the dev middleware:
//   /electronicslab.ifc       -> ../model/electronicslab.ifc   (the BIM source)
//   /web-ifc.wasm        -> node_modules/web-ifc/web-ifc.wasm
//   /web-ifc-mt.wasm     -> node_modules/web-ifc/web-ifc-mt.wasm
//
// The WASM aliases exist because `IfcLoader.setup({ autoSetWasm: true })`
// pulls WASM from a CDN that doesn't always version-match the installed
// `web-ifc` (we hit `import object field 'a' is not an Object` with the
// CDN copy). Serving the local copy guarantees the WASM matches the JS
// glue in our node_modules.
const FILE_ROUTES: Record<string, string> = {
  "/electronicslab.ifc":
    resolve(import.meta.dirname, "..", "model", "electronicslab.ifc"),
  "/web-ifc.wasm":
    resolve(import.meta.dirname, "node_modules", "web-ifc", "web-ifc.wasm"),
  "/web-ifc-mt.wasm":
    resolve(import.meta.dirname, "node_modules", "web-ifc", "web-ifc-mt.wasm"),
};

function contentTypeFor(urlPath: string): string {
  if (urlPath.endsWith(".wasm")) return "application/wasm";
  return "application/octet-stream";
}

export default defineConfig({
  plugins: [
    {
      name: "static-file-aliases",
      configureServer(server) {
        // Root-level middleware: Vite's path-prefix form matched
        // inconsistently against later middlewares, so do the routing
        // ourselves.
        server.middlewares.use((req, res, next) => {
          const urlPath = (req.url ?? "").split("?")[0];
          const sourcePath = FILE_ROUTES[urlPath];
          if (!sourcePath) {
            next();
            return;
          }
          if (!existsSync(sourcePath)) {
            res.statusCode = 404;
            res.end(`File not found at ${sourcePath}`);
            return;
          }
          const body = readFileSync(sourcePath);
          res.setHeader("Content-Type", contentTypeFor(urlPath));
          res.setHeader("Content-Length", String(body.byteLength));
          // `no-store` (not `no-cache`!) actually prevents the browser
          // from holding onto a copy. With `no-cache` we saw the IFC
          // continue to load at a stale size after a re-export.
          res.setHeader("Cache-Control", "no-store, must-revalidate");
          res.setHeader("Pragma", "no-cache");
          res.setHeader("Expires", "0");
          res.end(body);
        });
      },
    },
  ],
});
