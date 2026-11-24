# Electronics Lab Digital Twin

A digital twin of the Bidvest electronics lab, served by a Raspberry Pi 5 over
its own Wi-Fi hotspot, for a larger Bidvest Facilities Management deliverable.
One dashboard shows:

- the lab hall in 3D (`model/electronicslab.ifc`, authored in Blender +
  Bonsai), with its 90 workstations coloured live from their smart plugs;
- the hall's BME280 temperature, pressure and humidity and the Pi camera;
- the VLC room (LightNet-Sense) in the hall's north-east pocket: wall
  photodiodes, a ceiling camera, light-sensing position and the desk's power
  chain;
- a help assistant that answers from a live snapshot of all of it.

## Architecture

```
 smart plugs ─┐                                 ┌──────────── Raspberry Pi 5 (10.42.0.1) ───────────┐
 VLC ESP32s ──┼── BidvestTwinLab Wi-Fi ── MQTT ─► mosquitto ─► pysim/server.py ── HTTP ─► browsers │
 camera Pi ───┘                                 │  BME280 (I2C) and Pi camera ─┘                    │
                                                └───────────────────────────────────────────────────┘
```

A single Python process (`pysim/server.py`) serves the built frontend bundle
and the JSON APIs on one port. Nothing is simulated: every figure comes from
hardware or is shown as missing.

## Repository layout

```
.
├── frontend/       Vite + TypeScript + That Open Components dashboard
├── pysim/          web server: sensors, smart plugs, VLC room, room lights, assistant
├── vlc_firmware/   code for the VLC room's ESP32s and camera Pi (flash these)
├── model/          Blender/Bonsai source and the lab IFC
├── hotspot/        Wi-Fi hotspot, captive portal and MQTT broker settings
├── setup.sh        installs everything on a fresh Pi
├── run.sh          builds and serves the twin
└── autostart.sh    starts it at every boot
```

## Setup

On a fresh Raspberry Pi OS install, install every dependency (Node.js,
NetworkManager, mosquitto, OpenCV, picamera2, frontend npm packages) in one
command:

```bash
./setup.sh
```

## Host on a Raspberry Pi (one command)

From the repository root, run:

```bash
./run.sh               # live BME280, cameras, smart plugs and VLC room
./run.sh --no-hotspot  # serve on this Pi only (http://localhost), no hotspot or plugs
```

`--no-docker` from older instructions is still accepted and changes nothing.

### One dashboard

The site is one dashboard for the whole electronics lab, with the VLC room
(below) as part of it: **Overview** (lab sensors, plugs and a VLC room
summary), **Digital Twin** (the lab in 3D, with the VLC room in its
north-east pocket), **VLC Room** (photodiodes, camera and the position
model and room lights, with the room in 3D one click away) and **Assets & Plugs**.
All the hardware, the plugs and the VLC room's ESPs and camera, joins the same
`BidvestTwinLab` Wi-Fi and reports to the same MQTT broker, so a plain
`./run.sh` brings everything up together.

### VLC room in the lab model

The electronics-lab Digital Twin also shows the VLC room's structure
(`frontend/src/vlcRoomInLab.ts`): the team's room model in the lab's
north-east pocket, against the pocket's southern wall (south is the
turnstile side, +Z in the IFC). Its two solid walls meet at the pocket's
south-east corner, so the team's compass is turned 90 degrees from the
lab's (their north faces the lab's east). The room is shown with its
tarps, columns, extinguisher and desk equipment (below), with no
ceiling, ESPs or photodiodes. The lab's own walls stand in for the room's two
solid walls. West of the room, along the same wall, are the work area's
two tables in an L with an oscilloscope on the one nearer the room, and
against the room's west tarp a desk with two monitors (positions and sizes
estimated from a photo).

This work area is the DSL Lab. Its "DSL Lab" label in the 3D view opens,
like a table, one label per device: Monitor 1 (north), Monitor 2 and the
oscilloscope (`frontend/src/areaLayer.ts`). Each device takes its own smart
plug and shows that plug's state and power. Clicking a device opens it in
the sidebar's station panel, as for a station, to pick its plug or switch
it; the device also has its own row, with its plug picker, on the Assets &
Plugs page.

