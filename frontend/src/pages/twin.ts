/**
 * Digital Twin page.
 *
 * Loads and displays the electronics-lab IFC in a 3D viewer. The scene
 * ships with per-IFC-class architectural materials (see sceneMaterials.ts)
 * and reads IFC bounding boxes both for camera framing and for positioning
 * the table/workstation overlays. Overlay values are deterministic demo
 * data until live telemetry is connected.
 *
 * Page is lazy-mounted the first time /twin is visited and left in
 * the DOM afterwards, so switching tabs doesn't rebuild the WebGL
 * scene.
 */

import * as OBC from "@thatopen/components";

import { POWER_STATUS_THRESHOLDS } from "../data/workstations";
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
        <div class="info-row"><span class="info-key">Loaded via</span><span class="info-val">Fragments (pre-converted)</span></div>
        <div class="info-row"><span class="info-key">Workstations</span><span class="info-val">90 (dummy)</span></div>
      </section>
      <section class="info-block station-legend" aria-label="Workstation power status legend">
        <div class="station-legend-title">Power status</div>
        <div class="station-legend-row">
          <span class="station-legend-swatch status-idle"></span>
          <span>Idle</span>
          <span>&lt; ${POWER_STATUS_THRESHOLDS.idleBelowW} W</span>
        </div>
        <div class="station-legend-row">
          <span class="station-legend-swatch status-on"></span>
          <span>On</span>
          <span>${POWER_STATUS_THRESHOLDS.idleBelowW}&ndash;${POWER_STATUS_THRESHOLDS.issueAboveW} W</span>
        </div>
        <div class="station-legend-row">
          <span class="station-legend-swatch status-issue"></span>
          <span>Issue</span>
          <span>&gt; ${POWER_STATUS_THRESHOLDS.issueAboveW} W</span>
        </div>
      </section>
      <section class="info-block">
        <div class="info-note">
          Power status currently uses browser-generated demo values.
          Device state and fault telemetry will replace these thresholds
          when the IoT pipeline is live (see <code>iot/</code>).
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
    // Attach table summaries and IFC-positioned workstation labels after
    // the model geometry is styled.
    await mountStationLayer(
      { overlayGroup: handles.overlayGroup, fragments: fragments.core },
      loaded.model,
    );
  }
}
