/**
 * VLC room in 3D, opened from the VLC Room page and the lab's Digital Twin.
 *
 * The LightNet-Sense room model (from the team's Blender reconstruction)
 * with the measured sensing installation overlaid and kept live:
 *
 *   - the seven wall photodiodes, coloured by whether their current window
 *     passes the position model's quality checks
 *   - the position model's standing marks on the floor
 *   - the light-sensing prediction, when live prediction is running
 *   - the people the ceiling camera tracks; someone who settles by the
 *     desk is sat in the chair, which moves to where they sit
 *   - the desk with its PC, UPS, monitor, keyboard, mouse and chair, the
 *     floor socket behind the west tarp that the mains supply comes in from
 *     and the cables between them (vlcRoomDesk.ts), coloured by the room's
 *     power chain
 *
 * Each electrical component, the room lights included, has a label with its
 * plug's state; clicking it opens the station panel in the sidebar to
 * switch it or pick its plug. The ceiling slab is hidden by default so the
 * room reads from above. The model's ladder and its two ceiling light
 * panels are left out: neither is in the room.
 */

import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";

import { PHOTODIODES, ROOM, ROOM_MODEL } from "../data/vlcRoom";
import { areaStates, formatWatts, type AreaDeviceState } from "../data/workstations";
import { onPlugs, type PlugStatus } from "../plugsClient";
import { cameraFrameHtml, mountRoomCamera } from "../roomCamera";
import { setStatusClass } from "../stationLayer";
import { mountStationPanel } from "../stationPanel";
import { buildRoomDesk, DESK, SUPPLY_COLOURS } from "../vlcRoomDesk";
import { bootViewer, CSS2DObject, type ViewerHandles } from "../viewer";
import {
  channelUsable,
  compareEstimates,
  comparisonHtml,
  escapeHtml as esc,
  headingText,
  onVlc,
  vlcUnreachable,
  type VlcMark,
  type VlcStatus,
  type VlcTrack,
} from "../vlcClient";

const COLOURS = {
  usable: 0x22c55e,
  poor: 0xf59e0b,
  stale: 0xef4444,
  unfitted: 0x9ca3af,
  mark: 0x1b99d6,
  prediction: 0x22d3ee,
  camera: 0xf97316,
};

/** A blocky figure (about 1.7 m standing), facing north (+Z), that can
 * stand or sit (on a seat 0.5 m high centred on its origin, arms forward
 * to a desk). */
function blockFigure(material: THREE.Material): { figure: THREE.Group; setSeated(seated: boolean): void } {
  const figure = new THREE.Group();
  const standing = new THREE.Group();
  const seated = new THREE.Group();
  const block = (to: THREE.Group, w: number, h: number, d: number, x: number, y: number, z = 0) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    to.add(mesh);
  };
  for (const side of [-1, 1]) {
    block(standing, 0.13, 0.8, 0.16, side * 0.085, 0.4);          // leg
    block(standing, 0.1, 0.6, 0.13, side * 0.25, 1.1);            // arm
    block(seated, 0.13, 0.14, 0.46, side * 0.085, 0.58, 0.12);    // thigh
    block(seated, 0.12, 0.52, 0.14, side * 0.085, 0.26, 0.31);    // shin
    block(seated, 0.1, 0.34, 0.13, side * 0.25, 1.0, -0.06);      // upper arm
    block(seated, 0.09, 0.09, 0.34, side * 0.23, 0.82, 0.1);      // forearm
  }
  block(standing, 0.38, 0.6, 0.22, 0, 1.1);         // torso
  block(standing, 0.24, 0.24, 0.24, 0, 1.55);       // head
  block(seated, 0.38, 0.58, 0.22, 0, 0.93, -0.08);  // torso
  block(seated, 0.24, 0.24, 0.24, 0, 1.36, -0.06);  // head
  seated.visible = false;
  figure.add(standing, seated);
  return {
    figure,
    setSeated(on) {
      standing.visible = !on;
      seated.visible = on;
    },
  };
}

/** Sitting: a track that has stayed put this long in the chair's area in
 * front of the desk is sat in the chair. */
