/**
 * Marker layer: one floating sphere + HTML label per load.
 *
 * Each marker's colour and label come from the CIRCUIT-level state in
 * the WebSocket message (`state.circuits[markerCircuit].source` and
 * `power_w`). The per-load on/off in `state.loads` is shown by the
 * panel's button styling, not by the marker -- the marker reflects
 * "is this circuit live, and how loaded is it", which is what the
 * simulator actually publishes.
 */

import * as THREE from "three";
import markersConfig from "./config/markers.json" with { type: "json" };
import type { ViewerHandles } from "./viewer";
import { CSS2DObject } from "./viewer";
import type { CircuitId, SimState, SourceState } from "./websocket";
import { COLOURS } from "./colours";

interface MarkerConfig {
  id: string;
  label: string;
  circuit: CircuitId;
  position: { x: number; y: number; z: number };
}

interface Marker {
  cfg: MarkerConfig;
  mesh: THREE.Mesh;
  material: THREE.MeshBasicMaterial;
  labelEl: HTMLDivElement;
  pillEl: HTMLSpanElement;
  textEl: HTMLSpanElement;
}

const SPHERE_RADIUS = 0.08;

export class MarkerLayer {
  private readonly markers: Marker[] = [];
  private readonly handles: ViewerHandles;

  constructor(handles: ViewerHandles) {
    this.handles = handles;
    for (const cfg of markersConfig as MarkerConfig[]) {
      this.markers.push(this.makeMarker(cfg));
    }
  }

  /** Show or hide every marker on a given circuit. Each marker is
   * tagged with its circuit at construction (from markers.json), so
   * the lookup is a flat scan. The CSS2DObject label is a child of
   * the sphere mesh, so its visibility follows automatically. */
  setCircuitVisible(circuitId: CircuitId, visible: boolean): void {
    for (const m of this.markers) {
      if (m.cfg.circuit === circuitId) m.mesh.visible = visible;
    }
  }

  /** Move markers to real world positions (e.g. computed from the
   * loaded IFC's meshes). Markers whose id is not in the map keep
   * their original placeholder coordinate. */
  reposition(positions: Map<string, THREE.Vector3>): void {
    let moved = 0;
    for (const m of this.markers) {
      const p = positions.get(m.cfg.id);
      if (!p) continue;
      m.mesh.position.copy(p);
      moved++;
    }
    if (moved > 0) {
      console.info(`MarkerLayer: repositioned ${moved} marker(s) to IFC centroids`);
    }
  }

  /** Push a fresh state snapshot into the markers. */
  update(state: SimState): void {
    for (const m of this.markers) {
      const cs = state.circuits[m.cfg.circuit];
      const source: SourceState = cs?.source ?? "off";
      const power = cs?.power_w ?? 0;
      m.material.color.setHex(COLOURS[source]);
      m.pillEl.textContent = source;
      m.pillEl.className = `src-pill ${source}`;
      m.textEl.textContent = `${m.cfg.label} · ${power.toFixed(0)} W`;
    }
  }

  private makeMarker(cfg: MarkerConfig): Marker {
    const geo = new THREE.SphereGeometry(SPHERE_RADIUS, 16, 12);
    const material = new THREE.MeshBasicMaterial({
      color: COLOURS.off,
      depthTest: false,        // markers always visible through walls
      transparent: true,
      opacity: 0.95,
    });
    const mesh = new THREE.Mesh(geo, material);
    mesh.position.set(cfg.position.x, cfg.position.y, cfg.position.z);
    mesh.renderOrder = 999;    // draw last so they sit on top
    mesh.name = `marker:${cfg.id}`;
    this.handles.markerLayer.add(mesh);

    // HTML label, hung above the sphere.
    const labelEl = document.createElement("div");
    labelEl.className = "marker-label";

    const pillEl = document.createElement("span");
    pillEl.className = "src-pill off";
    pillEl.textContent = "off";
    labelEl.appendChild(pillEl);

    const textEl = document.createElement("span");
    textEl.textContent = `${cfg.label} · 0 W`;
    labelEl.appendChild(textEl);

    const labelObj = new CSS2DObject(labelEl);
    labelObj.position.set(0, SPHERE_RADIUS * 1.5, 0);
    mesh.add(labelObj);

    return { cfg, mesh, material, labelEl, pillEl, textEl };
  }
}
