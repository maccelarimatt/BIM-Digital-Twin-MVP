/**
 * VLC room in 3D, opened from the VLC Room page and the lab's Digital Twin.
 *
 * The LightNet-Sense room model (from the team's Blender reconstruction)
 * with the measured sensing installation overlaid and kept live:
 *
 *   - the six ceiling LED transmitters, lit while the ceiling ESP reports
 *     them, labelled with their current frequency
 *   - the seven wall photodiodes, coloured by whether their current window
 *     passes the position model's quality checks
 *   - the position model's standing marks on the floor
 *   - the light-sensing prediction, when live prediction is running
 *   - the desk with its PC, UPS, monitor, keyboard, mouse and chair, the
 *     mains socket outside the north wall and the cables between them
 *     (vlcRoomDesk.ts), coloured by the room's power chain
 *   - the room's two light fittings as one component on one plug, lit
 *     while it is switched on
 *
 * Each electrical component has a label with its plug's state; clicking it
 * opens the station panel in the sidebar to switch it or pick its plug.
 * The ceiling slab is hidden by default so the room reads from above; the
 * light fittings stay.
 */

import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";

import { LEDS, PHOTODIODES, ROOM, ROOM_MODEL } from "../data/vlcRoom";
import { areaStates, formatWatts, type AreaDeviceState } from "../data/workstations";
import { onPlugs, type PlugStatus } from "../plugsClient";
import { cameraFrameHtml, mountRoomCamera } from "../roomCamera";
import { setStatusClass } from "../stationLayer";
import { mountStationPanel } from "../stationPanel";
import { buildRoomDesk, SUPPLY_COLOURS } from "../vlcRoomDesk";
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
} from "../vlcClient";

const COLOURS = {
  ledLive: 0xffd34d,
  ledOff: 0x6b7280,
  usable: 0x22c55e,
  poor: 0xf59e0b,
  stale: 0xef4444,
  unfitted: 0x9ca3af,
  mark: 0x1b99d6,
  prediction: 0x22d3ee,
  camera: 0xf97316,
};

/** A blocky standing figure (about 1.7 m), facing north (+Z). */
function blockFigure(material: THREE.Material): THREE.Group {
  const figure = new THREE.Group();
  const block = (w: number, h: number, d: number, x: number, y: number) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
    mesh.position.set(x, y, 0);
    mesh.castShadow = true;
    figure.add(mesh);
  };
  block(0.13, 0.8, 0.16, -0.085, 0.4);   // legs
  block(0.13, 0.8, 0.16, 0.085, 0.4);
  block(0.38, 0.6, 0.22, 0, 1.1);        // torso
  block(0.1, 0.6, 0.13, -0.25, 1.1);     // arms
  block(0.1, 0.6, 0.13, 0.25, 1.1);
  block(0.24, 0.24, 0.24, 0, 1.55);      // head
  return figure;
}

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

let mounted = false;

