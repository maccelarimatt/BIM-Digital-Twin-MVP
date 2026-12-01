/**
 * The VLC room's desk and its electrical components, in 3D.
 *
 * A trapezoid desk with a monitor, keyboard and mouse on it, a PC tower
 * under its south (left, for whoever sits there) end, a UPS under its
 * north (right) end, and an office chair on its east side facing the
 * monitor. The mains supply comes in from a floor socket just outside the
 * room's west tarp, behind the desk: its cable runs under the tarp and
 * across the floor to the UPS, and power cables run from the UPS to the PC
 * and the monitor. A ring on the floor marks the socket.
 *
 * Everything is built in the room frame of data/vlcRoom.ts (metres; east
 * is -X, north +Z, up +Y, origin at the floor centre), so the same group
 * goes into the Room in 3D page and, turned with the room, into the lab
 * twin (vlcRoomInLab.ts). The desk, monitor, keyboard and chair were
 * placed from the calibrated ceiling camera (pysim/vlc_people.py) on
 * 20 November 2026, good to about 5 cm; the PC and UPS under the desk are
 * out of its sight and kept where they were relative to the desk. Move
 * DESK, PC, UPS and MAINS_SOCKET below to correct them.
 *
 * update() follows the room's power chain (pysim/power_chain.py): cables
 * are green on mains, amber on UPS battery, red with no power and grey
 * where nothing tells; the monitor's screen, the PC's power light, the
 * UPS's status light and the smart plug in the socket follow their plugs.
 */

import * as THREE from "three";

import { areaStates, type VlcRoomDeviceId } from "./data/workstations";
import type { PlugStatus, PowerSupply } from "./plugsClient";

/** Desk top: front (east) edge, back (west) edge, centre along the room. */
export const DESK = { frontX: -0.21, backX: 0.41, z: -0.31, frontLength: 1.4, backLength: 0.7, height: 0.75 };
const MONITOR = { x: 0.32, z: -0.29 };
const PC = { x: -0.06, z: -0.82, width: 0.18, depth: 0.4, height: 0.38 };
const UPS = { x: 0.04, z: 0.13, width: 0.15, depth: 0.38, height: 0.22 };
/** Where the chair stands until someone is seen sitting in it. */
const CHAIR = { x: -0.45, z: -0.3 };
/** The floor socket the mains plug sits in: on the floor just outside the
 * west tarp (which hangs at x = 1.91 to 2.06), level with the UPS. */
const MAINS_SOCKET = { x: 2.3, z: UPS.z + 0.04 };
/** The main power socket's label floats just over the socket. */
const MAINS_LABEL_HEIGHT = 0.35;
/** Near the ceiling over the north half of the room, where the lights'
 * label stands. */
const LIGHTS_LABEL = new THREE.Vector3(-0.76, 2.35, 1.47);

export const SUPPLY_COLOURS: Record<PowerSupply, number> = {
  mains: 0x22c55e,
  battery: 0xf59e0b,
  none: 0xef4444,
  unknown: 0x6b7280,
};

export interface RoomDesk {
  /** Everything, in the room frame. */
  group: THREE.Group;
  /** The office chair (a child of group), which follows whoever sits in it.
   * It faces the desk (+X) with rotation.y = 0. */
  chair: THREE.Group;
  /** Room-frame label positions, one per VLC room device. */
  anchors: Record<VlcRoomDeviceId, THREE.Vector3>;
  /** Follow the plugs and the power chain. */
  update(s: PlugStatus | null): void;
}

const std = (color: number, roughness = 0.6, metalness = 0) =>
  new THREE.MeshStandardMaterial({ color, roughness, metalness });

const BEECH = std(0xd6a463, 0.7);
const STEEL = std(0x1e2024, 0.45, 0.5);
const PLASTIC = std(0x16181c, 0.55);
const PLASTIC_GREY = std(0x2a2d33, 0.5);
const FABRIC = std(0x121316, 0.9);
const CHROME = std(0xc8ccd2, 0.25, 0.9);
const WHITE = std(0xeeeeea, 0.5);

