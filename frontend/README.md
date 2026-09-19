# frontend — apartment digital twin viewer

Vite + TypeScript (vanilla, no React) browser viewer for the apartment
digital twin. It loads the apartment IFC model using
[That Open Components](https://thatopen.com/) and overlays live load
markers driven by the Python simulator over WebSocket.

## Run

```bash
cd frontend
npm install              # already done; only needed on a fresh clone
npm run dev
```

Open the printed local URL (usually `http://localhost:5173/`).

The Python simulator must be running for live data:

```bash
python pysim/server.py
```

The viewer connects to `ws://localhost:8765` by default. To point at a
different host, set `VITE_WS_URL` before `npm run dev`:

```bash
VITE_WS_URL=ws://192.168.1.50:8765 npm run dev
```

## The IFC model

The source model is `model/electronicslab.ifc` at the repo root, but the
browser never downloads or parses the IFC. It loads
`/electronicslab.frag`, a Fragments file produced from the IFC by
[`scripts/convert-ifc.mjs`](./scripts/convert-ifc.mjs) using the same
importer and settings `IfcLoader` would run in the browser, so the
rendered geometry is identical. The `.frag` is about 130 KB, compared
with 6 MB of IFC plus 1.3 MB of web-ifc WASM, and loading it skips
several seconds of in-browser parsing.

- `npm run build` converts it into `public/` (the `prebuild` step).
- `npm run dev` converts on request in [`vite.config.ts`](./vite.config.ts)
  and caches by the IFC's modification time, so a re-export from Bonsai
  shows up on the next reload with no extra step.

If the file is missing the viewer still loads — you'll see the grid
plane and the markers stacked at the origin — so you can validate the
WebSocket plumbing without the model. Check the browser console for the
exact path the middleware tried.

## Filling in `src/config/markers.json`

The IFC shell has no electrical assets in it, so marker positions are
hand-authored. There are 11 entries (8 load assets + 3 light room
groups). The shipped file uses placeholder coordinates; replace them
with real ones once you can see the model.

Two workflows:

1. **Eyeball.** On model load, the bounding box is logged to the
   console: `Model bounding box: size=(... ) centre=(...)`. Use those
   numbers to choose a plausible (x, y, z) for each marker. `y` is up.
2. **Pick mode.** Append `?pick` to the URL (`http://localhost:5173/?pick`).
   Every click in the viewer logs the world-space coordinate of the hit
   to the console in the exact format the JSON expects. Copy-paste into
   `markers.json`.

The file is plain JSON; the marker layer rereads it on dev-server
restart (Vite HMR will hot-reload it on save too).

### Schema

```jsonc
[
  {
    "id": "load_fridge",            // matches a load_* or lights_*
    "label": "Fridge",              // shown on the marker
    "circuit": "circuit_essential", // drives the marker's colour
    "position": { "x": 0, "y": 1, "z": 0 }  // metres, world-space
  },
  ...
]
```

`circuit` must be one of the six known circuit IDs:
`circuit_lights`, `circuit_kitchen_power`, `circuit_washing_machine`,
`circuit_geyser`, `circuit_general_plugs`, `circuit_essential`.

### Why marker colour is per-circuit, not per-load

The simulator publishes per-circuit aggregated power and source state.
It doesn't publish "is load_plug_1 currently drawing power". All four
plug markers therefore share `circuit_general_plugs`'s colour: green
when on grid, amber on UPS, grey when dark. The panel's toggle buttons
*do* track per-load on/off (echoed in `state.loads`), so you can tell
which plug you toggled even though the markers won't differentiate.

## What's wired

- **Viewer**: `@thatopen/components` 3.4 with `SimpleScene` /
  `SimpleCamera` (OrthoPerspective + camera-controls) / `SimpleRenderer`.
  `IfcLoader` with `autoSetWasm: true` fetches the web-ifc WASM from a
  CDN at startup.
- **Markers**: small THREE spheres + HTML labels rendered via
  `CSS2DRenderer` from `three/examples/jsm`. Always visible (depth
  test off) and always face the camera (CSS2D is screen-space).
- **WebSocket client**: pure `WebSocket`, reconnects on close with a 1 s
  back-off. Sends commands per the schema in `pysim/README.md`.
- **Panel**: plain DOM. Buttons for grid, 8 loads, 3 light groups,
  3 time-scale presets. SOC bar + grid state + total load + sim time.

## Caveats

- **web-ifc WASM via CDN.** `autoSetWasm: true` pulls the WASM at boot
  from an unpkg-style CDN. If you're offline or behind a strict proxy,
  copy `node_modules/web-ifc/web-ifc.wasm` (and `.wasm.map` if needed)
  into `frontend/public/`, then change `setup` in `src/viewer.ts` to
  `await ifcLoader.setup({ wasm: { path: "/", absolute: false } });`.
- **Marker visibility.** Spheres are 0.15 m radius with `depthTest:
  false` so they peek through walls. If your IFC came out in
  millimetres, multiply marker positions (and probably the sphere
  radius too) by 1000.
- **The IFC shell has no IfcSpace rooms or electrical assets.** The
  viewer cannot tag meshes by load_id; everything live is overlay.
- **Wattage labels show CIRCUIT power, not per-load.** The four plug
  markers will all show the same wattage when `circuit_general_plugs`
  is energised. This matches what pysim publishes.

## Layout

```
frontend/
├── index.html
├── package.json
├── tsconfig.json
├── vite.config.ts       middleware mapping /electronicslab.ifc -> ../model/electronicslab.ifc
├── public/              (currently just favicon/icons)
└── src/
    ├── main.ts          entry point
    ├── viewer.ts        TOC setup + IFC load + CSS2D renderer
    ├── markers.ts       sphere + label per load; recolours from state
    ├── websocket.ts     SimClient: connect/reconnect, send/receive
    ├── panel.ts         side-panel UI (toggles, SOC, time scale)
    ├── style.css        plain CSS for panel + marker labels
    ├── config/
    │   └── markers.json hand-edited marker positions
    └── types/           shared type defs (assets.ts, timeseries.ts)
```
