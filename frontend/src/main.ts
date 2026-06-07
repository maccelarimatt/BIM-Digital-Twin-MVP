/**
 * Entry point. Boots the 3D viewer, loads the IFC, mounts the side
 * panel, opens the WebSocket to pysim, and wires state -> markers +
 * mesh highlighter + panel on every received frame.
 *
 * URL flags:
 *   ?no-markers   suppress the marker overlay (mesh highlighting only)
 *   ?pick         click the viewer to log world coordinates (helper
 *                 for filling in markers.json)
 */

import "./style.css";

import * as OBC from "@thatopen/components";

import { MeshHighlighter } from "./highlighter";
import { MarkerLayer } from "./markers";
import { Panel } from "./panel";
import { applyArchitecturalStyling } from "./sceneMaterials";
import { bootViewer, loadIfc, pickWorldPoint } from "./viewer";
import { SimClient } from "./websocket";

// WebSocket URL resolution:
//   1. Explicit VITE_WS_URL env var always wins.
//   2. In production (the built bundle, served by pysim on the same
//      host), use the same host + /ws path. wss:// when the page is
//      loaded over https://.
//   3. In dev (Vite on :5173, pysim on :8000), default to
//      ws://localhost:8000/ws.
function defaultWsUrl(): string {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  if (import.meta.env.PROD) {
    return `${proto}://${location.host}/ws`;
  }
  return `${proto}://${location.hostname || "localhost"}:8000/ws`;
}
const WS_URL =
  (import.meta.env.VITE_WS_URL as string | undefined) ?? defaultWsUrl();

async function main() {
  const viewerEl = document.getElementById("viewer");
  if (!viewerEl) throw new Error("#viewer not found");

  const flags = new URLSearchParams(location.search);
  const markersEnabled = !flags.has("no-markers");

  const handles = await bootViewer(viewerEl);
  const markers = markersEnabled ? new MarkerLayer(handles) : null;

  // Highlighter is created after the IFC loads (it needs the model).
  let highlighter: MeshHighlighter | null = null;

  const client = new SimClient(WS_URL, {
    onState: (state) => {
      markers?.update(state);
      highlighter?.update(state);
      panel.update(state);
    },
    onConn: (s) => panel.setConn(s),
  });
  const panel = new Panel(client, markers);
  client.connect();

  // Load the IFC and, on success, spin up the mesh highlighter.
  const loaded = await loadIfc(handles);
  if (loaded) {
    const fragments = handles.components.get(OBC.FragmentsManager);
    // Apply per-IFC-class architectural colouring once, BEFORE wiring
    // the live highlighter -- the highlighter overrides on its tagged
    // assets every tick, so order matters.
    await applyArchitecturalStyling(loaded.model, fragments.core);

    highlighter = new MeshHighlighter(loaded.model, fragments.core);
    // Discovery is async (walks all items + reads relations). The WS
    // callback is null-safe until init() finishes; once it does, the
    // next tick paints everything. Once discovery is done, also move
    // the marker labels onto their real IFC centroids so they hover
    // over the right fixtures.
    highlighter.init()
      .then(async () => {
        if (markers && highlighter) {
          const positions = await highlighter.getMarkerPositions();
          markers.reposition(positions);
        }
      })
      .catch((err) => {
        console.warn("MeshHighlighter.init failed", err);
      });
  }

  // ?pick affordance: click in the viewer logs a world-space coordinate
  // to the console. Helps the user populate src/config/markers.json
  // against their actual model.
  if (loaded && flags.has("pick")) {
    console.info("Pick mode ON. Click in the viewer to log coordinates.");
    viewerEl.addEventListener("click", (ev) => {
      const p = pickWorldPoint(handles, ev, loaded.object);
      if (p) {
        console.info(
          `pick: { "x": ${p.x.toFixed(2)}, "y": ${p.y.toFixed(2)}, "z": ${p.z.toFixed(2)} }`,
        );
      } else {
        console.info("pick: no hit");
      }
    });
  }
}

main().catch((err) => {
  console.error("Boot failed", err);
});