### VLC room desk and power chain

Inside the room stand a trapezoid desk with a monitor, keyboard and mouse,
a PC tower under its south end (left of the chair), a UPS under its north
end (right of the chair) and an office chair on its east side
(`frontend/src/vlcRoomDesk.ts`). Their positions and sizes are estimated from
a photo of the room, by fitting a camera model to its columns,
extinguisher and corner, not measured; the constants at the top of that
file move them. They appear in the Digital Twin's VLC room and in **Room in
3D**.

The room's electrical components form the "VLC Room" area, with its own
label in the Digital Twin, and options under "VLC Room" in every Station picker:

| Component | Smart plug sits | Feeds |
| --- | --- | --- |
| Main power socket | in the floor socket just outside the room's west tarp, behind the desk | the UPS |
| UPS | on the UPS's output | the PC's and monitor's plugs |
| PC | between the UPS and the PC | the PC |
| Monitor | between the UPS and the monitor | the monitor |
| Room lights | on the lights' supply | the room's lights, as one component |

The room lights kept the id they had in the DSL Lab (`dsl_vlc_lights`), so
an existing allocation carries over. In Room in 3D the mains cable runs from
the floor socket under the west tarp to the UPS. A ring on the floor around
the socket, and a post up to its "Main power socket" label, mark where the
room's power comes in.
The team's room model also has a stepladder and two ceiling light panels
that are not in the room; `ROOM_MODEL.absent` in
`frontend/src/data/vlcRoom.ts` leaves them out wherever the model is shown.

A Tasmota plug is powered from the socket it sits in, so one that keeps
reporting proves power reaches it, and one that loses power drops off the
broker (its last will, about 45 s later). `pysim/power_chain.py` reads the
four plugs along mains → UPS → PC and monitor:

- **Mains lost** (mains plug offline) while the UPS's, PC's or monitor's
  plug still reports: the UPS is **on battery**. Amber alert.
- **Mains switched off** at its plug: the same, from the switch. Amber.
- **UPS output lost** (UPS plug offline, PC and monitor plugs offline too)
  while the mains is on: the PC and monitor have no power. Red alert.
- **No power**: mains lost and the UPS not supplying (battery flat). Red.
- A PC, monitor or UPS plug that stops reporting while power evidently
  reaches it (the link before it is on, or the links after it still
  report) is shown as that plug dropping out, not as a power failure.

A mains plug that loses Wi-Fi looks the same as a mains failure; the
alert says so. The state rides along with `GET /api/plugs` as
`power_chain` (each link's supply, `mains`, `battery`, `none` or `unknown`,
plus the alerts with the time each was first seen), and every alert is
logged as it starts and clears. While a red or amber alert is active, a
banner under the navigation on every page says what happened and since
when, with a link to the room; **Dismiss** hides it on that screen until
the alerts change. Room in 3D colours the cables by supply (green mains,
amber battery, red none, grey not monitored), lights the PC's and UPS's
status lights and the monitor's screen accordingly, and lists the chain in
its sidebar; clicking a component's label opens it there with the links
that feed it. The Overview's VLC Room card has a **Room power** figure, and
the assistant's snapshot includes the chain and any alerts. The banner is
in-page only: the hotspot serves plain HTTP, where browsers do not allow
system notifications.

The pocket's eastern wall was moved 3.74 m east in `model/electronicslab.ifc`
(with the north wall, the pocket's south wall and the floor slab extended to
meet it) so the pocket's south wall measures 7.75 m, as on site. The Blender
source `model/electronicslab.blend` does not have this change yet.

### VLC room (LightNet-Sense)

Ported from the LightNet-Sense investigation (Nidal Boorany and Talhah
Patelia). Four wall ESP32-S3 receivers sample seven BPW34 photodiodes 4,000
times a second. Every board, and the room's ceiling camera Pi, joins the
twin's Wi-Fi like a smart plug and talks MQTT to the broker on this Pi: the
receivers stream binary blocks of samples, and the camera sends stills only
while a VLC page is open. The original's ceiling ESP32-S3, which blinked six
sensing LEDs at set frequencies and carried an AM2301 temperature and
humidity sensor, has been taken out of the room, and everything for it
(firmware, LED controls, room temperature) has been removed; the wall
receivers never depended on it. The protocol is in [vlc_firmware/PROTOCOL.md](vlc_firmware/PROTOCOL.md); the
ESP firmware, wiring and flashing in [vlc_firmware/README.md](vlc_firmware/README.md).
The server side (`pysim/vlc.py`) serves:

| Method | Route | Purpose |
| --- | --- | --- |
| GET | `/api/vlc?window=0.1` | Receivers (voltages, waveform of the last `window` s, frequency, coverage), the camera and the position model's state; `&track=1` also runs camera people tracking |
| POST | `/api/vlc/position/session` | `{}`: start a new training session |
| POST | `/api/vlc/position/capture` | `{"label", "split"}`: `empty`/`reference`, or a mark with `train`/`test` |
| POST | `/api/vlc/position/undo`, `/train`, `/live` | Remove the last capture, train, `{"running": true/false}` |

**Camera Pi.** It runs `vlc_firmware/camera_pi/lns_camera.py` as a service and joins
`BidvestTwinLab` by DHCP; no fixed address is needed. The agent needs only
Python, picamera2 and simplejpeg, which Raspberry Pi OS already has (its MQTT
client is built in), so it installs without internet. The hotspot gives its
clients none. From the twin Pi, with the camera Pi on the hotspot (find its
address with `ip neigh show dev uap0`; its MAC starts `d8:3a:dd`):

```bash
# on the twin Pi
scp vlc_firmware/camera_pi/lns_camera.py vlc_firmware/camera_pi/lns-camera.service <user>@<camera-ip>:
ssh <user>@<camera-ip>
```

then, in the camera Pi's home folder:

```bash
# on the camera Pi
sudo systemctl disable --now lightnet-sense-camera cloudflared 2>/dev/null   # the old HTTP stream and tunnel
sudo cp lns_camera.py /usr/local/bin/ && sudo cp lns-camera.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now lns-camera
journalctl -u lns-camera -n 20 --no-pager   # expect "Connected to the broker at 10.42.0.1:1883"
```

A camera Pi that is not on the hotspot yet joins it with (then reboot):

```bash
sudo nmcli connection add type wifi ifname wlan0 con-name BidvestTwinLab \
  ssid BidvestTwinLab wifi-sec.key-mgmt wpa-psk wifi-sec.psk BidvestTwin \
  ipv4.method auto connection.autoconnect-priority 10
```

If the VLC Room page says the camera is offline while `iw dev uap0 station
dump` lists the camera Pi, the agent is not running there: check
`systemctl status lns-camera` on the camera Pi.

The VLC Room page shows a still about once a second (`GET /api/vlc/camera.jpg`).

**Camera people tracking** (`pysim/vlc_people.py`) gives a camera position to
compare with the light-sensing estimate, shown as an orange block figure in
the Digital Twin beside the light-sensing figure, with the difference in
metres. It ports the team's classical detector (each still compared with an
empty-room camera reference) onto our own camera calibration
(`CameraCalibration`): a fisheye lens model and camera pose fitted to the
room's floor marks, fire extinguisher and wall bases (2 px RMS; the camera
hangs 2.24 m up, 0.35 m east and 0.43 m south of the room centre, tilted 8°).
Stills are used unrectified, so nothing is cropped or stretched at the edges,
and only pixels looking into the room count. Near the camera a person is
placed by their body's core at a 1.2 m effective height; further out, by
their feet, which also places someone cut off by the frame edge. Tracks are
Kalman-filtered and carry a heading: the direction of travel once someone has
walked about 0.35 m, refined while standing under the camera by their
shoulder line (the earlier heading settles which way they face, so a turn of
more than 90° on the spot is not seen). On synthetic people drawn through the
calibration, positions are within about 0.15 m across the room and 0.1 m
along the walls, and headings within about 10°. Capture the reference with
nobody in the room (**Capture camera reference** on the VLC Room page; the
light-sensing reference also refreshes it). The camera hangs from a fixed
point but turns on its mount when knocked (6° between 20 and 23 November, 3°
more by the 24th). **Re-align camera** measures such a turn against the
reference from the room's fixed features (walls, floor fittings, columns,
the fire extinguisher), corrects the pose and turns the reference to match,
with anyone in the room; capturing a new reference checks for a turn first.
Corrected poses are kept in `data/vlc/camera-pose.json`. If the camera is
moved rather than turned (it says so), the pose needs refitting. It needs OpenCV (`sudo apt install
python3-opencv`, included in `setup.sh`) and runs about twice a second while
the VLC Room page or the room in 3D is open. The team's later RAPiD detector is not ported: it needs
PyTorch and 235 MB of non-commercially licensed weights.