export async function mountRoomPage(root: HTMLElement): Promise<void> {
  if (mounted) return;
  mounted = true;

  const toggles = loadToggles();
  root.classList.add("page-twin", "page-room");
  root.innerHTML = `
    <div id="viewer"></div>
    <aside id="twin-info">
      <header>
        <div>
          <div class="page-sub">Model</div>
          <h2 class="twin-title">VLC room · LightNet-Sense</h2>
        </div>
      </header>
      <div class="twin-vlc-links">
        <a class="btn" href="#/twin">‹ Lab twin</a>
        <a class="btn" href="#/sensing">Sensing &amp; LEDs</a>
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
        ${legendRow(COLOURS.ledLive, "Sensing LED, reporting")}
        ${legendRow(COLOURS.ledOff, "Sensing LED, no readback")}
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
        <label><input type="checkbox" data-toggle="labels" ${toggles.labels ? "checked" : ""}> Show labels</label>
        <label><input type="checkbox" data-toggle="paths" ${toggles.paths ? "checked" : ""}> Show LED-to-photodiode paths</label>
      </section>
      <section class="info-block">
        <div class="info-row"><span class="info-key">Source</span><span class="info-val"><code>models/vlc-room.glb</code></span></div>
        <div class="info-row"><span class="info-key">Room</span><span class="info-val">${ROOM.width} × ${ROOM.depth} × ${ROOM.height} m</span></div>
        <div class="info-row"><span class="info-key">Receivers live</span><span class="info-val" id="room-rx">—</span></div>
        <div class="info-row"><span class="info-key">LED frequency</span><span class="info-val" id="room-hz">—</span></div>
      </section>
      <section class="info-block">
        <div class="info-note">
          A person standing in the room shadows some LED-to-photodiode paths.
          The position model matches that pattern to the nearest trained mark;
          train it and start live prediction on the Sensing page.
        </div>
      </section>
    </aside>`;

  mountRoomCamera(root.querySelector<HTMLElement>(".room-camera")!);

  const viewerEl = root.querySelector<HTMLElement>("#viewer")!;
  const handles = await bootViewer(viewerEl);
  const { ceiling, lights } = await loadRoom(handles);
  const overlay = buildOverlay(handles.overlayGroup);
  const devices = mountDevices(root, handles, lights);

  const apply = () => {
    const t = readToggles(root);
    for (const obj of ceiling) obj.visible = t.ceiling;
    overlay.setLabels(t.labels);
    devices.setLabels(t.labels);
    overlay.setPaths(t.paths);
    try { localStorage.setItem(TOGGLES_KEY, JSON.stringify(t)); } catch { /* not remembered */ }
  };
  root.querySelector(".room-toggles")!.addEventListener("change", apply);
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

interface Toggles { ceiling: boolean; labels: boolean; paths: boolean }

function loadToggles(): Toggles {
  const fallback = { ceiling: false, labels: true, paths: false };
  try {
    return { ...fallback, ...JSON.parse(localStorage.getItem(TOGGLES_KEY) ?? "{}") };
  } catch {
    return fallback;
  }
}

function readToggles(root: HTMLElement): Toggles {
  const on = (name: string) => root.querySelector<HTMLInputElement>(`[data-toggle='${name}']`)!.checked;
  return { ceiling: on("ceiling"), labels: on("labels"), paths: on("paths") };
}

// ---------------------------------------------------------------------
// Room model
// ---------------------------------------------------------------------

/** Load the room and frame it; returns the ceiling objects for the toggle
 * and the two light fittings' meshes (one component, lit together). */
async function loadRoom(handles: ViewerHandles): Promise<{ ceiling: THREE.Object3D[]; lights: THREE.Mesh[] }> {
  const ceiling: THREE.Object3D[] = [];
  const lights: THREE.Mesh[] = [];
  try {
    const gltf = await new GLTFLoader().loadAsync(ROOM_MODEL.url);
    const model = gltf.scene;
    model.scale.set(...ROOM_MODEL.scale);
    model.traverse((child) => {
      // GLTFLoader turns spaces into underscores. The light fittings are
      // the room lights component, so they stay when the slab is hidden.
      const name = child.name.replace(/_/g, " ");
      if (/^Ceiling \| (light frame|luminous diffuser)/.test(name)) {
        if (child instanceof THREE.Mesh) lights.push(child);
      } else if (name.startsWith("Ceiling")) ceiling.push(child);
      if (child instanceof THREE.Mesh) {
        child.castShadow = true;
        child.receiveShadow = true;
      }
    });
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
  return { ceiling, lights };
}

// ---------------------------------------------------------------------
// Desk, electrical components and lights
// ---------------------------------------------------------------------

interface Devices {
  setLabels(on: boolean): void;
}

/** The desk and its components, their labels, the lights and the sidebar's
 * power summary and station panel, all following the plugs. */
function mountDevices(root: HTMLElement, handles: ViewerHandles, lights: THREE.Mesh[]): Devices {
  const desk = buildRoomDesk();
  handles.scene.add(desk.group);

  // Both fittings share one material of their own, lit together, so they
  // read as lit from above as well as below.
  const lightMat = new THREE.MeshStandardMaterial({ color: 0xf4f4ef, emissive: 0x000000, roughness: 0.4 });
  for (const mesh of lights) mesh.material = lightMat;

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

  const label = (d: AreaDeviceState) => {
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
    const states = areaStates(s, "vlc");
    for (const d of states) label(d);
    const lightsState = states.find((d) => d.device.id === "dsl_vlc_lights")!;
    const lit = !!lightsState.plug?.online && lightsState.plug.power !== "OFF";
    lightMat.emissive.setHex(lit ? 0xfff6dc : 0x000000);
    lightMat.emissiveIntensity = lit ? 1.1 : 0;
    lightMat.color.setHex(lightsState.topic && !lit ? 0x8a8a86 : 0xf4f4ef);
    renderPower(root, s);
  };
  onPlugs(update);

  return {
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
    ? "Allocate plugs to the mains supply, UPS, PC and monitor (click their labels) to follow the room's power."
    : chain.alerts.map((a) => a.text).join(" ") || "Every monitored link has power.";
}

// ---------------------------------------------------------------------
// Live overlay
// ---------------------------------------------------------------------

interface Overlay {
  update(s: VlcStatus): void;
  setLabels(on: boolean): void;
  setPaths(on: boolean): void;
}

function label(text: string, cls: string): CSS2DObject {
  const el = document.createElement("div");
  el.className = `vlc-label ${cls}`;
  el.textContent = text;
  return new CSS2DObject(el);
}

function buildOverlay(group: THREE.Group): Overlay {
  const labels: CSS2DObject[] = [];
  const addLabel = (parent: THREE.Object3D, obj: CSS2DObject, y: number) => {
    obj.position.set(0, y, 0);
    parent.add(obj);
    labels.push(obj);
    return obj;
  };
  let labelsOn = true;

  // LEDs.
  const leds = new Map<number, { mat: THREE.MeshStandardMaterial; text: CSS2DObject }>();
  for (const [gpio, led] of Object.entries(LEDS)) {
    const mat = new THREE.MeshStandardMaterial({ color: COLOURS.ledOff, emissive: COLOURS.ledOff, emissiveIntensity: 0.2 });
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(0.05, 20, 12), mat);
    mesh.position.set(...led.position);
    group.add(mesh);
    leds.set(Number(gpio), { mat, text: addLabel(mesh, label(`${led.label} · GPIO ${gpio}`, "vlc-label-led"), 0.12) });
  }

  // Photodiodes.
  const diodes = new Map<string, { mat: THREE.MeshStandardMaterial; text: CSS2DObject; base: string }>();
  for (const [key, pd] of Object.entries(PHOTODIODES)) {
    const mat = new THREE.MeshStandardMaterial({ color: COLOURS.stale });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.09, 0.09), mat);
    mesh.position.set(...pd.position);
    group.add(mesh);
    diodes.set(key, { mat, text: addLabel(mesh, label(pd.label, "vlc-label-pd"), 0.14), base: pd.label });
  }

  // LED-to-photodiode paths, the light a person can shadow.
  const paths = new THREE.Group();
  paths.visible = false;
  const pathLines = new Map<string, THREE.Line>();
  for (const led of Object.values(LEDS)) {
    for (const [key, pd] of Object.entries(PHOTODIODES)) {
      const geometry = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(...led.position), new THREE.Vector3(...pd.position)]);
      const line = new THREE.Line(geometry, new THREE.LineBasicMaterial({
        color: COLOURS.ledLive, transparent: true, opacity: 0.25 }));
      paths.add(line);
      pathLines.set(`${led.label}|${key}`, line);
    }
  }
  group.add(paths);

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
      const text = addLabel(holder, label(m.label, "vlc-label-mark"), 0.05);
      text.visible = labelsOn;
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
  const figureText = addLabel(figure, label("", "vlc-label-pred"), 1.75);
  figure.visible = false;
  group.add(figure);

  // Camera-tracked people: one block figure per confirmed track.
  const cameraPeople = new Map<string, {
    figure: THREE.Group; facing: THREE.Group; text: CSS2DObject; mat: THREE.MeshStandardMaterial;
  }>();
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
    for (const track of tracks) {
      let entry = cameraPeople.get(track.id);
      if (!entry) {
        const mat = new THREE.MeshStandardMaterial({ color: COLOURS.camera, transparent: true });
        const fig = blockFigure(mat);
        const facing = facingMarker(new THREE.MeshBasicMaterial({ color: COLOURS.camera, side: THREE.DoubleSide }));
        fig.add(facing);
        const text = label("", "vlc-label-camera");
        text.position.set(0, 1.85, 0);
        fig.add(text);
        group.add(fig);
        entry = { figure: fig, facing, text, mat };
        cameraPeople.set(track.id, entry);
      }
      entry.figure.position.set(track.position.x, 0, track.position.z);
      entry.figure.rotation.y = track.heading?.rotationY ?? 0;
      entry.facing.visible = track.heading !== null;
      // An occluded (predicted, not seen this frame) track fades.
      entry.mat.opacity = track.visibility === "observed" ? 1 : 0.4;
      entry.text.visible = labelsOn;
      entry.text.element.textContent = `Camera · ${track.id.replace("person-", "person ")}`
        + (track.heading ? ` · facing ${headingText(track.heading).split(" · ")[0]}` : "")
        + (track.visibility === "observed" ? "" : " (not seen)");
    }
  };

  return {
    update(s) {
      buildMarks(s.position.marks);
      updateCameraPeople(s);
      const ceiling = s.ceilings[0];
      const ceilingLive = ceiling?.status === "live" && !vlcUnreachable();
      for (const [gpio, led] of leds) {
        const reading = ceiling?.leds.find((l) => l.gpio === gpio);
        const on = ceilingLive && !!reading;
        const colour = on ? COLOURS.ledLive : COLOURS.ledOff;
        led.mat.color.setHex(colour);
        led.mat.emissive.setHex(colour);
        led.mat.emissiveIntensity = on ? 0.9 : 0.2;
        led.text.element.textContent = `${LEDS[gpio].label} · ${on ? `${reading!.frequency_hz} Hz` : "no data"}`;
      }
      const usableKeys = new Set<string>();
      for (const [key, d] of diodes) {
        const [mac, side] = [key.slice(0, key.lastIndexOf(":")), key.slice(key.lastIndexOf(":") + 1)];
        const rx = s.receivers.find((r) => r.mac === mac);
        const pd = rx?.photodiodes.find((p) => p.side === side);
        let colour = COLOURS.stale;
        let text = `${d.base} · not reporting`;
        if (rx && pd && rx.status === "live" && !vlcUnreachable()) {
          const usable = channelUsable(rx, pd);
          if (usable) usableKeys.add(key);
          colour = usable ? COLOURS.usable : COLOURS.poor;
          text = `${d.base} · ${pd.mv ?? "—"} mV${usable ? "" : ` · ${Math.round(pd.waveform.coverage_fraction * 100)}% received`}`;
        }
        d.mat.color.setHex(colour);
        d.text.element.textContent = text;
      }
      for (const [id, line] of pathLines) {
        const key = id.slice(id.indexOf("|") + 1);
        line.visible = ceilingLive && usableKeys.has(key);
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
      labelsOn = on;
      for (const l of labels) l.visible = on;
      for (const entry of cameraPeople.values()) entry.text.visible = on;
      // The prediction keeps its label: it is the point of the view.
      figureText.visible = figure.visible;
    },
    setPaths(on) {
      paths.visible = on;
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
  const ceiling = s.ceilings[0];
  const freqs = [...new Set(ceiling?.leds.filter((l) => l.in_use).map((l) => l.frequency_hz) ?? [])];
  root.querySelector<HTMLElement>("#room-hz")!.textContent =
    ceiling?.status !== "live" ? "—" : freqs.length === 1 ? `${freqs[0]} Hz` : "Mixed";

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
