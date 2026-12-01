/**
 * Area labels on the Digital Twin page: the DSL Lab and the VLC Room.
 *
 * The DSL Lab is the work area by the VLC room in the lab's north-east
 * pocket, and the VLC Room the room itself (vlcRoomInLab.ts). Like a
 * table, each has one summary label; clicking it shows a label by each of
 * its devices (the DSL Lab's two monitors and oscilloscope; the room's
 * mains supply, UPS, PC, monitor and lights). Each device is fed by its
 * own smart plug and shows that plug's state, in the same colours and
 * under the same label filter as the stations; a link in the room's power
 * chain describes itself by its supply ("On UPS battery"). Clicking a
 * device selects it, which opens it in the twin's station panel
 * (stationPanel.ts) to switch it or pick its plug.
 */

import * as THREE from "three";
import { CSS2DObject } from "three/examples/jsm/renderers/CSS2DRenderer.js";

import {
  AREAS,
  areaStates,
  formatWatts,
  overallStatus,
  type AreaDeviceState,
  type AreaId,
} from "./data/workstations";
import { onPlugs } from "./plugsClient";
import { SUMMARY_WORDS, setStatusClass, type LabelFilter } from "./stationLayer";
import { STATUSES } from "./statusSettings";
import type { AreaAnchors } from "./vlcRoomInLab";

export interface AreaLayerHost {
  overlayGroup: THREE.Group;
  /** Called with the area's bounds when its label is opened, and null
   * when it is closed. */
  onOpen?: (box: THREE.Box3 | null) => void;
  /** Called when the user clicks a device label. */
  onSelect?: (deviceId: string) => void;
}

export interface AreaLayer {
  /** Highlight a device and open the area, or clear the highlight (for
   * null or any id that is not one of this area's devices). */
  select(id: string | null): void;
  /** Limit which device labels are shown. */
  setFilter(filter: LabelFilter): void;
}

interface DeviceMarker {
  id: string;
  object: CSS2DObject;
  element: HTMLElement;
  state: AreaDeviceState | null;
}

export function mountAreaLayer(host: AreaLayerHost, areaId: AreaId, anchors: AreaAnchors): AreaLayer {
  const area = AREAS.find((a) => a.id === areaId)!;
  const devices = area.devices;
  const label = document.createElement("div");
  label.className = "station-node status-none";
  label.innerHTML = `
    <button class="station-node-summary" type="button" aria-expanded="false"
            aria-label="Show ${area.label}'s ${devices.length} devices">
      <span class="station-node-dot" aria-hidden="true"></span>
      <span class="station-node-name">${area.label}</span>
      <span class="station-node-count">no plugs</span>
      <span class="station-node-power">—</span>
      <svg class="station-node-chevron" viewBox="0 0 12 12" aria-hidden="true">
        <path d="M2.5 4.25 6 7.75l3.5-3.5" />
      </svg>
    </button>
  `;
  stopCameraEvents(label);
  const button = label.querySelector<HTMLButtonElement>(".station-node-summary")!;
  const labelObject = new CSS2DObject(label);
  labelObject.name = `${area.id}-area-overlay`;
  labelObject.position.copy(anchors.label);
  host.overlayGroup.add(labelObject);

  const markers = devices.map((device): DeviceMarker => {
    const element = document.createElement("button");
    element.type = "button";
    element.className = "workstation-node status-none";
    element.hidden = true;
    element.setAttribute("aria-label", `${device.label}, No plug. Open in the station panel`);
    element.innerHTML = `
      <span class="workstation-node-dot" aria-hidden="true"></span>
      <span class="workstation-node-name">${device.label}</span>
      <span class="workstation-node-power">No plug</span>
    `;
    stopCameraEvents(element);
    const object = new CSS2DObject(element);
    object.name = `${device.id}-overlay`;
    object.position.copy(anchors.devices[device.id]);
    object.visible = false;
    host.overlayGroup.add(object);
    return { id: device.id, object, element, state: null };
  });

  let expanded = false;
  let selectedMarker: DeviceMarker | null = null;
  let filter: LabelFilter = { statuses: new Set(STATUSES), showAll: false };

  const applyVisibility = () => {
    let anyShown = false;
    for (const marker of markers) {
      const match = filter.statuses.has(marker.state?.status ?? "none");
      // The selected device always stays visible, even when filtered out.
      const visible = marker === selectedMarker || (match && (expanded || filter.showAll));
      marker.object.visible = visible;
      marker.element.hidden = !visible;
      anyShown ||= match || marker === selectedMarker;
    }
    labelObject.visible = anyShown;
    label.hidden = !anyShown;
  };

  const expand = (open: boolean) => {
    if (open === expanded) return;
    expanded = open;
    label.classList.toggle("expanded", expanded);
    button.setAttribute("aria-expanded", String(expanded));
    button.setAttribute("aria-label", `${expanded ? "Hide" : "Show"} ${area.label}'s ${devices.length} devices`);
    host.onOpen?.(expanded ? anchors.box : null);
  };

  const select = (id: string | null) => {
    selectedMarker?.element.classList.remove("selected");
    selectedMarker = markers.find((m) => m.id === id) ?? null;
    if (selectedMarker) {
      selectedMarker.element.classList.add("selected");
      expand(true);
    }
    applyVisibility();
  };

  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    expand(!expanded);
    applyVisibility();
  });
  for (const marker of markers) {
    marker.element.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      select(marker.id);
      host.onSelect?.(marker.id);
    });
  }

  onPlugs((status) => {
    const states = areaStates(status, areaId);
    const overall = overallStatus(states);
    const count = states.filter((s) => s.status === overall).length;
    const readings = states.filter((s) => s.powerW !== null);
    const total = readings.length ? readings.reduce((sum, s) => sum + (s.powerW ?? 0), 0) : null;
    setStatusClass(label, overall);
    label.querySelector(".station-node-count")!.textContent =
      overall === "none" ? "no plugs" : `${count} ${SUMMARY_WORDS[overall]}`;
    label.querySelector(".station-node-power")!.textContent = formatWatts(total);

    states.forEach((state, i) => {
      const marker = markers[i];
      marker.state = state;
      setStatusClass(marker.element, state.status);
      marker.element.querySelector(".workstation-node-power")!.textContent =
        state.powerW === null ? state.detail : formatWatts(state.powerW);
      marker.element.setAttribute(
        "aria-label",
        `${state.device.label}, ${state.detail}` +
          `${state.powerW === null ? "" : `, ${formatWatts(state.powerW)}`}. Open in the station panel`,
      );
    });
    applyVisibility();
  });

  return {
    select,
    setFilter(next) {
      filter = next;
      applyVisibility();
    },
  };
}

/** Keep clicks, drags and scrolls on a label from moving the 3D camera. */
function stopCameraEvents(element: HTMLElement): void {
  for (const eventName of ["pointerdown", "pointerup", "dblclick", "wheel"]) {
    element.addEventListener(eventName, (event) => event.stopPropagation());
  }
}