const SIT_AFTER_SECONDS = 2.5;
/** It stands up once it is this far from where it sat down. */
const STAND_DISTANCE = 0.35;
/** The chair's area: in front of the desk's long (east) edge. */
const SEAT_AREA = {
  x: [DESK.frontX - 0.8, DESK.frontX + 0.1],
  z: [DESK.z - DESK.frontLength / 2 - 0.15, DESK.z + DESK.frontLength / 2 + 0.15],
};
/** Seat centre limits, so the chair never runs into the desk. */
const SEAT_LIMITS = {
  x: [DESK.frontX - 0.6, DESK.frontX - 0.22],
  z: [DESK.z - DESK.frontLength / 2 + 0.2, DESK.z + DESK.frontLength / 2 - 0.2],
};
const clamp = (v: number, [lo, hi]: number[]) => Math.min(hi, Math.max(lo, v));

/** Marks a figure's front: a nose on the head and an arrow on the floor,
 * both pointing +Z. Hidden while the heading is unknown. */
function facingMarker(material: THREE.Material): THREE.Group {
  const marker = new THREE.Group();
  const nose = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.06, 0.06), material);
  nose.position.set(0, 1.55, 0.15);
  const arrow = new THREE.Shape();
  arrow.moveTo(-0.14, 0.22);
  arrow.lineTo(0, 0.5);
  arrow.lineTo(0.14, 0.22);
  arrow.closePath();
  const floor = new THREE.Mesh(new THREE.ShapeGeometry(arrow), material);
  // The shape is drawn in x-y; laying it flat turns its +y into +Z.
  floor.rotation.x = Math.PI / 2;
  floor.position.y = 0.02;
  marker.add(nose, floor);
  return marker;
}
const TOGGLES_KEY = "room.toggles";

/** The kinds of label in the room view, each switched on its own. */
const LABEL_KINDS = [
  ["diodes", "Photodiodes (BPW34)"],
  ["plugs", "Plugs and power"],
  ["marks", "Standing marks"],
  ["people", "Tracked people"],
] as const;
type LabelKind = (typeof LABEL_KINDS)[number][0];
type LabelToggles = Record<LabelKind, boolean>;

let mounted = false;