**Camera check of light sensing** (`pysim/vlc_camera_check.py`, a card on the
VLC Room page) uses the camera instead of hand-made captures on three marks.
While recording, every second the photodiodes' mean and AC RMS are stored with
what the camera saw: one person at a tracked position, or nobody (kept once
every 5 s as an empty-room reading). Seconds the camera is unsure of are
skipped and counted. Each reading is compared with the empty-room readings
nearest in time, so slow lighting changes are absorbed, and a photodiode stuck
at a rail is left out. **Evaluate** tests a k-nearest-neighbour estimate of
position (and of whether anybody is there) against the camera on two-minute
spells held out in turn, and compares its error with simply guessing the
average position: the verdict is *works*, *coarse*, *no position
information* or *not enough data* (it needs 300 s of one person over at
least four spells and six half-metre floor squares, and 40 empty-room
readings). **Live estimate** then shows the light-sensing position beside the
camera's on a plan of the room. The camera is good to about a third of a
metre, so smaller errors are not resolved. Recordings stay in
`data/vlc/camera_check/`.

The **VLC Room** page shows every photodiode live and trains the position
model; **Room in 3D** shows the room model with the photodiodes, standing
marks, desk equipment and the live prediction. Training
(`pysim/vlc_position.py`) follows the original method, except that the
original first switched all six ceiling LEDs to one frequency (80 Hz): with
the ceiling ESP gone, captures use the room's light as it is, so keep the
lighting the same for the reference, the captures and live prediction, and
start a new session for any model trained with the LEDs. Each photodiode's
mean and AC RMS over four seconds form a fingerprint, an empty-room reference
is subtracted, and a small NumPy network learns three marked standing
positions (centre, north-east, south-west). It predicts only those marks, for
one person in a fixed scene: there is no empty-room class or person count.
Each capture needs the original's minimum of 13,600 samples per photodiode
(85% of four seconds); over a lossy link it keeps collecting for up to 30 s
to get them, and the reference leaves out any photodiode that cannot.
Sessions are saved under `data/vlc/` (not committed; override with
`VLC_DATA_DIR`).

The Pi's single Wi-Fi chip hosts the hotspot on the channel of its own
Wi-Fi connection, so a roam there briefly cuts off every device on the
hotspot; `HOTSPOT_PIN_CLIENT=1` holds the Pi on its current access point (no
roaming or background scans). The VLC boards ride out such a cut: each
rejoins by itself, and restarts if it cannot reach the broker for two
minutes. Hotspot chips also cap the number of clients (often about ten); the
planned dedicated access point removes that limit with no firmware change,
as long as it keeps the same Wi-Fi name and the Pi keeps 10.42.0.1.

### Room lights (Lights API)

The room's LED beacons are run by the Internet of Light service, not by
this Pi, and the twin reaches them through its Lights API v1
(`https://rtls.setraholdings.africa/api/v1`). `pysim/lights.py` polls
`GET /lights` every 3 s while a page shows them and passes changes on; the
**Room lights** card on the VLC Room page shows each light's state and has:

- **Mode**: Off, On (steady) or Beacon (flickers at its frequency, too fast
  to see, so receivers can locate themselves). A light marked
  *Positioning* only helps locate people while it is a beacon, so the page
  asks before switching one away from beacon.
- **Brightness**: the beacon strength, 5-100 %. The service applies it in
  beacon mode; it is sent when the slider is released, because the service
  allows 30 changes a minute per light.
- **Frequency**: shown, but it **cannot be changed** from the twin: the API
  refuses it (422) and leaves it to the service's system owner.