export function buildRoomDesk(): RoomDesk {
  const group = new THREE.Group();
  group.name = "vlc-room-desk";

  const add = (parent: THREE.Object3D, geometry: THREE.BufferGeometry, mat: THREE.Material,
               x: number, y: number, z: number) => {
    const mesh = new THREE.Mesh(geometry, mat);
    mesh.position.set(x, y, z);
    mesh.castShadow = mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  };
  const box = (parent: THREE.Object3D, sx: number, sy: number, sz: number, mat: THREE.Material,
               x: number, y: number, z: number) =>
    add(parent, new THREE.BoxGeometry(sx, sy, sz), mat, x, y, z);

  buildDesk(group, box);
  const screen = buildMonitor(group, box, add);
  buildKeyboardAndMouse(group, box, add);
  const pcLed = buildPc(group, box, add);
  const upsLed = buildUps(group, box, add);
  const chair = buildChair(group, box, add);
  const { led: plugLed, ring: socketRing } = buildSocket(group, box, add);

  // Cables, as runs of straight segments with rounded joints.
  const cable = (points: [number, number, number][]) => {
    const material = new THREE.MeshStandardMaterial({
      color: SUPPLY_COLOURS.unknown, emissive: SUPPLY_COLOURS.unknown, emissiveIntensity: 0.35, roughness: 0.5,
    });
    const path = new THREE.CurvePath<THREE.Vector3>();
    for (let i = 1; i < points.length; i++) {
      path.add(new THREE.LineCurve3(new THREE.Vector3(...points[i - 1]), new THREE.Vector3(...points[i])));
    }
    const tube = new THREE.Mesh(new THREE.TubeGeometry(path, points.length * 24, 0.009, 6, false), material);
    tube.name = "vlc-power-cable";
    group.add(tube);
    for (const p of points.slice(1, -1)) add(group, new THREE.SphereGeometry(0.009, 8, 6), material, ...p);
    return material;
  };
  const upsBack = UPS.x + UPS.depth / 2;
  const pcBack = PC.x + PC.depth / 2;
  const s = MAINS_SOCKET;
  const cables = {
    // Out of the floor socket's smart plug, under the west tarp, across
    // the floor behind the desk and into the back of the UPS.
    mains: cable([[s.x - 0.03, 0.05, s.z], [s.x - 0.07, 0.02, s.z], [upsBack + 0.05, 0.02, s.z],
                  [upsBack, 0.08, s.z]]),
    pc: cable([[upsBack, 0.06, UPS.z - 0.04], [upsBack + 0.04, 0.02, UPS.z - 0.04],
               [upsBack + 0.04, 0.02, PC.z], [pcBack, 0.08, PC.z]]),
    monitor: cable([[upsBack, 0.1, UPS.z], [DESK.backX - 0.06, 0.02, DESK.z + 0.25],
                    [DESK.backX - 0.06, DESK.height - 0.02, DESK.z + 0.25],
                    [DESK.backX - 0.06, DESK.height + 0.01, MONITOR.z],
                    [MONITOR.x + 0.06, DESK.height + 0.05, MONITOR.z]]),
  };

  const anchors: Record<VlcRoomDeviceId, THREE.Vector3> = {
    vlc_mains: new THREE.Vector3(s.x, MAINS_LABEL_HEIGHT, s.z),
    vlc_ups: new THREE.Vector3(UPS.x, UPS.height + 0.15, UPS.z),
    vlc_pc: new THREE.Vector3(PC.x, PC.height + 0.15, PC.z),
    vlc_monitor: new THREE.Vector3(MONITOR.x, DESK.height + 0.5, MONITOR.z),
    dsl_vlc_lights: LIGHTS_LABEL.clone(),
  };

  const setColour = (mat: THREE.MeshStandardMaterial, colour: number, glow = 0.35) => {
    mat.color.setHex(colour);
    mat.emissive.setHex(colour);
    mat.emissiveIntensity = glow;
  };

  return {
    group,
    chair,
    anchors,
    update(status) {
      const chain = status?.power_chain;
      const states = new Map(areaStates(status, "vlc").map((d) => [d.device.id, d]));
      const node = (id: string) => chain?.nodes[id];
      // What a cable carries: the output of the link it leaves.
      const carried = (id: string, source: PowerSupply): PowerSupply => {
        const out = node(id)?.output;
        return out === true ? source : out === false ? "none" : "unknown";
      };
      const upsSource: PowerSupply = node("vlc_ups")?.supply === "battery" ? "battery" : "mains";
      setColour(cables.mains, SUPPLY_COLOURS[carried("vlc_mains", "mains")]);
      setColour(socketRing, SUPPLY_COLOURS[carried("vlc_mains", "mains")], 0.6);
      setColour(cables.pc, SUPPLY_COLOURS[carried("vlc_ups", upsSource)]);
      setColour(cables.monitor, SUPPLY_COLOURS[carried("vlc_ups", upsSource)]);

      // Indicators follow what is known to reach each device.
      const powered = (id: VlcRoomDeviceId) => {
        const st = states.get(id);
        if (st?.plug?.online) return st.plug.power !== "OFF";
        return node(id)?.output === true;
      };
      const ups = node("vlc_ups");
      setColour(upsLed, ups?.output === true ? (ups.supply === "battery" ? SUPPLY_COLOURS.battery : SUPPLY_COLOURS.mains)
        : ups?.output === false ? SUPPLY_COLOURS.none : 0x30333a, 1.2);
      setColour(pcLed, powered("vlc_pc") ? 0x3b82f6 : 0x30333a, 1.2);
      setColour(plugLed, states.get("vlc_mains")?.plug?.online
        ? (states.get("vlc_mains")!.plug!.power === "OFF" ? 0xef4444 : 0x3b82f6) : 0x30333a, 1.2);
      screen.set(powered("vlc_monitor"));
    },
  };
}

