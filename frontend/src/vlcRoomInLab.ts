/**
 * The VLC (LightNet-Sense) room and its work area, placed inside the
 * electronics-lab twin.
 *
 * The room sits in the lab's north-east pocket, against the pocket's
 * southern wall (south being the turnstile side, +Z in the IFC; east is +X).
 * Its two solid walls (the team's "north" wall with the fire extinguisher,
 * and their "east" wall) meet in a corner, and in the lab that corner is the
 * pocket's south-east corner: the lab's east wall (inner face x = 17.79 m)
 * meets the pocket's south wall (inner face z = -0.96 m). The team's compass
 * is therefore turned 90 degrees from the lab's: their north faces the lab's
 * east, and their east faces the lab's south.
 *
 * Only the room is shown, not its sensing hardware. Its ceiling is left out
 * so the lab reads from above like the rest of the model, its floor because
 * the lab already has one, its two solid wall panels because the lab's own
 * walls stand in the same place, and the parts no longer in the room
 * (ROOM_MODEL.absent: the ladder). Tarps, columns and extinguisher remain,
 * with the room's desk and its electrical components (vlcRoomDesk.ts): the
 * floor socket behind the team's west tarp that the mains comes in from,
 * the UPS, the PC and the monitor, whose labels, with the room lights',
 * form the "VLC Room" area.
 *
 * West of the room, along the same wall, is the work area's L of two tables
 * (an oscilloscope on the one nearer the room), and against the room's west
 * tarp the desk with two monitors (from a photo; positions and sizes are
 * estimates, not measurements). Together they are the DSL Lab. Both areas'
 * devices get labels of their own (areaLayer.ts) at the anchors returned
 * here.
 */

import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import type * as FRAGS from "@thatopen/fragments";

import type { AreaId } from "./data/workstations";
import { ROOM, ROOM_MODEL } from "./data/vlcRoom";
import type { PlugStatus } from "./plugsClient";
import { buildRoomDesk } from "./vlcRoomDesk";

/** Lab IFC coordinates (metres, y up) of the pocket's south-east corner,
 * at the inner faces of the two walls. */
const LAB_CORNER = { x: 17.79, z: -0.96 };
/** The whole lab model's minimum corner in IFC coordinates, used to find
 * any offset the fragments loader applied (autoCoordinate). */
const LAB_IFC_MIN = new THREE.Vector3(-9.83, -0.1, -13.6);
/** The team's north (glTF -Z) turns to the lab's east (+X). */
const ROTATION_Y = -Math.PI / 2;

// GLTFLoader sanitises node names (spaces become underscores), so match both.
const HIDDEN = [/^Ceiling[ _]/, /^Floor[ _]/, /wall[ _]inner[ _]face/i];

/** Work-area tables, lab IFC coordinates: x and z ranges of each top, in
 * metres. `monitors` adds two screens facing west (-X); `oscilloscope`
 * puts one on the table's east end, facing north (-Z). */
const TABLES: {
  x: readonly [number, number];
  z: readonly [number, number];
  monitors?: boolean;
  oscilloscope?: boolean;
}[] = [
  // The L against the pocket's south wall (z = -0.96); its west edge is in
  // line with the hall's east wall (x = 10.04), where the pocket begins.
  { x: [10.74, 12.14], z: [-1.66, -0.96], oscilloscope: true },  // along the wall
  { x: [10.04, 10.74], z: [-2.36, -0.96] },  // the L's leg, running north
  // The monitor desk against the room's west tarp (x = 13.19), just south
  // of the column at the room's north-west corner.
  { x: [12.44, 13.14], z: [-4.70, -3.30], monitors: true },
];
const TABLE_HEIGHT = 0.75;
/** Where the "DSL Lab" label stands: over the open floor between the L and
 * the monitor desk, lab IFC coordinates. */
const DSL_LABEL_AT = new THREE.Vector3(11.6, 1.7, -3.0);

/** Where the "VLC Room" label stands, in the room frame: over the open
 * floor in the room's south-west, clear of the desk's labels. */