- **Identify** (blink at 2 Hz for 8 s) and **Send data** (text or bits, up
  to 500 bits, as light). Both need the light online; a mode or brightness
  change made while it is offline is applied when it reconnects.

| Method | Path | Does |
|---|---|---|
| GET | `/api/lights` | Every light, as the service last reported it |
| POST | `/api/lights/<id>` | `{"mode": "off"\|"on"\|"beacon", "power": 0.05-1}`, either or both |
| POST | `/api/lights/<id>/identify` | Blink it to find it |
| POST | `/api/lights/<id>/transmit` | `{"bits": "0101…", "baud": 10}` (ms per bit) |

The API needs no token yet. When the service starts asking for one, put it
in the server's environment as `LIGHTS_API_TOKEN` (never in the page); the
VLC Room page says so if it is missing. `LIGHTS_API_URL` points the twin at
another server.

### Live sensors

The server runs directly on the Pi so it can reach the hardware, and the
Overview page shows live readings:

- **BME280** on I2C bus 1 (address 0x76 or 0x77, auto-detected): temperature,
  barometric pressure and humidity. Wire VIN to 3.3V (pin 1), GND to pin 6,
  SDA to pin 3 and SCL to pin 5. A BMP280 also works, without humidity.
- **Raspberry Pi camera** via picamera2, shown as a still refreshed about once a
  second. The image is rotated 180° because the lab camera is mounted upside
  down; set `TWIN_CAMERA_ROTATION=0` for an upright camera.

`./setup.sh` enables I2C and installs picamera2; reboot once afterwards. The
server exposes `/api/telemetry` (JSON) and `/api/camera/snapshot.jpg`. Any
sensor that is missing reports `available: false` and its cards show "—", so
the site also runs on a machine with no hardware attached. No page shows invented values: there is no light sensor or lighting
controller yet, so those cards say so.

### Workstation power (smart plugs)

Each of the 90 workstations takes its status and power draw from the smart plug
allocated to it. Once a plug is initialised it is listed first on the
**Assets & Plugs** page as a spare plug; pick what it powers there, or use the
**Smart plug** picker on the asset's own row (one plug per station; picking a station that already has a plug replaces it).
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

The script builds the production site and creates a temporary WPA2 hotspot **alongside** the Pi's current Wi-Fi, which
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
(700 px and below) the Assets & Plugs table becomes one card per row,
controls are larger to tap, and opening a table in the Digital Twin zooms the
3D view onto it (closing it zooms back out). Wider screens are unaffected.

Press `Ctrl+C` to stop it; the hotspot is removed on the way out. On its own
it will **not** start when the Pi boots; it only runs after you invoke
`./run.sh`, or at boot once you enable [Start at boot](#start-at-boot).

The port, hotspot name, password, and displayed local domain are configurable:

```bash
PORT=8080 HOTSPOT_SSID="Twin Lab" HOTSPOT_PASSWORD="choose-a-password" ./run.sh
```

Stopping the script removes the temporary hotspot and allows NetworkManager to
reconnect to its usual saved network. The hotspot profile has autostart disabled
and is also removed during cleanup, so it cannot start when the Pi boots.

### Smart plugs (Tasmota)

`run.sh` also starts a mosquitto broker that is reachable
only on the hotspot (`hotspot/mosquitto.conf`), and the **Assets & Plugs** tab
shows every Tasmota plug connected to it: on/off control, live load, voltage,
current, energy used today and Wi-Fi signal. `./setup.sh` installs mosquitto,
`python3-paho-mqtt` and `iw`.

To add a plug:

1. Plug it in and switch it on. A factory-fresh or reset plug opens an open
   setup network called `tasmota-XXXXXX-NNNN`.
2. On the Assets & Plugs tab press **Scan for plugs**, give the plug a name and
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

This installs a systemd service, `bidvest-twin`, that runs `./run.sh`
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

```bash
# 1. backend: the web server and APIs on port 8000
python3 pysim/server.py

# 2. frontend: Vite dev server with hot reload (5173); /api is proxied to 8000
cd frontend
npm run dev
```

Open the printed Vite URL (typically <http://localhost:5173/>).

## Licence

Private. No open-source licence applies at this stage.