type Box = (parent: THREE.Object3D, sx: number, sy: number, sz: number, mat: THREE.Material,
            x: number, y: number, z: number) => THREE.Mesh;
type Add = (parent: THREE.Object3D, geometry: THREE.BufferGeometry, mat: THREE.Material,
            x: number, y: number, z: number) => THREE.Mesh;

/** A trapezoid table: long edge to the east (where the chair is), short
 * edge to the west, on a black steel frame. */
function buildDesk(group: THREE.Group, box: Box): void {
  const top = 0.025;
  const f = DESK.frontLength / 2, b = DESK.backLength / 2;
  // Corners in the floor plane, going round.
  const corners: [number, number][] = [
    [DESK.frontX, DESK.z - f], [DESK.frontX, DESK.z + f],
    [DESK.backX, DESK.z + b], [DESK.backX, DESK.z - b],
  ];
  // Shape (x, y) = room (x, -z): rotating it flat turns +y into -z.
  const shape = new THREE.Shape(corners.map(([x, z]) => new THREE.Vector2(x, -z)));
  const geometry = new THREE.ExtrudeGeometry(shape, { depth: top, bevelEnabled: false });
  geometry.rotateX(-Math.PI / 2);
  const mesh = new THREE.Mesh(geometry, BEECH);
  mesh.position.y = DESK.height - top;
  mesh.castShadow = mesh.receiveShadow = true;
  group.add(mesh);
  const centre = new THREE.Vector2((DESK.frontX + DESK.backX) / 2, DESK.z);
  const inset = (c: [number, number], d: number): [number, number] => {
    const v = new THREE.Vector2(...c);
    return v.add(centre.clone().sub(v).normalize().multiplyScalar(d)).toArray() as [number, number];
  };
  const legs = corners.map((c) => inset(c, 0.07));
  const legHeight = DESK.height - top;
  for (const [x, z] of legs) box(group, 0.035, legHeight, 0.035, STEEL, x, legHeight / 2, z);
  // Apron rails between the legs, just under the top.
  for (let i = 0; i < legs.length; i++) {
    const a = new THREE.Vector2(...legs[i]), c = new THREE.Vector2(...legs[(i + 1) % legs.length]);
    const rail = box(group, a.distanceTo(c), 0.05, 0.02, STEEL, (a.x + c.x) / 2, legHeight - 0.03, (a.y + c.y) / 2);
    rail.rotation.y = -Math.atan2(c.y - a.y, c.x - a.x);
  }
}

/** A 24-inch monitor on a stand, facing east towards the chair. Returns a
 * switch for its screen. */
function buildMonitor(group: THREE.Group, box: Box, add: Add): { set(on: boolean): void } {
  const monitor = new THREE.Group();
  monitor.name = "vlc-monitor";
  const w = 0.54, h = 0.32, standHeight = 0.1, y = DESK.height + standHeight + h / 2;
  box(monitor, 0.025, h, w, PLASTIC, 0, y, 0);
  const on = new THREE.MeshBasicMaterial({ map: screenTexture() });
  const off = new THREE.MeshStandardMaterial({ color: 0x07080a, roughness: 0.2, metalness: 0.3 });
  const screen = new THREE.Mesh<THREE.PlaneGeometry, THREE.Material>(new THREE.PlaneGeometry(w - 0.02, h - 0.02), off);
  screen.rotation.y = -Math.PI / 2;  // facing -X (east)
  screen.position.set(-0.0135, y, 0);
  monitor.add(screen);
  box(monitor, 0.03, standHeight + h / 2, 0.06, PLASTIC, 0.035, DESK.height + (standHeight + h / 2) / 2, 0);
  add(monitor, new THREE.CylinderGeometry(0.11, 0.12, 0.012, 24), PLASTIC, 0.02, DESK.height + 0.006, 0);
  monitor.position.set(MONITOR.x, 0, MONITOR.z);
  group.add(monitor);
  return { set: (lit) => { screen.material = lit ? on : off; } };
}