const VLC_LABEL_AT = new THREE.Vector3(0.6, 1.9, -1.3);

/** World positions for an area's labels: the area's own label, and a
 * point by each device. */
export interface AreaAnchors {
  label: THREE.Vector3;
  devices: Record<string, THREE.Vector3>;
  /** World bounds of the area, for zooming onto it. */
  box: THREE.Box3;
}

export interface VlcAreaInLab {
  anchors: Record<AreaId, AreaAnchors>;
  /** Follow the room's plugs and power chain (cables, screen, lights). */
  update(s: PlugStatus | null): void;
}

export async function addVlcRoomToLab(
  scene: THREE.Object3D,
  model: FRAGS.FragmentsModel,
): Promise<VlcAreaInLab> {
  const area = new THREE.Group();
  area.name = "vlc-area";

  const placed = roomPlacement();
  area.add(placed);
  const room = await loadRoom();
  if (room) placed.add(room);
  // The room frame of data/vlcRoom.ts is the raw model turned half a turn.
  const roomFrame = new THREE.Group();
  roomFrame.rotation.y = Math.PI;
  placed.add(roomFrame);
  const desk = buildRoomDesk();
  roomFrame.add(desk.group);
  const monitors: THREE.Object3D[] = [];
  const tables: THREE.Object3D[] = [];
  let oscilloscope: THREE.Object3D | null = null;
  for (const table of TABLES) {
    const group = workTable(table.x, table.z);
    if (table.monitors) monitors.push(...addMonitors(group, table.z[1] - table.z[0]));
    if (table.oscilloscope) oscilloscope = addOscilloscope(group, table.x[1] - table.x[0], table.z[1] - table.z[0]);
    area.add(group);
    tables.push(group);
  }

  // Anchors in IFC coordinates, taken while the area is still at the origin.
  area.updateMatrixWorld(true);
  const above = (object: THREE.Object3D) => {
    const box = new THREE.Box3().setFromObject(object);
    return new THREE.Vector3((box.min.x + box.max.x) / 2, box.max.y + 0.05, (box.min.z + box.max.z) / 2);
  };
  const inLab = (p: THREE.Vector3) => roomFrame.localToWorld(p.clone());
  const dslBox = new THREE.Box3();
  for (const object of tables) dslBox.expandByObject(object);
  const roomBox = new THREE.Box3(inLab(new THREE.Vector3(-ROOM.width / 2, 0, -ROOM.depth / 2)),
                                 inLab(new THREE.Vector3(-ROOM.width / 2, 0, -ROOM.depth / 2)))
    .expandByPoint(inLab(new THREE.Vector3(ROOM.width / 2, ROOM.height, ROOM.depth / 2)));
  const anchors: Record<AreaId, AreaAnchors> = {
    dsl: {
      label: DSL_LABEL_AT.clone(),
      devices: {
        dsl_monitor_1: above(monitors[0]),
        dsl_monitor_2: above(monitors[1]),
        dsl_oscilloscope: above(oscilloscope!),
      },
      box: dslBox,
    },
    vlc: {
      label: inLab(VLC_LABEL_AT),
      // The lights' label stands near the ceiling: the room's ceiling is
      // not drawn in the lab.
      devices: Object.fromEntries(Object.entries(desk.anchors).map(([id, p]) => [id, inLab(p)])),
      box: roomBox,
    },
  };

  // Follow the fragments loader if it moved the lab away from its IFC
  // coordinates, so everything stays on the same walls.
  try {
    const box = await model.getMergedBox(await model.getItemsIdsWithGeometry());
    area.position.copy(box.min).sub(LAB_IFC_MIN);
  } catch (err) {
    console.warn("Could not read the lab extent; placing the VLC area at IFC coordinates", err);
  }

  scene.add(area);
  for (const a of Object.values(anchors)) {
    a.label.add(area.position);
    for (const point of Object.values(a.devices)) point.add(area.position);
    a.box.translate(area.position);
  }
  return { anchors, update: desk.update };
}

