/**
 * That Open Components viewer setup.
 *
 * Verified against the installed versions on disk:
 *   @thatopen/components 3.4.2
 *   @thatopen/fragments  3.4.3
 *   three                0.184.x
 *
 * Boot sequence (matches the v3 examples + the d.ts in node_modules):
 *
 *   1. Components()         -- root container
 *   2. Worlds.create()      -- returns a SimpleWorld; we assign
 *                              scene / camera / renderer
 *   3. components.init()    -- starts the render loop
 *   4. FragmentsManager.init(workerUrl)  -- spins up the fragments
 *                              worker before the model load
 *   5. fragments.core.load(fragBytes) -- the .frag is converted from the
 *      IFC at build time; the result's .object is added to the scene
 *
 * On top of the WebGL canvas we run a CSS2DRenderer for HTML labels
 * attached to markers (see markers.ts). Both renderers share the
 * #viewer container; CSS2D layer is pinned absolute on top.
 */

import * as THREE from "three";
import * as OBC from "@thatopen/components";
import * as FRAGS from "@thatopen/fragments";
import {
  CSS2DRenderer,
  CSS2DObject,
} from "three/examples/jsm/renderers/CSS2DRenderer.js";

export interface ViewerHandles {
  components: OBC.Components;
  world: OBC.SimpleWorld<OBC.SimpleScene, OBC.SimpleCamera, OBC.SimpleRenderer>;
  scene: THREE.Scene;
  css2d: CSS2DRenderer;
  /** Group under which page-level overlays (station labels, fake
   * equipment meshes, etc.) can be added. Kept separate from the IFC
   * model tree so it can be cleared / toggled without walking the
   * fragments model. */
  overlayGroup: THREE.Group;
}

/** Returned from loadIfc() so downstream code can drive setColor /
 * highlight / item-data queries without re-fetching from the manager. */
export interface LoadedIfc {
  /** The raw THREE.Object3D the fragments system manages -- useful for
   * raycasting (e.g. the ?pick coordinate picker). */
  object: THREE.Object3D;
  /** The fragments model itself. Call .setColor, .getItemsData, etc. */
  model: FRAGS.FragmentsModel;
}

// Converted from model/electronicslab.ifc ahead of time by
// scripts/convert-ifc.mjs -- the same importer IfcLoader would run here,
// minus the 6 MB download and several seconds of in-browser parsing.
const FRAG_URL = "/electronicslab.frag";
const FRAGMENTS_WORKER_URL = "/fragments-worker.mjs";

// Phones generally have less GPU memory and very high device-pixel ratios.
// Full-resolution soft shadows can exhaust the WebGL context before the IFC
// appears, so use a lighter rendering profile for touch-first devices.
const constrainedDevice = window.matchMedia("(pointer: coarse)").matches;

/** Initialise the renderer + scene + camera + grid and attach to the
 * given container element. Does NOT load the IFC -- call loadIfc() for
 * that. The two are split so the panel can render an "IFC missing"
 * state without the whole viewer falling over. */