export async function mountRoomPage(root: HTMLElement): Promise<void> {
  if (mounted) return;
  mounted = true;

  const toggles = loadToggles();
  root.classList.add("page-twin", "page-room");
  root.innerHTML = `
    <div id="viewer">
      <div class="label-filter room-label-filter">
        <button class="label-filter-toggle" type="button" aria-expanded="false"
                aria-controls="room-label-menu">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8Z" />
            <circle cx="8" cy="8" r="2" />
          </svg>
          <span>Labels</span>
          <span class="label-filter-summary">All</span>
          <svg class="label-filter-chevron" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M2.5 4.25 6 7.75l3.5-3.5" />
          </svg>
        </button>
        <div class="label-filter-menu" id="room-label-menu" role="group"
             aria-label="Label visibility" hidden>
          <div class="station-legend-title">Label visibility</div>
          ${LABEL_KINDS.map(([kind, text]) => `
            <label class="label-filter-row room-label-row">
              <input type="checkbox" data-label="${kind}" ${toggles.labels[kind] ? "checked" : ""}>
              <span>${text}</span>
            </label>`).join("")}
        </div>
      </div>
    </div>
    <aside id="twin-info">
      <header>
        <div>
          <div class="page-sub">Model</div>
          <h2 class="twin-title">VLC room · LightNet-Sense</h2>
        </div>
      </header>
      <div class="twin-vlc-links">
        <a class="btn" href="#/twin">‹ Lab twin</a>
        <a class="btn" href="#/sensing">Sensing</a>
      </div>
      <section class="info-block" aria-label="Room power">
        <div class="station-legend-title">Power · mains → UPS → PC and monitor</div>
        <div id="room-power" class="room-power-mode supply-unknown">Waiting for the Pi…</div>
        <div id="room-power-detail" class="muted"></div>
      </section>
      <section class="info-block" id="room-station" aria-label="Selected component"></section>
      <section class="info-block" aria-label="Light-sensing position">
        <div class="station-legend-title">Light-sensing position</div>
        <div id="room-position" class="vlc-pred muted">Waiting for the Pi…</div>
      </section>
      <section class="info-block" aria-label="Camera compared with light sensing">
        <div class="station-legend-title">Camera vs light sensing</div>
        <div id="room-compare" class="muted">Waiting for the Pi…</div>
      </section>
      <section class="info-block room-camera" aria-label="Room camera">
        <div class="station-legend-title">Room camera</div>
        ${cameraFrameHtml()}
      </section>
      <section class="info-block station-legend" aria-label="Legend">
        <div class="station-legend-title">Legend</div>
        ${legendRow(COLOURS.usable, "Photodiode at full rate")}
        ${legendRow(COLOURS.poor, "Photodiode losing samples")}
        ${legendRow(COLOURS.stale, "Receiver board not reporting")}
        ${legendRow(COLOURS.mark, "Standing mark")}
        ${legendRow(COLOURS.prediction, "Light-sensing prediction")}
        ${legendRow(COLOURS.camera, "Person tracked by the camera")}
        ${legendRow(SUPPLY_COLOURS.mains, "Cable on mains")}
        ${legendRow(SUPPLY_COLOURS.battery, "Cable on UPS battery")}
        ${legendRow(SUPPLY_COLOURS.none, "Cable with no power")}
        ${legendRow(SUPPLY_COLOURS.unknown, "Cable not monitored")}
      </section>
      <section class="info-block room-toggles">
        <label><input type="checkbox" data-toggle="ceiling" ${toggles.ceiling ? "checked" : ""}> Show ceiling</label>
      </section>
      <section class="info-block">
        <div class="info-row"><span class="info-key">Source</span><span class="info-val"><code>models/vlc-room.glb</code></span></div>
        <div class="info-row"><span class="info-key">Room</span><span class="info-val">${ROOM.width} × ${ROOM.depth} × ${ROOM.height} m</span></div>
        <div class="info-row"><span class="info-key">Receivers live</span><span class="info-val" id="room-rx">—</span></div>
      </section>
      <section class="info-block">
        <div class="info-note">
          A person standing in the room shadows some of the light reaching
          the photodiodes. The position model matches that pattern to the
          nearest trained mark;
          train it and start live prediction on the Sensing page.
        </div>
      </section>
    </aside>`;

  mountRoomCamera(root.querySelector<HTMLElement>(".room-camera")!);

  const viewerEl = root.querySelector<HTMLElement>("#viewer")!;
  const handles = await bootViewer(viewerEl);
  const { ceiling } = await loadRoom(handles);
  const devices = mountDevices(root, handles);
  const overlay = buildOverlay(handles.overlayGroup, devices.chair);

  const filter = root.querySelector<HTMLElement>(".room-label-filter")!;
  const apply = () => {
    const t = readToggles(root);
    for (const obj of ceiling) obj.visible = t.ceiling;
    overlay.setLabels(t.labels);
    devices.setLabels(t.labels.plugs);
    const shown = LABEL_KINDS.filter(([kind]) => t.labels[kind]).length;
    filter.querySelector(".label-filter-summary")!.textContent =
      shown === LABEL_KINDS.length ? "All" : shown === 0 ? "None" : `${shown} of ${LABEL_KINDS.length}`;
    filter.classList.toggle("filtered", shown < LABEL_KINDS.length);
    try { localStorage.setItem(TOGGLES_KEY, JSON.stringify(t)); } catch { /* not remembered */ }
  };
  root.querySelector(".room-toggles")!.addEventListener("change", apply);
  filter.addEventListener("change", apply);
  mountLabelMenu(filter);
  apply();

  onVlc((s) => {
    if (!s) return;
    overlay.update(s);
    renderAside(root, s);
  });
}

function legendRow(colour: number, label: string): string {
  return `<div class="station-legend-row">
    <span class="station-legend-swatch" style="background:#${colour.toString(16).padStart(6, "0")}"></span>
    <span>${label}</span><span></span></div>`;
}

interface Toggles { ceiling: boolean; labels: LabelToggles }

function loadToggles(): Toggles {
  const all = Object.fromEntries(LABEL_KINDS.map(([kind]) => [kind, true])) as LabelToggles;
  try {
    const saved = JSON.parse(localStorage.getItem(TOGGLES_KEY) ?? "{}");
    // Older pages saved one switch for every label.
    const labels = typeof saved.labels === "boolean"
      ? Object.fromEntries(LABEL_KINDS.map(([kind]) => [kind, saved.labels])) as LabelToggles
      : { ...all, ...(saved.labels ?? {}) };
    return { ceiling: saved.ceiling === true, labels };
  } catch {
    return { ceiling: false, labels: all };
  }
}

