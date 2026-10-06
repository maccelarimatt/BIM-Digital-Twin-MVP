/**
 * Digital Twin page.
 *
 * Loads and displays the electronics-lab IFC in a 3D viewer. The scene
 * ships with per-IFC-class architectural materials (see sceneMaterials.ts)
 * and reads IFC bounding boxes both for camera framing and for positioning
 * the table/workstation overlays. Overlay values come from the smart plug
 * allocated to each station (or to each of its four instruments when the
 * station is split); unallocated stations are grey. Clicking a station
 * opens it in the sidebar's station panel, which shows its readings and
 * switches its plugs.
 *
 * Page is lazy-mounted the first time /twin is visited and left in
 * the DOM afterwards, so switching tabs doesn't rebuild the WebGL
 * scene.
 */

import * as OBC from "@thatopen/components";

import {
  COMPONENTS,
  POWER_STATUS_THRESHOLDS,
  STATION_COUNT,
  stationStates,
} from "../data/workstations";
import { onPlugs } from "../plugsClient";
import { applyArchitecturalStyling } from "../sceneMaterials";
import { mountStationLayer, type StationLayer } from "../stationLayer";
import { mountStationPanel } from "../stationPanel";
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
      <section class="info-block" id="twin-station" aria-label="Selected workstation"></section>
      <section class="info-block">
        <div class="info-row"><span class="info-key">Source</span><span class="info-val"><code>model/electronicslab.ifc</code></span></div>
        <div class="info-row"><span class="info-key">Loaded via</span><span class="info-val">Fragments (pre-converted)</span></div>
        <div class="info-row"><span class="info-key">Workstations</span><span class="info-val">${STATION_COUNT}</span></div>
        <div class="info-row"><span class="info-key">With a plug</span><span class="info-val" id="twin-allocated">—</span></div>
      </section>
      <section class="info-block station-legend" aria-label="Workstation power status legend">
        <div class="station-legend-title">Power status</div>
        <div class="station-legend-row">
          <span class="station-legend-swatch status-none"></span>
          <span>No plug</span>
          <span>No data</span>
        </div>
        <div class="station-legend-row">
          <span class="station-legend-swatch status-idle"></span>
          <span>Idle / off</span>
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
          <span>&gt; ${POWER_STATUS_THRESHOLDS.issueAboveW} W or offline</span>
        </div>
        <div class="station-legend-split">
          <span class="workstation-node-parts" aria-hidden="true">
            ${COMPONENTS.map((c) => `<span class="workstation-node-part status-none">${c.short[0]}</span>`).join("")}
          </span>
          <span>Split station: one dot per instrument
            (${COMPONENTS.map((c) => c.label.toLowerCase()).join(", ")})</span>
        </div>
      </section>
      <section class="info-block">
        <div class="info-note">
          Each station shows the live reading of the smart plug allocated
          to it. Click a station to switch it, change its plug, or split it
          so each instrument has its own plug.
        </div>
      </section>
    </aside>
  `;

  let layer: StationLayer | null = null;
  let selected: string | null = null;
  const panel = mountStationPanel(
    root.querySelector<HTMLElement>("#twin-station")!,
    (stationId) => {
      selected = stationId;
      layer?.select(stationId);
    },
  );

  const allocated = root.querySelector<HTMLElement>("#twin-allocated")!;
  onPlugs((s) => {
    const n = stationStates(s).filter((st) => st.plugCount > 0).length;
    allocated.textContent = `${n} of ${STATION_COUNT}`;
  });

  const viewerEl = root.querySelector<HTMLElement>("#viewer");
  if (!viewerEl) throw new Error("#viewer not found in twin page");

  const handles = await bootViewer(viewerEl);
  const loaded = await loadIfc(handles);
  if (loaded) {
    const fragments = handles.components.get(OBC.FragmentsManager);
    await applyArchitecturalStyling(loaded.model, fragments.core);
    // Attach table summaries and IFC-positioned workstation labels after
    // the model geometry is styled.
    layer = await mountStationLayer(
      {
        overlayGroup: handles.overlayGroup,
        fragments: fragments.core,
        onSelect: (stationId) => {
          selected = stationId;
          panel.show(stationId);
        },
      },
      loaded.model,
    );
    // A station picked from the panel while the model was loading.
    if (selected) layer?.select(selected);
  }
}
