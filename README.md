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

The VLC room adds `pysim/vlc.py`, `pysim/vlc_waveforms.py`,
`pysim/vlc_position.py`, `frontend/src/pages/sensing.ts`,
`frontend/src/pages/room.ts` and the room model `frontend/public/models/vlc-room.glb`.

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
./run.sh --no-docker   # live BME280, Pi camera and smart plugs
./run.sh               # Docker, no hardware (pages show "No sensor" / "No data")
./run.sh --no-hotspot  # serve on this Pi only (http://localhost), no hotspot or plugs
```

### Choosing a twin

The site opens on a **Choose a twin** screen and remembers the choice per
browser; **Switch twin** in the header returns to it. Two twins are listed:

- **Electronics Lab**, the main hall with its workstations, smart plugs,
  sensors and assistant, unchanged.
- **VLC Room**, the LightNet-Sense visible-light sensing room (below).

Both are always in the site, but the Pi's single Wi-Fi chip runs one hotspot
at a time, and each twin's hardware joins a different one. Start the twin
whose hardware should be live:

```bash
# Electronics lab: smart plugs on BidvestTwinLab (as before)
./run.sh --no-docker

# VLC room: ESPs and camera on LNS-2.4G (smart plugs offline)
HOTSPOT_SSID=LNS-2.4G HOTSPOT_PASSWORD=12345678 HOTSPOT_EXTRA_ADDRESS=192.168.1.1/24 \
  HOTSPOT_PIN_CLIENT=1 ./run.sh --no-docker
```

Choosing the other twin in the site still works, but shows no live data for
its hardware. Lab pages never call the VLC API, and the VLC server parts stay
idle until a VLC page is open.

### VLC room (LightNet-Sense)

Ported from the LightNet-Sense investigation (Nidal Boorany and Talhah
Patelia). Six LEDs on a ceiling ESP32-S3 each blink at a set frequency, and
four wall ESP32-S3 receivers sample seven BPW34 photodiodes 4,000 times a
second. The ceiling ESP joins the `LNS-2.4G` Wi-Fi and the wall boards join
through it (ESP-Mesh-Lite); every board sends JSON over UDP to `10.42.0.1:5557`.
The server listens there (`pysim/vlc.py`) and serves:

| Method | Route | Purpose |
| --- | --- | --- |
| GET | `/api/vlc?window=0.1` | Receivers (voltages, waveform of the last `window` s, frequency, coverage), ceiling LEDs and AM2301, and the position model's state |
| POST | `/api/vlc/ceiling/frequency` | `{"mac", "gpio", "frequency_hz"}`; replies only once the ESP acknowledges |
| POST | `/api/vlc/position/session` | `{"frequency_hz"}`: start a new training session |
| POST | `/api/vlc/position/capture` | `{"label", "split"}`: `empty`/`reference`, or a mark with `train`/`test` |
| POST | `/api/vlc/position/undo`, `/train`, `/live` | Remove the last capture, train, `{"running": true/false}` |

So the ESPs reach this Pi, its hotspot must use their Wi-Fi name and
password, which also serves the website. Their ceiling camera Pi joins too,
but keeps its fixed address 192.168.1.50 from the old router, so the hotspot
also takes that router's address 192.168.1.1:

```bash
HOTSPOT_SSID=LNS-2.4G HOTSPOT_PASSWORD=12345678 HOTSPOT_EXTRA_ADDRESS=192.168.1.1/24 \
  HOTSPOT_PIN_CLIENT=1 ./run.sh --no-docker
```

The camera appears on both VLC pages as a still refreshed about once a second
(`GET /api/vlc/camera.jpg`, from `VLC_CAMERA_URL`, default
`http://192.168.1.50:8081/stream.mjpg`). Its full 40 fps stream is about
6 Mbit/s and would compete with the receivers' samples on the shared hotspot,
so one frame is read only while someone is watching.

**Camera people tracking** (`pysim/vlc_people.py`) gives a camera position to
compare with the light-sensing estimate, shown as an orange block figure in
the Digital Twin beside the light-sensing figure, with the difference in
metres. It ports the team's classical detector: each still is rectified as an
equidistant fisheye (140 × 102.6° field of view), compared with an empty-room
camera reference, and each person's core is projected onto the floor through
the team's fixed room rectangle with a 1.2 m effective-height correction, then
tracked with a Kalman filter. Capture the reference with nobody in the room
(**Capture camera reference** on the Sensing page; the light-sensing reference
also refreshes it). It needs OpenCV (`sudo apt install python3-opencv`,
included in `setup.sh`) and runs about twice a second while a page is open.
The lens profile comes from its specification, not a calibration, so camera
positions are approximate too. The team's later RAPiD detector is not ported:
it needs PyTorch and 235 MB of non-commercially licensed weights.