function readToggles(root: HTMLElement): Toggles {
  const on = (selector: string) => root.querySelector<HTMLInputElement>(selector)!.checked;
  return {
    ceiling: on("[data-toggle='ceiling']"),
    labels: Object.fromEntries(LABEL_KINDS.map(([kind]) => [kind, on(`[data-label='${kind}']`)])) as LabelToggles,
  };
}

/** Open and close the floating label menu (as on the lab twin page). */
function mountLabelMenu(section: HTMLElement): void {
  const toggle = section.querySelector<HTMLButtonElement>(".label-filter-toggle")!;
  const menu = section.querySelector<HTMLElement>(".label-filter-menu")!;
  const setOpen = (open: boolean) => {
    menu.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    section.classList.toggle("open", open);
  };
  toggle.addEventListener("click", () => setOpen(!section.classList.contains("open")));
  // Close on a click anywhere else (capture phase: the 3D labels stop
  // their clicks from bubbling), or on Escape.
  document.addEventListener("pointerdown", (e) => {
    if (!menu.hidden && !section.contains(e.target as Node)) setOpen(false);
  }, true);
  section.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !menu.hidden) {
      setOpen(false);
      toggle.focus();
    }
  });
  // Keep clicks, drags and scrolls here from moving the 3D camera.
  for (const eventName of ["pointerdown", "pointerup", "dblclick", "wheel"]) {
    section.addEventListener(eventName, (event) => event.stopPropagation());
  }
}

// ---------------------------------------------------------------------
// Room model
// ---------------------------------------------------------------------

/** Load the room and frame it; returns the ceiling objects for the toggle. */
async function loadRoom(handles: ViewerHandles): Promise<{ ceiling: THREE.Object3D[] }> {
  const ceiling: THREE.Object3D[] = [];
  try {
    const gltf = await new GLTFLoader().loadAsync(ROOM_MODEL.url);
    const model = gltf.scene;
    model.scale.set(...ROOM_MODEL.scale);
    const removed: THREE.Object3D[] = [];
    model.traverse((child) => {
      // GLTFLoader turns spaces into underscores.
      const name = child.name.replace(/_/g, " ");
      if (ROOM_MODEL.absent.some((pattern) => pattern.test(name))) removed.push(child);
      else if (name.startsWith("Ceiling")) ceiling.push(child);
      if (child instanceof THREE.Mesh) {
        child.castShadow = true;
        child.receiveShadow = true;
      }
    });
    for (const child of removed) child.removeFromParent();
    handles.scene.add(model);
  } catch (err) {
    console.error(`Could not load ${ROOM_MODEL.url}`, err);
  }

  // View from above the south-east corner (east is -X, south is -Z).
  const controls = handles.world.camera.controls;
  await controls.setLookAt(-3.4, 5.6, -5.2, 0, 0.6, 0, false);
  controls.minDistance = 1;
  controls.maxDistance = 16;
  controls.setBoundary(new THREE.Box3(
    new THREE.Vector3(-ROOM.width, -1, -ROOM.depth),
    new THREE.Vector3(ROOM.width, ROOM.height + 2, ROOM.depth),
  ));
  return { ceiling };
}

// ---------------------------------------------------------------------
// Desk, electrical components and lights
// ---------------------------------------------------------------------

interface Devices {
  setLabels(on: boolean): void;
  /** The desk's chair, which camera-tracked people sit in. */
  chair: THREE.Group;
}

/** The desk and its components, their labels and the sidebar's power
 * summary and station panel, all following the plugs. */