export async function bootViewer(container: HTMLElement): Promise<ViewerHandles> {
  const components = new OBC.Components();
  const worlds = components.get(OBC.Worlds);
  const world = worlds.create<OBC.SimpleScene, OBC.SimpleCamera, OBC.SimpleRenderer>();

  world.scene = new OBC.SimpleScene(components);
  world.renderer = new OBC.SimpleRenderer(components, container);
  world.camera = new OBC.SimpleCamera(components);

  world.renderer.three.setPixelRatio(Math.min(
    window.devicePixelRatio || 1,
    constrainedDevice ? 1.25 : 2,
  ));

  // SimpleScene exposes a configurator with sensible defaults; setup()
  // applies background colour, lights, etc.
  world.scene.setup();

  // Neutral industrial interior lighting. The real lab has warm ceiling
  // panels, but most surfaces are grey/white; a warm key plus a cooler
  // ambient fill keeps the timber readable without tinting the entire
  // room yellow.
  world.renderer.three.shadowMap.enabled = !constrainedDevice;
  world.renderer.three.shadowMap.type = THREE.PCFSoftShadowMap;

  for (const light of world.scene.directionalLights.values()) {
    light.color.setHex(0xfff3dc);
    light.intensity = 1.15;
    light.castShadow = true;
    // three.js defaults the shadow map to 512px, which is ~6 cm per
    // texel across a 30 m hall -- far too coarse for bench kit.
    light.shadow.mapSize.set(constrainedDevice ? 512 : 2048, constrainedDevice ? 512 : 2048);
    light.shadow.bias = -0.0005;
    light.shadow.normalBias = 0.02;
  }
  for (const light of world.scene.ambientLights.values()) {
    light.color.setHex(0xe8edf0);
    light.intensity = 0.85;
  }
  const hemi = new THREE.HemisphereLight(0xfff5e6, 0x3d4344, 0.3);
  world.scene.three.add(hemi);

  // No grid plane. Add a Grids component here if orientation is
  // needed again.

  // Start the engine update loop. Must come AFTER scene/camera/renderer
  // are assigned.
  components.init();

  // Park camera somewhere reasonable until an IFC fits the view.
  world.camera.controls.setLookAt(8, 6, 8, 0, 1, 0);

  // ----- CSS2D layer for HTML labels -----------------------------------
  const css2d = new CSS2DRenderer();
  css2d.setSize(container.clientWidth, container.clientHeight);
  Object.assign(css2d.domElement.style, {
    position: "absolute",
    top: "0",
    left: "0",
    pointerEvents: "none",
  });
  container.appendChild(css2d.domElement);

  // Render CSS2D on every world update. The world emits onAfterUpdate
  // after each frame; piggybacking on that keeps the two renderers in
  // sync without a second rAF.
  world.onAfterUpdate.add(() => {
    css2d.render(world.scene.three, world.camera.three);
  });

  // Resize both renderers when the container resizes. SimpleRenderer
  // already wires window-resize internally; we just need to sync CSS2D.
  const ro = new ResizeObserver(() => {
    css2d.setSize(container.clientWidth, container.clientHeight);
  });
  ro.observe(container);

  // Container for page-level overlays (station labels, equipment
  // props, marker meshes, etc.). Anything added here sits above the
  // IFC in the same scene but is easy to identify + toggle later.
  const overlayGroup = new THREE.Group();
  overlayGroup.name = "overlays";
  world.scene.three.add(overlayGroup);

  return {
    components,
    world,
    scene: world.scene.three,
    css2d,
    overlayGroup,
  };
}

/** Fetch and load the electronics-lab IFC. Logs the model's bounding
 * box so the user can sanity-check coordinate units before tweaking
 * markers.json. Returns null if the file is missing (404). */
