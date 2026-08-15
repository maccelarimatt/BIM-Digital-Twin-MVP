/**
 * Digital Twin page.
 *
 * Loads and displays the electronics-lab IFC in a 3D viewer. There
 * is no live-data overlay in this build -- the earlier apartment
 * simulator has been removed. The scene ships with per-IFC-class
 * architectural materials (see sceneMaterials.ts) and reads bounding
 * boxes for camera framing, but nothing on this page listens for
 * telemetry yet.
 *
 * Page is lazy-mounted the first time /twin is visited and left in
 * the DOM afterwards, so switching tabs doesn't rebuild the WebGL
 * scene.
 */

import * as OBC from "@thatopen/components";

import { applyArchitecturalStyling } from "../sceneMaterials";
import { mountStationLayer } from "../stationLayer";
import { bootViewer, loadIfc } from "../viewer";

let mounted = false;

export async function mountTwinPage(root: HTMLElement): Promise<void> {
  if (mounted) return;
  mounted = true;

  root.classList.add("page-twin");
  root.innerHTML = `
    <div id="viewer"></div>
    <aside id="twin-info">
      <header>
        <div>
          <div class="page-sub">Model</div>
          <h2 class="twin-title">Electronics lab · main hall</h2>
        </div>
      </header>
      <section class="info-block">
        <div class="info-row"><span class="info-key">Source</span><span class="info-val"><code>model/electronicslab.ifc</code></span></div>
        <div class="info-row"><span class="info-key">Loaded via</span><span class="info-val">web-ifc &rarr; fragments</span></div>
        <div class="info-row"><span class="info-key">Workstations</span><span class="info-val">90 (dummy)</span></div>
      </section>
      <section class="info-block">
        <div class="info-note">
          Live per-asset colouring and controls will return with the
          IoT pipeline (see <code>iot/</code>). This page currently
          shows the model with static architectural materials only.
        </div>
      </section>
    </aside>
  `;

  const viewerEl = root.querySelector<HTMLElement>("#viewer");
  if (!viewerEl) throw new Error("#viewer not found in twin page");

  const handles = await bootViewer(viewerEl);
  const loaded = await loadIfc(handles);
  if (loaded) {
    const fragments = handles.components.get(OBC.FragmentsManager);
    await applyArchitecturalStyling(loaded.model, fragments.core);
    // Populate the empty benches with fake test equipment + attach a
    // live-style label to each station. Runs after the base IFC is
    // styled so the equipment materials aren't blown away by
    // applyArchitecturalStyling.
    await mountStationLayer({ overlayGroup: handles.overlayGroup }, loaded.model);
  }
}