function mountDevices(root: HTMLElement, handles: ViewerHandles): Devices {
  const desk = buildRoomDesk();
  handles.scene.add(desk.group);

  let selected: string | null = null;
  const panel = mountStationPanel(root.querySelector<HTMLElement>("#room-station")!, (id) => {
    selected = id;
    highlight();
  });

  const markers = new Map<string, { element: HTMLButtonElement; object: CSS2DObject }>();
  for (const [id, position] of Object.entries(desk.anchors)) {
    const element = document.createElement("button");
    element.type = "button";
    element.className = "workstation-node status-none";
    element.innerHTML = `
      <span class="workstation-node-dot" aria-hidden="true"></span>
      <span class="workstation-node-name"></span>
      <span class="workstation-node-power">No plug</span>`;
    for (const eventName of ["pointerdown", "pointerup", "dblclick", "wheel"]) {
      element.addEventListener(eventName, (event) => event.stopPropagation());
    }
    element.addEventListener("click", (event) => {
      event.preventDefault();
      selected = id;
      highlight();
      panel.show(id);
    });
    const object = new CSS2DObject(element);
    object.position.copy(position);
    handles.overlayGroup.add(object);
    markers.set(id, { element, object });
  }
  const highlight = () => {
    for (const [id, m] of markers) m.element.classList.toggle("selected", id === selected);
  };

  const setLabel = (d: AreaDeviceState) => {
    const m = markers.get(d.device.id);
    if (!m) return;
    setStatusClass(m.element, d.status);
    m.element.querySelector(".workstation-node-name")!.textContent = d.device.label;
    const supply = d.chain?.supply === "battery" ? " · battery" : "";
    m.element.querySelector(".workstation-node-power")!.textContent =
      (d.powerW === null ? d.detail : formatWatts(d.powerW)) + supply;
    m.element.title = d.detail;
    m.element.setAttribute("aria-label", `${d.device.label}, ${d.detail}. Open in the sidebar`);
  };

  const update = (s: PlugStatus | null) => {
    desk.update(s);
    for (const d of areaStates(s, "vlc")) setLabel(d);
    renderPower(root, s);
  };
  onPlugs(update);

  return {
    chair: desk.chair,
    setLabels(on) {
      for (const m of markers.values()) m.object.visible = on;
    },
  };
}

const MODE_TEXT = {
  unmonitored: ["No plugs allocated", "unknown"],
  mains: ["On mains", "mains"],
  battery: ["On UPS battery: mains lost", "battery"],
  ups_lost: ["UPS output lost", "none"],
  blackout: ["No power", "none"],
  unknown: ["Partly monitored", "unknown"],
} as const;

function renderPower(root: HTMLElement, s: PlugStatus | null): void {
  const mode = root.querySelector<HTMLElement>("#room-power")!;
  const detail = root.querySelector<HTMLElement>("#room-power-detail")!;
  const chain = s?.power_chain;
  if (!chain) {
    mode.className = "room-power-mode supply-unknown";
    mode.textContent = s ? "Not reported by this server" : "Waiting for the Pi…";
    detail.textContent = "";
    return;
  }
  const [text, supply] = MODE_TEXT[chain.mode];
  mode.className = `room-power-mode supply-${supply}`;
  mode.textContent = text;
  detail.textContent = chain.mode === "unmonitored"
    ? "Allocate plugs to the main power socket, UPS, PC and monitor (click their labels) to follow the room's power."
    : chain.alerts.map((a) => a.text).join(" ") || "Every monitored link has power.";
}

// ---------------------------------------------------------------------
// Live overlay
// ---------------------------------------------------------------------

interface Overlay {
  update(s: VlcStatus): void;
  setLabels(on: LabelToggles): void;
}

function label(text: string, cls: string): CSS2DObject {
  const el = document.createElement("div");
  el.className = `vlc-label ${cls}`;
  el.textContent = text;
  return new CSS2DObject(el);
}