function buildKeyboardAndMouse(group: THREE.Group, box: Box, add: Add): void {
  const keyboard = box(group, 0.14, 0.02, 0.44, PLASTIC, MONITOR.x - 0.23, DESK.height + 0.01, MONITOR.z + 0.05);
  const keys = new THREE.Mesh(new THREE.PlaneGeometry(0.42, 0.12), new THREE.MeshStandardMaterial({
    map: keysTexture(), roughness: 0.7,
  }));
  keys.rotation.set(-Math.PI / 2, 0, Math.PI / 2);  // key rows run north-south
  keys.position.set(0, 0.0105, 0);
  keyboard.add(keys);
  const mouse = add(group, new THREE.SphereGeometry(0.03, 16, 10), PLASTIC, MONITOR.x - 0.32, DESK.height + 0.008, MONITOR.z + 0.31);
  mouse.scale.set(1.9, 0.6, 1.1);  // long axis east-west
}

/** A mini-tower PC, front to the east. Returns its power light. */
function buildPc(group: THREE.Group, box: Box, add: Add): THREE.MeshStandardMaterial {
  const pc = new THREE.Group();
  pc.name = "vlc-pc";
  box(pc, PC.depth, PC.height, PC.width, PLASTIC, 0, PC.height / 2 + 0.01, 0);
  const front = -PC.depth / 2;
  box(pc, 0.006, PC.height - 0.03, PC.width - 0.02, PLASTIC_GREY, front - 0.003, PC.height / 2 + 0.01, 0);
  // Drive bay, vents and the power button with its light.
  box(pc, 0.004, 0.045, PC.width - 0.05, PLASTIC, front - 0.007, PC.height - 0.05, 0);
  for (let i = 0; i < 6; i++) box(pc, 0.004, 0.006, PC.width - 0.07, PLASTIC, front - 0.007, 0.08 + i * 0.018, 0);
  const led = new THREE.MeshStandardMaterial({ color: 0x30333a, emissive: 0x30333a });
  add(pc, new THREE.CylinderGeometry(0.009, 0.009, 0.006, 16), led, front - 0.008, PC.height - 0.11, 0)
    .rotation.z = Math.PI / 2;
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    box(pc, 0.03, 0.01, 0.02, PLASTIC, sx * (PC.depth / 2 - 0.03), 0.005, sz * (PC.width / 2 - 0.02));
  }
  pc.position.set(PC.x, 0, PC.z);
  group.add(pc);
  return led;
}

/** A line-interactive UPS on the floor, front to the east. Returns its
 * status light (green on mains, amber on battery, red with no output). */
function buildUps(group: THREE.Group, box: Box, add: Add): THREE.MeshStandardMaterial {
  const ups = new THREE.Group();
  ups.name = "vlc-ups";
  box(ups, UPS.depth, UPS.height, UPS.width, PLASTIC, 0, UPS.height / 2, 0);
  const front = -UPS.depth / 2;
  box(ups, 0.006, UPS.height * 0.55, UPS.width - 0.03, PLASTIC_GREY, front - 0.003, UPS.height * 0.62, 0);
  // Display window and power button.
  box(ups, 0.004, 0.03, 0.06, std(0x0d2a3a, 0.2), front - 0.007, UPS.height * 0.72, 0);
  const led = new THREE.MeshStandardMaterial({ color: 0x30333a, emissive: 0x30333a });
  add(ups, new THREE.CylinderGeometry(0.008, 0.008, 0.006, 16), led, front - 0.008, UPS.height * 0.48, 0)
    .rotation.z = Math.PI / 2;
  ups.position.set(UPS.x, 0, UPS.z);
  group.add(ups);
  return led;
}

