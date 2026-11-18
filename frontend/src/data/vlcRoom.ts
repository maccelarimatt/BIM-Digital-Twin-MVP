/**
 * VLC room geometry and the team-measured photodiodes, from
 * LightNet-Sense (Blender/Room/installed-sensing-measurements.md and
 * web/frontend/src/lib/scene.ts, measured 19 October 2026).
 *
 * Room frame, metres: east is -X, north is +Z, up is +Y, with the origin at
 * the floor centre. This is the frame the position model's marks use
 * (pysim/vlc_position.py), so predictions need no conversion.
 */

export const ROOM = {
  name: "LightNet-Sense VLC room",
  width: 3.93,   // east wall to west tarp plane
  depth: 4.60,   // north wall to south tarp plane
  height: 2.51,  // floor to ceiling beam underside
};

/** The Blender-authored room model, and how it registers into the frame:
 * Blender exports north as -Z, so Z is reflected; the X mirror restores
 * the model's physical left/right orientation. `absent` names the model's
 * parts (node names, spaces for GLTFLoader's underscores) that are no
 * longer in the room and are left out wherever it is shown: the
 * stepladder, and the two ceiling light panels the reconstruction drew. */
export const ROOM_MODEL = {
  url: "/models/vlc-room.glb",
  scale: [-1, 1, -1] as const,
  absent: [/^Ladder \|/, /^Ceiling \| (light frame|luminous diffuser)/],
};

type Vec3 = readonly [number, number, number];

/** Team offsets from the east and north wall planes, in metres. */
function measured(fromEast: number, height: number, fromNorth: number): Vec3 {
  return [fromEast - ROOM.width / 2, height, ROOM.depth / 2 - fromNorth];
}

/** The seven fitted photodiodes, keyed "mac:side". The south and west
 * boards are absent from the room mesh, so they stand inside the room. */
export const PHOTODIODES: Record<string, { label: string; position: Vec3 }> = {
  "28:84:85:50:ab:b4:left":  { label: "South LEFT",  position: measured(1.33, 1.41, 4.30) },
  "28:84:85:50:ab:b4:right": { label: "South RIGHT", position: measured(2.35, 1.38, 4.30) },
  "28:84:85:4f:0e:00:left":  { label: "West LEFT",   position: measured(3.54, 1.23, 3.02) },
  "28:84:85:4f:0e:00:right": { label: "West RIGHT",  position: measured(3.54, 1.25, 1.70) },
  "28:84:85:4f:20:b4:left":  { label: "East LEFT",   position: measured(0.00, 1.09, 1.41) },
  "28:84:85:4f:20:b4:right": { label: "East RIGHT",  position: measured(0.00, 1.09, 4.15) },
  "28:84:85:4f:1a:c0:left":  { label: "North LEFT",  position: measured(2.26, 1.11, 0.00) },
};