/** The group that turns the raw room model onto the lab's pocket. In the
 * raw model the team's north-east wall corner is at (+width/2, -depth/2);
 * after the turn it is (+depth/2, +width/2) from the room centre. Put that
 * corner on the lab's pocket corner. */
function roomPlacement(): THREE.Group {
  const corner = new THREE.Vector3(ROOM.width / 2, 0, -ROOM.depth / 2)
    .applyAxisAngle(new THREE.Vector3(0, 1, 0), ROTATION_Y);
  const placed = new THREE.Group();
  placed.name = "vlc-room";
  placed.rotation.y = ROTATION_Y;
  placed.position.set(LAB_CORNER.x - corner.x, 0, LAB_CORNER.z - corner.z);
  return placed;
}

async function loadRoom(): Promise<THREE.Object3D | null> {
  let room: THREE.Object3D;
  try {
    room = (await new GLTFLoader().loadAsync(ROOM_MODEL.url)).scene;
  } catch (err) {
    console.warn("VLC room model not loaded into the lab", err);
    return null;
  }
  const hidden: THREE.Object3D[] = [];
  room.traverse((child) => {
    const name = child.name.replace(/_/g, " ");
    if (HIDDEN.some((pattern) => pattern.test(child.name))
        || ROOM_MODEL.absent.some((pattern) => pattern.test(name))) hidden.push(child);
    if (child instanceof THREE.Mesh) {
      child.castShadow = true;
      child.receiveShadow = true;
    }
  });
  for (const child of hidden) child.removeFromParent();
  return room;
}

const TOP = new THREE.MeshStandardMaterial({ color: 0xd8c7a3, roughness: 0.8 });
const METAL = new THREE.MeshStandardMaterial({ color: 0x8a8f96, roughness: 0.5, metalness: 0.4 });

/** A plain work table: a wooden top on a grey steel frame. */
function workTable([x0, x1]: readonly number[], [z0, z1]: readonly number[]): THREE.Group {
  const table = new THREE.Group();
  table.name = "vlc-work-table";
  const w = x1 - x0, d = z1 - z0, top = 0.03, leg = 0.04, inset = 0.05, apron = 0.06;
  const box = (sx: number, sy: number, sz: number, mat: THREE.Material, x: number, y: number, z: number) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(sx, sy, sz), mat);
    mesh.position.set(x, y, z);
    mesh.castShadow = mesh.receiveShadow = true;
    table.add(mesh);
  };
  box(w, top, d, TOP, 0, TABLE_HEIGHT - top / 2, 0);
  const legHeight = TABLE_HEIGHT - top;
  const lx = w / 2 - inset, lz = d / 2 - inset;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) box(leg, legHeight, leg, METAL, sx * lx, legHeight / 2, sz * lz);
  }
  // Apron rails under the top.
  const railY = legHeight - apron / 2;
  for (const sz of [-1, 1]) box(w - 2 * inset, apron, 0.02, METAL, 0, railY, sz * lz);
  for (const sx of [-1, 1]) box(0.02, apron, d - 2 * inset, METAL, sx * lx, railY, 0);
  table.position.set((x0 + x1) / 2, 0, (z0 + z1) / 2);
  return table;
}

const BEZEL = new THREE.MeshStandardMaterial({ color: 0x1b1d22, roughness: 0.6 });
const SCREEN = new THREE.MeshStandardMaterial({ color: 0x24324a, emissive: 0x1a2a44, roughness: 0.3 });

/** Two monitors on stands along a desk running north-south, screens facing
 * west (-X), towards the work area. `length` is the desk's north-south size.
 * Returns them north first (Monitor 1, then Monitor 2). */