The **Sensing** page shows every photodiode live, sets the ceiling LED
frequencies, and trains the position model; the **Digital Twin** page shows
the room model with the LEDs, photodiodes, standing marks and the live
prediction. Training (`pysim/vlc_position.py`) follows the original method:
all six LEDs switch to one frequency (80 Hz by default), each photodiode's
mean and AC RMS over four seconds form a fingerprint, an empty-room reference
is subtracted, and a small NumPy network learns three marked standing
positions (centre, north-east, south-west). It predicts only those marks, for
one person in a fixed scene: there is no empty-room class or person count.
Each capture needs the original's minimum of 13,600 samples per photodiode
(85% of four seconds); over a lossy link it keeps collecting for up to 30 s
to get them, and the reference leaves out any photodiode that cannot.
Setting and restoring the LEDs retries for about 20 s. Sessions are saved under `data/vlc/` (not committed; override with
`VLC_DATA_DIR`).

The original room router's 2.4 GHz radio stopped accepting clients, which is
why this Pi now hosts `LNS-2.4G`. Hosting it on the Pi's single Wi-Fi chip has
two limits: the hotspot follows the channel of the Pi's own Wi-Fi, so a roam
there briefly cuts the ESPs off; and heavy CPU load on the Pi (for example a
3D page rendered in software on the Pi itself) causes lost samples.
With `HOTSPOT_PIN_CLIENT=1`, `hotspot/radio.sh` therefore holds the Pi's own Wi-Fi
on its current access point (no roaming or background scans). After a
hotspot restart or a power cut, the ceiling ESP can also stay associated but
silent; the server then makes it rejoin after 20 s (`wpa_cli deauthenticate`,
allowed for the `netdev` group). The ceiling ESPs and the camera Pi share one
power cable, so power-cycling the camera also resets the ESPs.

### Live sensors

With `--no-docker` the server runs directly on the Pi so it can reach the
hardware, and the Overview page shows live readings:

- **BME280** on I2C bus 1 (address 0x76 or 0x77, auto-detected): temperature,
  barometric pressure and humidity. Wire VIN to 3.3V (pin 1), GND to pin 6,
  SDA to pin 3 and SCL to pin 5. A BMP280 also works, without humidity.
- **Raspberry Pi camera** via picamera2, shown as a still refreshed about once a
  second. The image is rotated 180° because the lab camera is mounted upside
  down; set `TWIN_CAMERA_ROTATION=0` for an upright camera.

`./setup.sh` enables I2C and installs picamera2; reboot once afterwards. The
server exposes `/api/telemetry` (JSON) and `/api/camera/snapshot.jpg`. Any
sensor that is missing reports `available: false` and its cards show "—", so
the Docker and Render builds, which cannot reach the hardware, still run
normally. No page shows invented values: there is no light sensor or lighting
controller yet, so those cards say so.

### Workstation power (smart plugs)

Each of the 90 workstations takes its status and power draw from the smart plug
allocated to it. Once a plug is initialised, allocate it with the **Station**
picker on the Smart Plugs page or the **Smart plug** picker on the Assets page
(one plug per station; picking a station that already has a plug replaces it).
In the Digital Twin, stations with no plug are grey; allocated stations are
red (plug offline), green (idle, 0–5 W), yellow (in use, over 5 W) or purple
(plug online but switched off). Allocations are saved to `data/station_plugs.json`
(override with `STATION_PLUGS_FILE`), so they survive a restart.

**Edit** on the Digital Twin's *Power status* legend changes the in-use
threshold and the colour of each status. The settings are saved on the Pi in
`data/status_settings.json` (override with `STATUS_SETTINGS_FILE`), so every
screen and the lab assistant use the same values; **Reset to defaults**
restores the ones above. The **Labels** dropdown in the top-right corner of the
3D view shows only the stations whose plugs are online (in use, idle, switched off), offline, or not
allocated, and **Show every matching station** shows their labels without
opening each table. That choice is remembered per browser.