export async function loadIfc(handles: ViewerHandles): Promise<LoadedIfc | null> {
  const fragments = handles.components.get(OBC.FragmentsManager);
  // Do not use FragmentsManager.getWorker(): it fetches from unpkg, which is
  // unreachable when a phone is connected to the Pi's offline hotspot.
  fragments.init(new URL(FRAGMENTS_WORKER_URL, window.location.href).href);

  // Fragments defaults to graphicsQuality=0 and may replace or completely
  // cull small representations. That is useful for city-scale models, but
  // this lab is made up of many small parts: bench legs, instrument knobs,
  // sockets and buttons. Keep the engine's highest quality. The value is
  // copied onto the model at load time, so it must be set before the load.
  fragments.core.settings.graphicsQuality = 1;
  // IfcLoader.load(bytes, true) sets this; keep the same framing.
  fragments.core.settings.autoCoordinate = true;

  let bytes: ArrayBuffer;
  try {
    const res = await fetch(FRAG_URL);
    if (!res.ok) {
      console.warn(`No model at ${FRAG_URL} (HTTP ${res.status}); the viewer ` +
                   "will render an empty scene. Check model/electronicslab.ifc exists.");
      return null;
    }
    bytes = await res.arrayBuffer();
  } catch (err) {
    console.error("Failed to fetch fragments", err);
    return null;
  }

  let model;
  try {
    model = await fragments.core.load(bytes, { modelId: "electronicslab" });
  } catch (err) {
    console.error("Fragments load failed:", err);
    return null;
  }
  handles.scene.add(model.object);

  // Bind the fragments model to the world camera. Without this, the
  // FragmentsModels LOD / culling system has no camera reference and
  // renders nothing visible. See FragmentsModel.useCamera in
  // node_modules/@thatopen/fragments/dist/index.d.ts.
  model.useCamera(handles.world.camera.three);

  // The complete lab is still a modest scene (roughly 700k instanced
  // triangles), so preserve every authored representation instead of using
  // the default distance-based wire/hidden LODs. In particular, the source
  // IFC stores each device control as its own small tessellated part; the
  // default LOD mode was dropping those parts even though they parsed
  // successfully.
  await model.setLodMode(FRAGS.LodMode.ALL_VISIBLE);

  // Hide IfcSpace volumes (the translucent room boxes) so they do not
  // obscure the geometry. The fragments engine still holds the data,
  // so spaceId lookups via getItemsOfCategories(...) still work for
  // anything that wants it -- we're only suppressing the rendering.
  try {
    const byCategory = await model.getItemsOfCategories([/IfcSpace/i]);
    const spaceIds = Object.values(byCategory).flat();
    if (spaceIds.length > 0) {
      await model.setVisible(spaceIds, false);
      console.info(`Hid ${spaceIds.length} IfcSpace volume(s) from the viewer`);
    }
  } catch (err) {
    console.warn("Failed to hide IfcSpace items:", err);
  }

  // Diagnostic: log the IFC categories the fragments engine actually
  // loaded, with per-category counts. Handy when a re-export appears
  // to have stripped detail. Compare against what Bonsai / Blender
  // shows and you can tell whether the missing pieces are absent
  // from the export or just being culled by LOD downstream. Dev only:
  // it is one worker round trip per category, ~0.6 s on the load path.
  if (import.meta.env.DEV) {
    try {
      const cats = await model.getCategories();
      const counts: Record<string, number> = {};
      for (const cat of cats) {
        const items = await model.getItemsOfCategories([
          new RegExp(`^${cat}$`, "i"),
        ]);
        const total = Object.values(items).flat().length;
        if (total > 0) counts[cat] = total;
      }
      const summary = Object.entries(counts)
        .sort(([, a], [, b]) => b - a)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ");
      console.info(`IFC categories present: ${summary}`);
    } catch (err) {
      console.warn("Could not enumerate IFC categories:", err);
    }
  }

  // Shadow cast/receive flags are applied further down, after the
  // first forced fragments update. They cannot be set here:
  // model.object holds no meshes yet (same reason the bounding box
  // below is read from the fragments core rather than the THREE tree).

  // Read the true model extent from the fragments core (the THREE
  // Object3D tree is empty until tiles stream in, so setFromObject
  // would give (0,0,0) here and the camera fit would zoom to nothing).
  let box: THREE.Box3 | null = null;
  try {
    const ids = await model.getItemsIdsWithGeometry();
    box = await model.getMergedBox(ids);
    const size = new THREE.Vector3();
    const centre = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(centre);
    console.log("Model bounding box:",
                `size=(${size.x.toFixed(2)}, ${size.y.toFixed(2)}, ${size.z.toFixed(2)})`,
                `centre=(${centre.x.toFixed(2)}, ${centre.y.toFixed(2)}, ${centre.z.toFixed(2)})`);
    if (size.length() > 1000) {
      console.warn("Model is very large -- likely in millimetres. " +
                   "Marker positions in markers.json should be scaled to match, " +
                   "or rescale the IFC export to metres.");
    }
  } catch (err) {
    console.warn("Could not read merged bounding box:", err);
  }

  // Fit the camera. Start with a high-angle aerial orientation so the
  // user sees the floor plan on load; they can orbit from there. We
  // first call setLookAt to define the view direction (top-down with a
  // small Z offset for depth), then fitToBox to frame the model -- it
  // preserves the current direction and only moves along the view
  // axis to scale.
  //
  // Both moves are instant rather than animated: the model is not on
  // screen yet, so a fly-in shows nothing, and each awaited transition
  // held up the labels and styling below by about a second.
  if (box && !box.isEmpty()) {
    const centre = new THREE.Vector3();
    const size = new THREE.Vector3();
    box.getCenter(centre);
    box.getSize(size);
    const span = Math.max(size.x, size.z);
    // Eye well above the centre, nudged slightly forward in Z so the
    // model reads with a hint of perspective rather than dead flat.
    await handles.world.camera.controls.setLookAt(
      centre.x, centre.y + span * 1.5, centre.z + span * 0.15,
      centre.x, centre.y, centre.z,
      false,
    );
    await handles.world.camera.controls.fitToBox(box, false);
    constrainCameraToModel(handles.world.camera, box);
  } else {
    await handles.world.camera.controls.fitToSphere(model.object, false);
  }

  // Force a fragments update so the geometry that's now in view
  // materialises immediately rather than waiting for the next internal
  // tick. Without this you can see the model stay invisible for a
  // moment after the camera fits.
  await fragments.core.update(true);

  // Shadows, part two. Both halves need things that only exist here:
  // the shadow camera needs the model extent, and the meshes do not
  // exist until tiles have streamed in (hence after the update above).
  const shadowsEnabled = handles.world.renderer?.three.shadowMap.enabled ?? false;
  if (shadowsEnabled && box && !box.isEmpty()) {
    fitShadowCameras(handles.world.scene, box);
  }
  if (shadowsEnabled) applyShadowFlags(model.object);
  // The LOD system keeps creating tile meshes as the camera moves, so
  // meshes appear after this point too. Re-apply every frame; the
  // WeakSet guard makes repeat calls near-free.
  if (shadowsEnabled) {
    handles.world.onAfterUpdate.add(() => applyShadowFlags(model.object));
  }

  return { object: model.object, model };
}