function addMonitors(table: THREE.Group, length: number): THREE.Object3D[] {
  const monitors: THREE.Object3D[] = [];
  const w = 0.6, h = 0.36, depth = 0.04, standHeight = 0.12;
  const y = TABLE_HEIGHT + standHeight + h / 2;
  for (const z of [-length / 4, length / 4]) {
    const monitor = new THREE.Group();
    const panel = new THREE.Mesh(new THREE.BoxGeometry(depth, h, w), BEZEL);
    const screen = new THREE.Mesh(new THREE.BoxGeometry(0.005, h - 0.03, w - 0.03), SCREEN);
    screen.position.x = -depth / 2 - 0.003;
    const neck = new THREE.Mesh(new THREE.BoxGeometry(0.03, standHeight + h / 2, 0.05), BEZEL);
    neck.position.set(depth / 2 + 0.02, -(standHeight + h / 2) / 2, 0);
    const foot = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.015, 0.22), BEZEL);
    foot.position.set(0.02, -(standHeight + h / 2) + 0.008, 0);
    for (const mesh of [panel, screen, neck, foot]) {
      mesh.castShadow = mesh.receiveShadow = true;
      monitor.add(mesh);
    }
    // Set back from the desk's west (front) edge, like the photo.
    monitor.position.set(0.12, y, z);
    table.add(monitor);
    monitors.push(monitor);
  }
  return monitors;
}

const CASE = new THREE.MeshStandardMaterial({ color: 0xc9ccd1, roughness: 0.55 });
const PANEL = new THREE.MeshStandardMaterial({ color: 0x2b2e34, roughness: 0.5 });
const KNOB = new THREE.MeshStandardMaterial({ color: 0x15171b, roughness: 0.4 });
const KEY = new THREE.MeshStandardMaterial({ color: 0x5a5f68, roughness: 0.5 });
const BNC = new THREE.MeshStandardMaterial({ color: 0xd0d3d8, roughness: 0.25, metalness: 0.8 });

/**
 * A four-channel benchtop oscilloscope (roughly 36 x 18 x 13 cm, like the
 * lab's), on the east end of a table along the south wall: screen on the
 * left of its front panel, controls and channel inputs on the right, front
 * facing north (-Z) towards whoever sits at the table. `width` and `depth`
 * are the table's east-west and north-south sizes.
 */
function addOscilloscope(table: THREE.Group, width: number, depth: number): THREE.Object3D {
  const scope = new THREE.Group();
  scope.name = "dsl-oscilloscope";
  // Built facing +Z (so the screen at -X is on the left as you face it),
  // then turned to face north.
  const w = 0.36, h = 0.17, d = 0.13, foot = 0.012, front = d / 2;
  const add = (geometry: THREE.BufferGeometry, mat: THREE.Material, x: number, y: number, z: number) => {
    const mesh = new THREE.Mesh(geometry, mat);
    mesh.position.set(x, y, z);
    mesh.castShadow = mesh.receiveShadow = true;
    scope.add(mesh);
    return mesh;
  };
  const box = (sx: number, sy: number, sz: number, mat: THREE.Material, x: number, y: number, z: number) =>
    add(new THREE.BoxGeometry(sx, sy, sz), mat, x, y, z);
  // Cylinders standing out of the front panel (axis along Z).
  const knob = (r: number, length: number, mat: THREE.Material, x: number, y: number) =>
    add(new THREE.CylinderGeometry(r, r, length, 16), mat, x, y, front + 0.008 + length / 2).rotateX(Math.PI / 2);

  const y0 = foot + h / 2;
  box(w, h, d, CASE, 0, y0, 0);
  box(w - 0.01, h - 0.01, 0.008, PANEL, 0, y0, front + 0.004);
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) box(0.03, foot, 0.02, KNOB, sx * (w / 2 - 0.03), foot / 2, sz * (d / 2 - 0.02));
  // Carry handle across the top.
  for (const sx of [-1, 1]) box(0.015, 0.02, 0.02, PANEL, sx * 0.12, foot + h + 0.01, -0.02);
  box(0.255, 0.012, 0.022, PANEL, 0, foot + h + 0.026, -0.02);

  // Screen, with two traces drawn on a canvas.
  const sw = 0.2, sh = 0.125, sx = -w / 2 + 0.015 + sw / 2, sy = y0 + 0.01;
  box(sw + 0.012, sh + 0.012, 0.004, KNOB, sx, sy, front + 0.009);
  const screen = add(new THREE.PlaneGeometry(sw, sh), new THREE.MeshBasicMaterial({ map: scopeScreen() }),
    sx, sy, front + 0.0115);
  screen.castShadow = false;
  // Soft keys down the screen's right edge.
  for (let i = 0; i < 5; i++) box(0.012, 0.014, 0.006, KEY, sx + sw / 2 + 0.017, sy + sh / 2 - 0.014 - i * 0.024, front + 0.011);

  // Controls: the multipurpose knob and a key cluster, then one vertical
  // (scale and position) pair per channel above the channel inputs, and
  // the horizontal and trigger knobs.
  const cx = sx + sw / 2 + 0.04;
  knob(0.009, 0.012, KNOB, cx, y0 + 0.05);
  for (let r = 0; r < 2; r++) for (let c = 0; c < 3; c++) box(0.012, 0.009, 0.006, KEY, cx + 0.022 + c * 0.018, y0 + 0.058 - r * 0.016, front + 0.011);
  knob(0.011, 0.014, KNOB, cx + 0.088, y0 + 0.05);   // horizontal scale
  knob(0.007, 0.012, KNOB, cx + 0.088, y0 + 0.018);  // horizontal position
  for (let ch = 0; ch < 4; ch++) {
    const x = cx + ch * 0.022;
    knob(0.008, 0.012, KNOB, x, y0 + 0.002);
    knob(0.006, 0.012, KNOB, x, y0 - 0.025);
    // BNC input with its bayonet ring.
    knob(0.006, 0.014, BNC, x, foot + 0.025);
    knob(0.0085, 0.004, KNOB, x, foot + 0.025);
  }
  knob(0.008, 0.012, KNOB, cx + 0.088, y0 - 0.018);  // trigger level
  // Power key, bottom left under the screen.
  box(0.014, 0.01, 0.006, KEY, -w / 2 + 0.02, foot + 0.015, front + 0.011);

  // On the table's east end, set back towards the wall behind it.
  scope.rotation.y = Math.PI;
  scope.position.set(width / 2 - 0.3, TABLE_HEIGHT, depth / 2 - 0.2);
  table.add(scope);
  return scope;
}