By default a station is one unit on one plug. Turning on **Split into
components** (in the Digital Twin's station panel, or the **Split** switch on
the Assets page) gives each of its four instruments — multimeter,
oscilloscope, DC power supply and function generator — its own plug. A split
station takes the worst status of its instruments and shows one lettered dot
per instrument on its 3D label. Switching back restores the whole-station plug;
instrument allocations are kept for next time.

Click a station's label in the Digital Twin (open its table first) or pick it
from the sidebar to see every reading from its plug(s) — load, voltage,
current, energy today and in total, Wi-Fi signal and IP address — and to switch
them on or off, change which plug feeds it, or switch all its instruments at
once.

### Lab assistant (chatbot)

The **Ask the assistant** button on every page opens a help chat. It answers
"how is the lab doing?" from a live snapshot of the sensor, camera, smart plugs
and station allocations, and explains how to use the site. It can only read
and explain: it cannot switch plugs or change settings.

The model is an open-weight one (Qwen by default) on a hosted,
OpenAI-compatible API. The API key stays on the Pi; browsers never see it. To
set it up:

1. Create a free key at <https://console.groq.com/keys>.
2. `cp pysim/assistant.env.example data/assistant.env` and paste the key after
   `ASSISTANT_API_KEY=`. `data/` is git-ignored.
3. That's it: the server re-reads the file, so no restart is needed.

