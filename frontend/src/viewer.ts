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
 *   4. FragmentsManager.init(getWorker())  -- spins up the fragments
 *                              worker before any IFC load
 *   5. IfcLoader.setup({autoSetWasm:true}) then .load(bytes,...)
 *      -- the result's .object is a THREE.Object3D added to the scene
 *
 * On top of the WebGL canvas we run a CSS2DRenderer for HTML labels
 * attached to markers (see markers.ts). Both renderers share the
 * #viewer container; CSS2D layer is pinned absolute on top.
 */

import * as THREE from "three";
import * as OBC from "@thatopen/components";
import type * as FRAGS from "@thatopen/fragments";
import {
  CSS2DRenderer,
  CSS2DObject,
} from "three/examples/jsm/renderers/CSS2DRenderer.js";

export interface ViewerHandles {
  components: OBC.Components;
  world: OBC.SimpleWorld<OBC.SimpleScene, OBC.SimpleCamera, OBC.SimpleRenderer>;
  scene: THREE.Scene;
  css2d: CSS2DRenderer;
  /** Container for marker meshes; added to the scene at boot. */
  markerLayer: THREE.Group;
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

const IFC_URL = "/apartment.ifc";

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

  // SimpleScene exposes a configurator with sensible defaults; setup()
  // applies background colour, lights, etc.
  world.scene.setup();

  // Soft shadows + tuned lighting for depth without washing materials
  // out. Default SimpleScene lighting is calibrated for an empty grey
  // shell; once real IFC materials show up the ambient floor dominates
  // and everything reads as near-white. Bringing ambient down hard,
  // keeping a moderate directional for shape, and rendering soft
  // shadows gives the model presence while leaving the status colours
  // (green / amber / grey) dominant.
  world.renderer.three.shadowMap.enabled = true;
  world.renderer.three.shadowMap.type = THREE.PCFSoftShadowMap;

  for (const light of world.scene.directionalLights.values()) {
    light.intensity *= 0.7;
    light.castShadow = true;
    light.shadow.mapSize.set(2048, 2048);
    // Frustum sized for an apartment-scale model. If you load a larger
    // building, widen these or recompute from the model bounding box.
    const cam = light.shadow.camera as THREE.OrthographicCamera;
    cam.near = 0.1;
    cam.far = 40;
    cam.left = -12;
    cam.right = 12;
    cam.top = 12;
    cam.bottom = -12;
    cam.updateProjectionMatrix();
    light.shadow.bias = -0.0005;  // reduce shadow acne
    light.shadow.radius = 4;       // soft penumbra
  }
  for (const light of world.scene.ambientLights.values()) {
    light.intensity *= 0.35;
  }

  // Grid helps the user orient themselves while we have a sparse model.
  const grids = components.get(OBC.Grids);
  grids.create(world);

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

  // Container for marker spheres; markers.ts populates it.
  const markerLayer = new THREE.Group();
  markerLayer.name = "markers";
  world.scene.three.add(markerLayer);

  return {
    components,
    world,
    scene: world.scene.three,
    css2d,
    markerLayer,
  };
}

/** Fetch and load the apartment IFC. Logs the model's bounding box so
 * the user can sanity-check coordinate units before tweaking
 * markers.json. Returns null if the file is missing (404). */
export async function loadIfc(handles: ViewerHandles): Promise<LoadedIfc | null> {
  const fragments = handles.components.get(OBC.FragmentsManager);
  fragments.init(await OBC.FragmentsManager.getWorker());

  const ifcLoader = handles.components.get(OBC.IfcLoader);
  // Use the WASM that ships in our node_modules instead of the CDN.
  // autoSetWasm pulled a version-mismatched WASM that crashed with
  // "import object field 'a' is not an Object"; the locally-served
  // copy (via the vite.config.ts middleware) matches the installed
  // web-ifc JS glue exactly.
  await ifcLoader.setup({
    autoSetWasm: false,
    wasm: { path: "/", absolute: false },
  });

  let bytes: Uint8Array;
  try {
    const res = await fetch(IFC_URL);
    if (!res.ok) {
      console.warn(`No IFC at ${IFC_URL} (HTTP ${res.status}); the viewer ` +
                   "will render an empty grid. Drop apartment.ifc into public/.");
      return null;
    }
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch (err) {
    console.error("Failed to fetch IFC", err);
    return null;
  }

  console.log(`Loaded ${IFC_URL} (${bytes.byteLength} bytes), parsing...`);
  let model;
  try {
    model = await ifcLoader.load(bytes, true, "apartment");
  } catch (err) {
    console.error("IfcLoader.load failed:", err);
    return null;
  }
  handles.scene.add(model.object);

  // Bind the fragments model to the world camera. Without this, the
  // FragmentsModels LOD / culling system has no camera reference and
  // renders nothing visible. See FragmentsModel.useCamera in
  // node_modules/@thatopen/fragments/dist/index.d.ts.
  model.useCamera(handles.world.camera.three);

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

  // Walk the loaded model and enable shadow cast/receive on every mesh
  // so the directional light's shadow map actually affects them. The
  // fragments LOD streams in tiles on camera move; meshes that arrive
  // later won't get the flags, but at apartment scale the whole model
  // is in frustum from the fitToBox call below.
  model.object.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) {
      obj.castShadow = true;
      obj.receiveShadow = true;
    }
  });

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
      true,
    );
    await handles.world.camera.controls.fitToBox(box, true);
  } else {
    await handles.world.camera.controls.fitToSphere(model.object, true);
  }

  // Force a fragments update so the geometry that's now in view
  // materialises immediately rather than waiting for the next internal
  // tick. Without this you can see the model stay invisible for a
  // moment after the camera fits.
  await fragments.core.update(true);

  return { object: model.object, model };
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