function buildOverlay(group: THREE.Group, chair: THREE.Group): Overlay {
  const labels: { kind: "diodes" | "marks" | null; obj: CSS2DObject }[] = [];
  const addLabel = (parent: THREE.Object3D, obj: CSS2DObject, y: number, kind: "diodes" | "marks" | null) => {
    obj.position.set(0, y, 0);
    parent.add(obj);
    labels.push({ kind, obj });
    return obj;
  };
  let shown: LabelToggles = { diodes: true, plugs: true, marks: true, people: true };

  // Photodiodes.
  const diodes = new Map<string, { mat: THREE.MeshStandardMaterial; text: CSS2DObject; base: string }>();
  for (const [key, pd] of Object.entries(PHOTODIODES)) {
    const mat = new THREE.MeshStandardMaterial({ color: COLOURS.stale });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.09, 0.09), mat);
    mesh.position.set(...pd.position);
    group.add(mesh);
    diodes.set(key, { mat, text: addLabel(mesh, label(pd.label, "vlc-label-pd"), 0.14, "diodes"), base: pd.label });
  }

  // Standing marks, built when the server first lists them.
  const marks = new THREE.Group();
  group.add(marks);
  let marksKey = "";
  const buildMarks = (list: VlcMark[]) => {
    const key = JSON.stringify(list);
    if (key === marksKey) return;
    marksKey = key;
    marks.clear();
    for (const m of list) {
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(0.22, 0.28, 48),
        new THREE.MeshBasicMaterial({ color: COLOURS.mark, side: THREE.DoubleSide }));
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(m.x, 0.015, m.z);
      marks.add(ring);
      const holder = new THREE.Object3D();
      holder.position.set(m.x, 0, m.z);
      marks.add(holder);
      const text = addLabel(holder, label(m.label, "vlc-label-mark"), 0.05, "marks");
      text.visible = shown.marks;
    }
  };

  // Prediction: a translucent standing figure at the predicted mark.
  const figure = new THREE.Group();
  const body = new THREE.Mesh(
    new THREE.CapsuleGeometry(0.2, 1.2, 6, 16),
    new THREE.MeshStandardMaterial({ color: COLOURS.prediction, transparent: true, opacity: 0.45 }));
  body.position.y = 0.8;
  figure.add(body);
  const halo = new THREE.Mesh(
    new THREE.RingGeometry(0.3, 0.36, 48),
    new THREE.MeshBasicMaterial({ color: COLOURS.prediction, side: THREE.DoubleSide }));
  halo.rotation.x = -Math.PI / 2;
  halo.position.y = 0.02;
  figure.add(halo);
  const figureText = addLabel(figure, label("", "vlc-label-pred"), 1.75, null);
  figure.visible = false;
  group.add(figure);

  // Camera-tracked people: one block figure per confirmed track.
  const cameraPeople = new Map<string, {
    figure: THREE.Group; facing: THREE.Group; text: CSS2DObject; mat: THREE.MeshStandardMaterial;
    setSeated(on: boolean): void;
  }>();
  // Who sits in the chair, and where they sat down.
  let sitter: { id: string; x: number; z: number } | null = null;
  const sitsDown = (t: VlcTrack) =>
    (t.stillSeconds ?? 0) >= SIT_AFTER_SECONDS
    && t.position.x >= SEAT_AREA.x[0] && t.position.x <= SEAT_AREA.x[1]
    && t.position.z >= SEAT_AREA.z[0] && t.position.z <= SEAT_AREA.z[1];
  const updateCameraPeople = (s: VlcStatus) => {
    const tracks = s.people?.tracks ?? [];
    const live = new Set(tracks.map((t) => t.id));
    for (const [id, entry] of cameraPeople) {
      if (!live.has(id)) {
        group.remove(entry.figure);
        entry.text.element.remove();
        cameraPeople.delete(id);
      }
    }
    // One person at a time sits in the chair; they stand once they move away.
    if (sitter) {
      const t = tracks.find((tr) => tr.id === sitter!.id);
      if (!t || Math.hypot(t.position.x - sitter.x, t.position.z - sitter.z) > STAND_DISTANCE) sitter = null;
    }
    if (!sitter) {
      const t = tracks.find(sitsDown);
      if (t) {
        sitter = { id: t.id, x: t.position.x, z: t.position.z };
        // The chair rolls to where they sit, facing the desk.
        chair.position.set(clamp(t.position.x, SEAT_LIMITS.x), 0, clamp(t.position.z, SEAT_LIMITS.z));
        chair.rotation.y = 0;
      }
    }
    for (const track of tracks) {
      let entry = cameraPeople.get(track.id);
      if (!entry) {
        const mat = new THREE.MeshStandardMaterial({ color: COLOURS.camera, transparent: true });
        const { figure: fig, setSeated } = blockFigure(mat);
        const facing = facingMarker(new THREE.MeshBasicMaterial({ color: COLOURS.camera, side: THREE.DoubleSide }));
        fig.add(facing);
        const text = label("", "vlc-label-camera");
        text.position.set(0, 1.85, 0);
        fig.add(text);
        group.add(fig);
        entry = { figure: fig, facing, text, mat, setSeated };
        cameraPeople.set(track.id, entry);
      }
      const seated = sitter?.id === track.id;
      entry.setSeated(seated);
      if (seated) {
        // In the chair, facing the desk (west, +X).
        entry.figure.position.set(chair.position.x, 0, chair.position.z);
        entry.figure.rotation.y = Math.PI / 2;
      } else {
        entry.figure.position.set(track.position.x, 0, track.position.z);
        entry.figure.rotation.y = track.heading?.rotationY ?? 0;
      }
      entry.facing.visible = track.heading !== null && !seated;
      entry.text.position.y = seated ? 1.65 : 1.85;
      // An occluded (predicted, not seen this frame) track fades.
      entry.mat.opacity = track.visibility === "observed" ? 1 : 0.4;
      entry.text.visible = shown.people;
      entry.text.element.textContent = `Camera · ${track.id.replace("person-", "person ")}`
        + (track.heading ? ` · facing ${headingText(track.heading).split(" · ")[0]}` : "")
        + (seated ? " · sitting at the desk" : "")
        + (track.visibility === "observed" ? "" : " (not seen)");
    }
  };

  return {
    update(s) {
      buildMarks(s.position.marks);
      updateCameraPeople(s);
      for (const [key, d] of diodes) {
        const [mac, side] = [key.slice(0, key.lastIndexOf(":")), key.slice(key.lastIndexOf(":") + 1)];
        const rx = s.receivers.find((r) => r.mac === mac);
        const pd = rx?.photodiodes.find((p) => p.side === side);
        let colour = COLOURS.stale;
        let text = `${d.base} · not reporting`;
        if (rx && pd && rx.status === "live" && !vlcUnreachable()) {
          const usable = channelUsable(rx, pd);
          colour = usable ? COLOURS.usable : COLOURS.poor;
          text = `${d.base} · ${pd.mv ?? "—"} mV${usable ? "" : ` · ${Math.round(pd.waveform.coverage_fraction * 100)}% received`}`;
        }
        d.mat.color.setHex(colour);
        d.text.element.textContent = text;
      }
      const pred = s.position.live.prediction;
      const mark = s.position.marks.find((m) => m.id === pred?.label);
      const show = !!(s.position.live.running && pred?.status === "live" && mark);
      // CSS2D labels follow only their own visibility, not their parent's.
      figure.visible = figureText.visible = show;
      if (show && mark && pred?.label) {
        figure.position.set(mark.x, 0, mark.z);
        figureText.element.textContent =
          `Light-sensing prediction · ${mark.label} · ${Math.round((pred.scores[pred.label] ?? 0) * 100)}%`;
      }
    },
    setLabels(on) {
      shown = on;
      for (const l of labels) if (l.kind) l.obj.visible = on[l.kind];
      for (const entry of cameraPeople.values()) entry.text.visible = on.people;
      // The prediction keeps its label: it is the point of the view.
      figureText.visible = figure.visible;
    },
  };
}

