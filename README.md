# Apartment Digital Twin

A web-hosted digital twin of a residential apartment, built as a
learning vehicle and architectural validation for a larger Bidvest
Facilities Management deliverable.

The current build is a working end-to-end demo:

- An apartment BIM model authored in Blender + Bonsai (IFC-native),
  with electrical assets tagged via a custom `Pset_BidvestDigitalTwin`
  property set.
- A Python behavioural simulator (`pysim/`) that replicates the
  apartment's average-power electrical behaviour in real time —
  loadshedding, UPS drain and recharge, per-circuit source state.
- A browser-based 3D viewer (`frontend/`) built on That Open
  Components (Three.js + web-ifc). It loads the IFC, reads the
  digital-twin Pset off each electrical asset, and recolours real
  meshes live from the simulator's WebSocket stream — green on grid,
  amber on UPS, grey when off.

The demo is hosted on Render — see [DEPLOY.md](DEPLOY.md).

## Architecture

```
[ Browser ]
    |  loads apartment.ifc, connects to /ws
    v
[ frontend/src ]  ──── live state from ────►  [ pysim/server.py ]
    |                                              |
    |                                              v
    └── recolours meshes ←── source derived ── ApartmentModel (pysim/model.py)
```

A single Python process serves both the built frontend bundle and the
WebSocket on one port. State ticks at 10 Hz; each tick publishes
per-circuit power and source state (grid / ups / off) plus UPS SOC to
every connected browser.

## Repository layout

```
.
├── frontend/        Vite + TypeScript + That Open Components viewer
├── pysim/           Python behavioural simulator (WebSocket + tick loop)
├── model/           Bonsai source and the apartment IFC
├── iot/             Phase-next groundwork: MQTT + sensor pipeline (skeleton)
├── Dockerfile       Two-stage build (Node bundles frontend; Python serves)
├── render.yaml      Render Blueprint for the hosted deployment
└── DEPLOY.md        Hosting walk-through
```

## Data contract

The single source of truth for asset identity is
`frontend/src/data/sample-assets.json`. Every electrical mesh in the
IFC carries the same `id` in its `Pset_BidvestDigitalTwin`, and the
simulator publishes state keyed by circuit IDs from the same register.

This three-way join (IFC ↔ register ↔ simulator) is what makes the
live mesh recolouring work. The TypeScript type definitions live in
`frontend/src/types/assets.ts`; the Pset conventions on the IFC side
are documented in [model/README.md](model/README.md).

The same `id` is the join key for the upcoming IoT pipeline (`iot/`).

## Local development

Two terminals:

```powershell
# 1. backend: Python simulator (serves WS on /ws on port 8000)
python pysim/server.py

# 2. frontend: Vite dev server with HMR (5173)
cd frontend
npm install
npm run dev
```

Open the printed Vite URL (typically <http://localhost:5173/>). The
frontend's WebSocket client connects to `ws://localhost:8000/ws` in
dev and the page's own host (`wss://`) in production.

For deployment, see [DEPLOY.md](DEPLOY.md).

## Status

The hosted demo is the current deliverable. The next phase scaffolds
the IoT pipeline under `iot/` — Mosquitto broker, MQTT normaliser,
telemetry logger, and ESP32 thermal-sensor firmware placeholder —
keyed by the same asset register so it slots in alongside the
simulator without replacing it.

## Licence

Private. No open-source licence applies at this stage.
