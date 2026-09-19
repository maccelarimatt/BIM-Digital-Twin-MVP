/**
 * Vite config.
 *
 * The lab model is authored as model/electronicslab.ifc, but the browser
 * loads a pre-converted Fragments file (see scripts/convert-ifc.mjs). For
 * production, `npm run build` generates it into public/. In dev, the
 * middleware below converts on request and caches by the IFC's mtime, so a
 * re-export from Bonsai shows up on the next reload with no extra step.
 */

import { defineConfig } from "vite";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { convertIfcToFragments } from "./scripts/convert-ifc.mjs";

const IFC_PATH = resolve(import.meta.dirname, "..", "model", "electronicslab.ifc");
// The offline Pi hotspot cannot reach unpkg, so the worker is always served
// locally, matching the installed @thatopen/fragments exactly.
const WORKER_PATH = resolve(
  import.meta.dirname, "node_modules", "@thatopen", "fragments", "dist", "Worker", "worker.mjs",
);

let fragCache: { mtimeMs: number; bytes: Uint8Array } | null = null;

async function currentFragments(): Promise<Uint8Array> {
  const { mtimeMs } = statSync(IFC_PATH);
  if (fragCache?.mtimeMs !== mtimeMs) {
    const t0 = performance.now();
    fragCache = { mtimeMs, bytes: await convertIfcToFragments(IFC_PATH) };
    console.log(`[frag] converted electronicslab.ifc in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  }
  return fragCache.bytes;
}

export default defineConfig({
  // In dev the bundle is served by Vite on 5173 while the telemetry
  // endpoints live on the Python server (8000), so /api is proxied to
  // keep the frontend's fetch paths identical in dev and production.
  server: {
    proxy: {
      "/api": {
        target: process.env.TWIN_API_ORIGIN ?? "http://localhost:8000",
        changeOrigin: true,
      },
    },
  },
  plugins: [
    {
      name: "model-assets",
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          const urlPath = (req.url ?? "").split("?")[0];
          try {
            let body: Uint8Array;
            let type: string;
            if (urlPath === "/electronicslab.frag") {
              if (!existsSync(IFC_PATH)) {
                res.statusCode = 404;
                res.end(`IFC not found at ${IFC_PATH}`);
                return;
              }
              body = await currentFragments();
              type = "application/octet-stream";
            } else if (urlPath === "/fragments-worker.mjs") {
              body = readFileSync(WORKER_PATH);
              type = "text/javascript";
            } else {
              next();
              return;
            }
            res.setHeader("Content-Type", type);
            res.setHeader("Content-Length", String(body.byteLength));
            res.setHeader("Cache-Control", "no-store");
            res.end(body);
          } catch (err) {
            next(err);
          }
        });
      },
    },
  ],
});