/** An office chair facing west (+X), to the desk. */
function buildChair(group: THREE.Group, box: Box, add: Add): THREE.Group {
  const chair = new THREE.Group();
  chair.name = "vlc-chair";
  for (let i = 0; i < 5; i++) {
    const a = (i / 5) * Math.PI * 2;
    const arm = box(chair, 0.3, 0.025, 0.035, CHROME, Math.cos(a) * 0.15, 0.07, Math.sin(a) * 0.15);
    arm.rotation.y = -a;
    add(chair, new THREE.SphereGeometry(0.025, 10, 8), PLASTIC, Math.cos(a) * 0.29, 0.03, Math.sin(a) * 0.29);
  }
  add(chair, new THREE.CylinderGeometry(0.025, 0.03, 0.36, 16), PLASTIC, 0, 0.26, 0);
  add(chair, new THREE.CylinderGeometry(0.23, 0.22, 0.08, 32), FABRIC, 0, 0.48, 0);
  // Corrugated spine and an oval backrest, behind the sitter (east).
  add(chair, new THREE.CylinderGeometry(0.028, 0.028, 0.32, 12), PLASTIC, -0.2, 0.62, 0).rotation.z = 0.1;
  const back = add(chair, new THREE.CylinderGeometry(0.2, 0.2, 0.05, 32), FABRIC, -0.23, 0.86, 0);
  back.rotation.z = Math.PI / 2 - 0.12;
  back.scale.set(0.75, 1, 1.1);  // an oval about 0.3 m tall, 0.44 m wide
  chair.position.set(CHAIR.x, 0, CHAIR.z);
  group.add(chair);
  return chair;
}

/** The floor socket behind the west tarp, its lid open, with the smart
 * plug standing in it, and a ring on the floor around it that takes the
 * mains cable's colour. Returns the plug's light (blue on, red switched
 * off, dark not reporting) and the ring's material. */
function buildSocket(group: THREE.Group, box: Box, add: Add):
    { led: THREE.MeshStandardMaterial; ring: THREE.MeshStandardMaterial } {
  const s = MAINS_SOCKET;
  box(group, 0.14, 0.012, 0.14, CHROME, s.x, 0.006, s.z);
  box(group, 0.01, 0.12, 0.14, CHROME, s.x + 0.075, 0.07, s.z);  // lid, hinged up on its west edge
  box(group, 0.05, 0.06, 0.06, WHITE, s.x, 0.042, s.z);
  const led = new THREE.MeshStandardMaterial({ color: 0x30333a, emissive: 0x30333a });
  add(group, new THREE.CylinderGeometry(0.006, 0.006, 0.004, 12), led, s.x, 0.074, s.z + 0.015);
  const ring = new THREE.MeshStandardMaterial({
    color: SUPPLY_COLOURS.unknown, emissive: SUPPLY_COLOURS.unknown, emissiveIntensity: 0.6, side: THREE.DoubleSide,
  });
  const marker = new THREE.Mesh(new THREE.RingGeometry(0.17, 0.21, 40), ring);
  marker.name = "vlc-mains-feed";
  marker.rotation.x = -Math.PI / 2;
  marker.position.set(s.x, 0.004, s.z);
  group.add(marker);
  return { led, ring };
}

/** A dark terminal-like desktop, like the room PC's. */
function screenTexture(): THREE.Texture {
  const canvas = document.createElement("canvas");
  canvas.width = 384;
  canvas.height = 224;
  const g = canvas.getContext("2d")!;
  g.fillStyle = "#1d2433";
  g.fillRect(0, 0, 384, 224);
  g.fillStyle = "#2c3a52";
  g.fillRect(0, 0, 384, 16);
  g.fillStyle = "#0f141d";
  g.fillRect(40, 30, 300, 170);
  g.fillStyle = "#9fb2cc";
  g.font = "9px monospace";
  const lines = ["$ ./run.sh", "Serving the twin on http://10.42.0.1/", "MQTT broker connected",
    "Room camera online", "4 wall receivers live", "Plugs: mains, UPS, PC, monitor", "$ _"];
  lines.forEach((t, i) => g.fillText(t, 50, 48 + i * 18));
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function keysTexture(): THREE.Texture {
  const canvas = document.createElement("canvas");
  canvas.width = 420;
  canvas.height = 120;
  const g = canvas.getContext("2d")!;
  g.fillStyle = "#101114";
  g.fillRect(0, 0, 420, 120);
  g.fillStyle = "#2b2e35";
  for (let r = 0; r < 5; r++) {
    for (let c = 0; c < 17; c++) g.fillRect(6 + c * 24, 6 + r * 22, 20, 18);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}