/**
 * Keep navigation centred on the lab without removing useful orbit controls.
 *
 * CameraControls treats its boundary as a limit for the orbit target, while
 * min/maxDistance limit dollying. Together they prevent a large pan or wheel
 * gesture from losing the building while still allowing close inspection of
 * individual instruments.
 */
function constrainCameraToModel(camera: OBC.SimpleCamera, box: THREE.Box3): void {
  const controls = camera.controls;
  const size = box.getSize(new THREE.Vector3());
  const radius = box.getBoundingSphere(new THREE.Sphere()).radius;
  const horizontalPadding = Math.max(size.x, size.z) * 0.12;
  const verticalPadding = Math.max(size.y, 1.5);
  const boundary = box.clone();

  boundary.min.add(new THREE.Vector3(
    -horizontalPadding,
    -verticalPadding,
    -horizontalPadding,
  ));
  boundary.max.add(new THREE.Vector3(
    horizontalPadding,
    verticalPadding,
    horizontalPadding,
  ));

  controls.setBoundary(boundary);
  controls.boundaryFriction = 0;
  controls.boundaryEnclosesCamera = false;
  controls.infinityDolly = false;
  controls.minDistance = Math.max(0.4, radius * 0.025);
  // Allow a little more context than the fitted opening view, but prevent
  // zooming out until the lab becomes a tiny speck or disappears entirely.
  controls.maxDistance = Math.max(controls.distance * 1.35, radius * 2.5);
}

/** Meshes already given shadow flags, so the per-frame re-apply only
 * touches tiles that have just streamed in. */
const shadowFlagged = new WeakSet<THREE.Object3D>();

/** Set castShadow / receiveShadow on every mesh under `root`. Safe to
 * call repeatedly -- already-flagged meshes are skipped. */
function applyShadowFlags(root: THREE.Object3D): void {
  root.traverse((child) => {
    if (!(child instanceof THREE.Mesh)) return;
    if (shadowFlagged.has(child)) return;
    child.castShadow = true;
    child.receiveShadow = true;
    shadowFlagged.add(child);
  });
}

/** Aim each directional light at the model centre and size its
 * orthographic shadow camera to cover the whole bounding box.
 *
 * three.js defaults the shadow frustum to +/-5 units around the
 * light's target at the origin. This model is ~24 x 30 m centred well
 * away from the origin, so the default would shadow a small patch and
 * clip everything else. */
function fitShadowCameras(scene: OBC.SimpleScene, box: THREE.Box3): void {
  const centre = box.getCenter(new THREE.Vector3());
  const radius = box.getBoundingSphere(new THREE.Sphere()).radius;

  for (const light of scene.directionalLights.values()) {
    // Keep the configured direction; just move the light out along it
    // far enough that the model sits inside the near/far span.
    const dir = light.position.clone().normalize();
    light.position.copy(centre).addScaledVector(dir, radius * 2);
    light.target.position.copy(centre);
    // The target must be in the scene graph for its matrixWorld -- and
    // therefore the light's direction -- to update.
    scene.three.add(light.target);

    const cam = light.shadow.camera;
    cam.left = -radius;
    cam.right = radius;
    cam.top = radius;
    cam.bottom = -radius;
    cam.near = 0.1;
    cam.far = radius * 4;
    cam.updateProjectionMatrix();
  }
}

/** Helper used by the optional ?pick coordinate picker. Returns the
 * world-space intersection point of a mouse click with the model, or
 * null if the click missed. */
export function pickWorldPoint(
  handles: ViewerHandles,
  event: MouseEvent,
  pickable: THREE.Object3D,
): THREE.Vector3 | null {
  const container = handles.world.renderer!.three.domElement;
  const rect = container.getBoundingClientRect();
  const ndc = new THREE.Vector2(
    ((event.clientX - rect.left) / rect.width) * 2 - 1,
    -((event.clientY - rect.top) / rect.height) * 2 + 1,
  );
  const raycaster = new THREE.Raycaster();
  raycaster.setFromCamera(ndc, handles.world.camera.three);
  const hits = raycaster.intersectObject(pickable, true);
  return hits.length > 0 ? hits[0].point.clone() : null;
}

// Re-export CSS2DObject so markers.ts can build labels without a
// second three-examples import.
export { CSS2DObject };