// ---------------------------------------------------------------------
// Sidebar
// ---------------------------------------------------------------------

function renderAside(root: HTMLElement, s: VlcStatus): void {
  root.querySelector<HTMLElement>("#room-compare")!.innerHTML = comparisonHtml(compareEstimates(s));
  const live = s.receivers.filter((r) => r.status === "live").length;
  root.querySelector<HTMLElement>("#room-rx")!.textContent = vlcUnreachable() ? "—" : `${live} of 4`;

  const box = root.querySelector<HTMLElement>("#room-position")!;
  const p = s.position;
  const pred = p.live.prediction;
  if (!p.live.running) {
    box.className = "vlc-pred muted";
    box.textContent = p.session?.model ? "Live prediction is off. Start it on the Sensing page."
      : "No trained model yet. Train one on the Sensing page.";
    return;
  }
  const mark = p.marks.find((m) => m.id === pred?.label);
  if (pred?.status !== "live" || !mark || !pred.label) {
    box.className = "vlc-pred muted";
    box.textContent = pred?.reason ?? "Collecting a fingerprint";
    return;
  }
  box.className = "vlc-pred";
  box.innerHTML = `
    <div class="vlc-pred-label">${esc(mark.label)}</div>
    ${p.marks.map((m) => {
      const v = pred.scores[m.id] ?? 0;
      return `<div class="vlc-score"><span>${esc(m.label)}</span>
        <span class="vlc-score-bar"><span style="width:${(v * 100).toFixed(0)}%"></span></span>
        <span class="num">${Math.round(v * 100)}%</span></div>`;
    }).join("")}
    <div class="muted">${esc(p.scope)}</div>`;
}