The Pi needs internet over its usual Wi-Fi to reach the API; phones on the
hotspot do not. The chat header shows **Online** or **Offline** before anyone
types: the Pi checks that the API answers (at most once a minute, using the
provider's model list rather than the chat quota), and while it is offline the
reason is shown and sending is disabled until **Check again** succeeds. Requests are capped at 20 a minute across all users to stay
inside the free quota. To use another provider (OpenRouter, Hugging Face, or a
local Ollama), change `ASSISTANT_BASE_URL` and `ASSISTANT_MODEL`; examples are
in `pysim/assistant.env.example`. Settings can also be passed as environment
variables of the same names.

### Hotspot

The script builds the production site (in Docker unless `--no-docker`) and
creates a temporary WPA2 hotspot **alongside** the Pi's current Wi-Fi, which
stays connected purely so the Pi's operator keeps internet access. The twin
system never uses that network: the web server and broker listen only on the
hotspot address and loopback, and an nftables table (`bidvest_twin_isolation`,
added by `hotspot/radio.sh`) drops all forwarding between the hotspot and any
other interface, so hotspot clients and plugs get no route to the building
network or the internet. This hotspot stands in for the planned dedicated
access point that will connect to the Pi through a switch. The Pi's Wi-Fi chip can only
run a client and an access point together on one channel, and the plugs are
2.4 GHz-only, so if the Pi is on a 5 GHz network it first moves to the same
network's 2.4 GHz access point. This is one brief reconnect at startup; the saved
profile's band setting is restored on exit. The radio work lives in
`hotspot/radio.sh`. On another device, join:

```text
Wi-Fi:    BidvestTwinLab
Password: BidvestTwin
```

The phone should show a Wi-Fi sign-in/open-network notification and open the
twin automatically. If it does not, browse to `http://10.42.0.1/`. The hotspot
uses ordinary HTTP on port 80 so there is no port number to remember. This
direct connection does not depend on the university network and normally will
not provide internet access while connected.

The site is laid out for phones as well as the Pi's screen. On narrow screens
(700 px and below) the Assets and Smart Plugs tables become one card per row,
controls are larger to tap, and opening a table in the Digital Twin zooms the
3D view onto it (closing it zooms back out). Wider screens are unaffected.

Press `Ctrl+C` to stop it. A normal Raspberry Pi shutdown also stops and removes
the container cleanly. The container explicitly has no restart policy, so on its
own it will **not** start when the Pi boots; it only runs after you invoke
`./run.sh`, or at boot once you enable [Start at boot](#start-at-boot).
Docker is the only prerequisite; Node and Python run inside the image.
Subsequent builds reuse Docker's cache.

The port, hotspot name, password, and displayed local domain are configurable:

```bash
PORT=8080 HOTSPOT_SSID="Twin Lab" HOTSPOT_PASSWORD="choose-a-password" ./run.sh
```

Stopping the script removes the temporary hotspot and allows NetworkManager to
reconnect to its usual saved network. The hotspot profile has autostart disabled
and is also removed during cleanup, so it cannot start when the Pi boots.

### Smart plugs (Tasmota)

With `--no-docker`, `run.sh` also starts a mosquitto broker that is reachable
only on the hotspot (`hotspot/mosquitto.conf`), and the **Smart Plugs** tab
shows every Tasmota plug connected to it: on/off control, live load, voltage,
current, energy used today and Wi-Fi signal. `./setup.sh` installs mosquitto,
`python3-paho-mqtt` and `iw`.

To add a plug:

1. Plug it in and switch it on. A factory-fresh or reset plug opens an open
   setup network called `tasmota-XXXXXX-NNNN`.
2. On the Smart Plugs tab press **Scan for plugs**, give the plug a name and
   press **Connect & initialise**.
3. The Pi's Wi-Fi chip works on one channel at a time and the plug's setup
   network sits on its own channel, so for about a minute the Pi pauses the
   hotspot, **leaves the building Wi-Fi**, reloads the Wi-Fi driver (the
   firmware cannot otherwise leave hotspot mode) and joins the plug's
   network on `wlan0`. It sends the hotspot credentials, broker address
   (`10.42.0.1:1883`), name and a 10 s telemetry period, then reconnects the
   building Wi-Fi, restarts the hotspot and waits for the plug to report over
   MQTT. This only happens when you add a plug, never at startup.
   Disconnect any phone from the plug's network first: its setup network
   serves one client at a time.

If the automatic join fails on your hardware, use the manual fallback shown
on the page: join the plug's network from a phone, open `http://192.168.4.1`
and enter the hotspot credentials. After that, **Scan for plugs** lists the
plug as waiting on the hotspot and **Initialise** sets up its MQTT.

The server calls `hotspot/radio.sh` through `sudo -n`, relying on the sudo
session `run.sh` keeps alive (or, under the boot service, a sudoers rule for
that one script). Plug control is only exposed through the web
app, which has no login, so anyone on the hotspot can switch the plugs.

### Start at boot

To have the twin start by itself every time the Pi powers on, run once:

```bash
./autostart.sh enable --now   # --now also starts it straight away
```

This installs a systemd service, `bidvest-twin`, that runs `./run.sh --no-docker`
at boot once NetworkManager is up. Pass other `run.sh` options after `enable` to
change that, e.g. `./autostart.sh enable --no-hotspot`. `PORT`, `HOTSPOT_SSID`,
`HOTSPOT_PASSWORD`, `WIFI_INTERFACE` and `TWIN_DOMAIN`, if set when you run
`enable`, are saved into the service. If the Wi-Fi is not ready or the server
fails, the service tries again every 30 s. The frontend is only rebuilt when
something under `frontend/` or the IFC model has changed, so boot stays quick.
If a rebuild fails at boot, the previous build is served.

```bash
./autostart.sh status             # running? plus the last log lines
journalctl -u bidvest-twin -f     # follow the live log
sudo systemctl stop bidvest-twin  # stop until the next boot (start/restart work too)
./autostart.sh disable            # stop it and remove it from boot
```

While the service is running, `./run.sh` refuses to start a second copy; stop
the service first.

**Shutting down.** A normal shutdown (`sudo poweroff`, the desktop's Shutdown
menu, or a short press of the Raspberry Pi 5's power button; holding it down
cuts the power instead) stops the service first: the web
server releases the camera and plug client, then the hotspot and firewall
table are removed and the Wi-Fi band setting is restored while NetworkManager
is still running.

**Power cuts.** Pulling the power skips all of that, so nothing the twin
changes is saved on disk where it could outlive the Pi: the hotspot and
plug-setup Wi-Fi profiles and the 2.4 GHz pin on your usual Wi-Fi exist only in
memory, and station allocations are written atomically and flushed to disk
first. After the power comes back the Pi boots normally and the service starts
afresh. A sudden power cut can still corrupt any SD card that was mid-write, so
use a proper shutdown when you can.

The service runs `run.sh` as root, which then runs the build and web server as
your user, as before. To let the web server set up new plugs without a password
prompt, `enable` also adds `/etc/sudoers.d/bidvest-twin`, letting your account
run `hotspot/radio.sh` as root without a password. Anyone who can edit this
repository's scripts can therefore run commands as root, so keep the repository
writable only by that account.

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