/** The scope's display: a graticule with a sine on channel 1 and a square
 * wave on channel 2, in the usual yellow and cyan. */
function scopeScreen(): THREE.Texture {
  const canvas = document.createElement("canvas");
  canvas.width = 320;
  canvas.height = 200;
  const g = canvas.getContext("2d")!;
  g.fillStyle = "#05070c";
  g.fillRect(0, 0, 320, 200);
  // Status bar and an 8 x 10 division graticule below it.
  g.fillStyle = "#1c2433";
  g.fillRect(0, 0, 320, 18);
  g.fillStyle = "#9fb2cc";
  g.font = "11px sans-serif";
  g.fillText("RUN   H 1.00ms   T ↑ 1.20V", 6, 13);
  const top = 22, height = 170, left = 10, width = 300;
  g.strokeStyle = "#2b3444";
  g.lineWidth = 1;
  for (let i = 0; i <= 10; i++) {
    g.beginPath(); g.moveTo(left + (i * width) / 10, top); g.lineTo(left + (i * width) / 10, top + height); g.stroke();
  }
  for (let i = 0; i <= 8; i++) {
    g.beginPath(); g.moveTo(left, top + (i * height) / 8); g.lineTo(left + width, top + (i * height) / 8); g.stroke();
  }
  const trace = (colour: string, y: (t: number) => number) => {
    g.strokeStyle = colour;
    g.lineWidth = 2;
    g.beginPath();
    for (let x = 0; x <= width; x++) {
      const py = top + height / 2 - y(x / width) * (height / 8);
      if (x === 0) g.moveTo(left + x, py); else g.lineTo(left + x, py);
    }
    g.stroke();
  };
  trace("#f2d33a", (t) => 1.5 + 1.6 * Math.sin(t * Math.PI * 2 * 3));
  trace("#3ad4f2", (t) => ((t * 4) % 1 < 0.5 ? -1.2 : -2.6));
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}
