/**
 * Digital Twin page.
 *
 * Wraps the existing viewer boot flow (bootViewer + loadIfc + markers
 * + highlighter + panel) behind a lazy mount so it only pays for
 * itself on the first visit to /twin. Once mounted, the WebGL scene
 * and marker overlay persist in the DOM; navigating away just hides
 * the page's root, and navigating back reveals it -- no re-init.
 *
 * State from the shared SimClient arrives via `twin:state` custom
 * events on window; the page's callbacks fan out to Panel, markers,
 * and the highlighter.
 */

import * as OBC from "@thatopen/components";

import { MeshHighlighter } from "../highlighter";
import { MarkerLayer } from "../markers";
import { Panel } from "../panel";
import { applyArchitecturalStyling } from "../sceneMaterials";
import { bootViewer, loadIfc, pickWorldPoint } from "../viewer";
import type { SimClient, SimState } from "../websocket";

let mounted = false;

export async function mountTwinPage(root: HTMLElement, client: SimClient): Promise<void> {
  if (mounted) return;
  mounted = true;

  root.classList.add("page-twin");
  root.innerHTML = `
    <div id="viewer"></div>
    <aside id="panel">
      <header>
        <h1>Live state</h1>
        <div class="conn-status" id="conn">disconnected</div>
      </header>
      <section id="system"></section>
      <section id="circuits"></section>
      <section id="loads"></section>
      <section id="lights"></section>
      <section id="time-scale"></section>
      <footer id="footer-hint"></footer>
    </aside>
  `;

  const viewerEl = root.querySelector<HTMLElement>("#viewer");
  if (!viewerEl) throw new Error("#viewer not found in twin page");

  const flags = new URLSearchParams(location.search);
  const markersEnabled = !flags.has("no-markers");

  const handles = await bootViewer(viewerEl);
  const markers = markersEnabled ? new MarkerLayer(handles) : null;
  const panel = new Panel(client, markers);

  // Pipe live state from the shared client into panel + markers.
  // Highlighter attaches once the model is loaded (below).
  let highlighter: MeshHighlighter | null = null;
  window.addEventListener("twin:state", (e) => {
    const state = (e as CustomEvent<SimState>).detail;
    markers?.update(state);
    highlighter?.update(state);
    panel.update(state);
  });
  window.addEventListener("twin:conn", (e) => {
    panel.setConn((e as CustomEvent).detail);
  });

  // Load the IFC + apply architectural styling + wire the highlighter.
  const loaded = await loadIfc(handles);
  if (loaded) {
    const fragments = handles.components.get(OBC.FragmentsManager);
    await applyArchitecturalStyling(loaded.model, fragments.core);
    highlighter = new MeshHighlighter(loaded.model, fragments.core);
    highlighter.init()
      .then(async () => {
        if (markers && highlighter) {
          const positions = await highlighter.getMarkerPositions();
          markers.reposition(positions);
        }
      })
      .catch((err) => console.warn("MeshHighlighter.init failed", err));
  }

  // Optional ?pick coordinate helper (unchanged from previous main.ts).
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
