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
└── Dockerfile       Two-stage build (Node bundles frontend; Python serves)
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

## Setup

On a fresh Debian/Raspberry Pi OS machine, install every dependency
(Node.js, Docker, NetworkManager, frontend npm packages) in one command:

```bash
./setup.sh
```

Add `--no-docker` to skip Docker (only needed by `./run.sh`), or
`--iot` to also set up the `iot/` MQTT pipeline skeleton (Mosquitto +
a Python venv with its dependencies). Run `./setup.sh --help` for details.

## Host on a Raspberry Pi (one command)

From the repository root, run:

```bash
./run.sh --no-docker   # live BME280 + Pi camera
./run.sh               # Docker, placeholder data only
```

### Live sensors

With `--no-docker` the server runs directly on the Pi so it can reach the
hardware, and the Overview page shows live readings:

- **BME280** on I2C bus 1 (address 0x76 or 0x77, auto-detected): temperature,
  barometric pressure and humidity. Wire VIN to 3.3V (pin 1), GND to pin 6,
  SDA to pin 3 and SCL to pin 5. A BMP280 also works, without humidity.
- **Raspberry Pi camera** via picamera2, shown as a still refreshed about once a
  second.

`./setup.sh` enables I2C and installs picamera2; reboot once afterwards. The
server exposes `/api/telemetry` (JSON) and `/api/camera/snapshot.jpg`. Any
sensor that is missing reports `available: false` and its cards show "—", so
the Docker and Render builds, which cannot reach the hardware, still run
normally. The workstation power, lighting and luminescence figures are still
placeholder data.

### Hotspot

The script builds the production site (in Docker unless `--no-docker`), disconnects the Pi from its
current Wi-Fi, and creates a temporary WPA2 hotspot. On another device, join:

```text
Wi-Fi:    Bidvest Smart Solutions Twin Lab
Password: BidvestTwin
```

The phone should show a Wi-Fi sign-in/open-network notification and open the
twin automatically. If it does not, browse to `http://10.42.0.1/`. The hotspot
uses ordinary HTTP on port 80 so there is no port number to remember. This
direct connection does not depend on the university network and normally will
not provide internet access while connected.

Press `Ctrl+C` to stop it. A normal Raspberry Pi shutdown also stops and removes
the container cleanly. The container explicitly has no restart policy, so it
will **not** start when the Pi boots; it only runs after you invoke `./run.sh`.
Docker is the only prerequisite; Node and Python run inside the image.
Subsequent builds reuse Docker's cache.

The port, hotspot name, password, and displayed local domain are configurable:

```bash
PORT=8080 HOTSPOT_SSID="Twin Lab" HOTSPOT_PASSWORD="choose-a-password" ./run.sh
```

Stopping the script removes the temporary hotspot and allows NetworkManager to
reconnect to its usual saved network. The hotspot profile has autostart disabled
and is also removed during cleanup, so it cannot start when the Pi boots.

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

## Status

The Raspberry Pi demo is the current deliverable. The next phase scaffolds
the IoT pipeline under `iot/` — Mosquitto broker, MQTT normaliser,
telemetry logger, and ESP32 thermal-sensor firmware placeholder —
keyed by the same asset register so it slots in alongside the
simulator without replacing it.

## Licence

Private. No open-source licence applies at this stage.
