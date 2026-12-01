"""
Tasmota smart plugs: live state over MQTT, and Wi-Fi onboarding.

Plugs live on the Pi's lab hotspot (see hotspot/radio.sh) and talk to the
mosquitto broker run.sh starts there. This module keeps one MQTT client
subscribed to every plug's default Tasmota topics, so a plug appears in
the web GUI as soon as it connects, and publishes power commands back.

Getting a new plug onto that network ("initialising" it) has two stages:

  1. Wi-Fi. A factory-fresh plug opens its own setup network,
     tasmota-XXXXXX-NNNN, at 192.168.4.1. The Pi's radio works on one
     channel at a time, so wlan0 leaves the building Wi-Fi for about a
     minute, joins that network, sends the hotspot credentials plus the
     broker address, then reconnects (hotspot/radio.sh join/leave).
  2. MQTT. A plug already on the hotspot but not on the broker (joined
     by hand from a phone, say) is found by an HTTP sweep of the hotspot
     subnet and sent the broker address directly.

Both run as background jobs the GUI polls, since stage 1 takes about a
minute. Everything degrades to `available: false` when paho-mqtt or the
broker is missing (a machine without them, say).

Initialised plugs are allocated to lab workstations. By default a
station is one unit on one plug; a station can instead be split into its
four instruments (multimeter, oscilloscope, DC power supply, function
generator), each on its own plug. Allocation targets are therefore either
"workstation_NN" or "workstation_NN:<component>". The devices of the DSL
Lab (the work area by the VLC room) and of the VLC room itself are targets
of their own, one plug each, named in AREA_DEVICES. The VLC room's mains,
UPS, PC and monitor plugs form a power chain (power_chain.py) whose state
and alerts ride along with status(). Allocations and the set of split stations are saved
to STATION_PLUGS_FILE so they survive a restart. Toggling a station between the two modes keeps the allocations
of the other mode, so switching back restores them.
"""

from __future__ import annotations

import concurrent.futures
import ipaddress
import json
import logging
import os
import re
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path

try:
    import paho.mqtt.client as mqtt
except ImportError:  # pragma: no cover - depends on the host
    mqtt = None

import power_chain


logger = logging.getLogger("pysim.plugs")

# Where this server reaches the broker (loopback listener, see
# hotspot/mosquitto.conf) and where the plugs reach it (the hotspot).
MQTT_HOST = os.environ.get("MQTT_HOST", "127.0.0.1")
MQTT_PORT = int(os.environ.get("MQTT_PORT", "1883"))
HOTSPOT_ADDRESS = os.environ.get("HOTSPOT_ADDRESS", "10.42.0.1")
PLUG_MQTT_PORT = int(os.environ.get("PLUG_MQTT_PORT", "1883"))
HOTSPOT_SSID = os.environ.get("HOTSPOT_SSID", "")
HOTSPOT_PASSWORD = os.environ.get("HOTSPOT_PASSWORD", "")
WIFI_INTERFACE = os.environ.get("WIFI_INTERFACE", "wlan0")
# Set by run.sh when it manages the radio and can run the helper via sudo.
RADIO_HELPER = os.environ.get("TWIN_RADIO_HELPER", "")

TASMOTA_SETUP_ADDRESS = "192.168.4.1"
# Tasmota's default setup SSID is "<hostname>-<chip id>", hostname being
# tasmota-<last 6 hex digits of the MAC>.
SETUP_SSID_RE = re.compile(r"^tasmota[-_]([0-9A-Fa-f]{6})(?:-\d+)?$", re.IGNORECASE)
TOPIC_RE = re.compile(r"^[A-Za-z0-9_-]{1,32}$")

# Known hardware. A long button press (Reset 1) wipes a Tasmota plug back to
# a generic module, losing its pin map, so initialising can restore it.
# Templates are the vendor's own; see templates.blakadder.com for others.
DEVICE_PROFILES = {
    "smartpad-em32": {
        "label": "SmartPad EM32 16A plug",
        # store.smartpad.co.za; pins match devices.esphome.io (BL0937 meter).
        "template": '{"NAME":"SmartPad EM32","GPIO":[0,320,0,2656,224,2624,576,2720,'
                    '0,0,0,0,0,0,0,0,0,0,0,2656,32,0],"FLAG":0,"BASE":1}',
    },
}

STATION_COUNT = 90
STATION_RE = re.compile(r"^workstation_(\d{2})$")
COMPONENTS = ("multimeter", "oscilloscope", "power_supply", "function_generator")
TARGET_RE = re.compile(r"^(workstation_\d{2})(?::(" + "|".join(COMPONENTS) + r"))?$")
# Mirrors DSL_DEVICES and VLC_ROOM_DEVICES in frontend/src/data/workstations.ts.
# The room lights keep their original "dsl_" id so saved allocations stay.
DSL_DEVICES = ("dsl_monitor_1", "dsl_monitor_2", "dsl_oscilloscope")
VLC_ROOM_DEVICES = ("vlc_mains", "vlc_ups", "vlc_pc", "vlc_monitor", "dsl_vlc_lights")
AREA_DEVICES = DSL_DEVICES + VLC_ROOM_DEVICES
STATION_PLUGS_FILE = Path(os.environ.get(
    "STATION_PLUGS_FILE",
    Path(__file__).resolve().parent.parent / "data" / "station_plugs.json",
))

TELE_PERIOD_S = 10
JOIN_TIMEOUT_S = 180
MQTT_WAIT_S = 90


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _clean_name(name: str) -> str:
    # Tasmota splits Backlog on ';' and caps FriendlyName at 32 chars.
    return re.sub(r"[;\"\\]", "", name).strip()[:32]


def _tasmota_get(host: str, command: str, timeout: float = 3.0) -> dict:
    """Run one Tasmota console command over HTTP and return its JSON reply."""
    url = f"http://{host}/cm?" + urllib.parse.urlencode({"cmnd": command})
    with urllib.request.urlopen(url, timeout=timeout) as res:
        body = res.read().decode("utf-8", "replace")
    return json.loads(body)


class SetupError(RuntimeError):
    pass


class PlugManager:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._plugs: dict[str, dict] = {}
        self._client = None
        self._connected = False
        self._error: str | None = None
        self._jobs: dict[str, dict] = {}
        self._radio_busy = threading.Lock()
        self._stations, self._split = self._load_stations()

    # ------------------------------------------------------------------
    # MQTT
    # ------------------------------------------------------------------

    def start(self) -> None:
        if mqtt is None:
            self._error = "paho-mqtt is not installed (sudo apt install python3-paho-mqtt)"
            logger.info("Smart plugs disabled: %s", self._error)
            return
        kwargs = {"client_id": f"twin-server-{uuid.uuid4().hex[:6]}"}
        if hasattr(mqtt, "CallbackAPIVersion"):
            kwargs["callback_api_version"] = mqtt.CallbackAPIVersion.VERSION2
        client = mqtt.Client(**kwargs)
        client.on_connect = self._on_connect
        client.on_disconnect = self._on_disconnect
        client.on_message = self._on_message
        client.reconnect_delay_set(min_delay=1, max_delay=10)
        self._client = client
        self._error = f"connecting to broker at {MQTT_HOST}:{MQTT_PORT}"
        client.connect_async(MQTT_HOST, MQTT_PORT, keepalive=30)
        client.loop_start()

    def stop(self) -> None:
        if self._client is not None:
            self._client.loop_stop()
            self._client.disconnect()

    def _on_connect(self, client, _userdata, _flags, reason_code, *_rest) -> None:
        if getattr(reason_code, "is_failure", reason_code != 0):
            self._error = f"broker refused connection ({reason_code})"
            return
        self._connected = True
        self._error = None
        logger.info("Connected to MQTT broker at %s:%d", MQTT_HOST, MQTT_PORT)
        client.subscribe([("tele/+/+", 0), ("stat/+/+", 0)])
        # "tasmotas" is Tasmota's default group topic: every plug answers.
        client.publish("cmnd/tasmotas/Status", "0")

    def _on_disconnect(self, _client, _userdata, *_rest) -> None:
        self._connected = False
        self._error = f"lost connection to broker at {MQTT_HOST}:{MQTT_PORT}; retrying"

    def _on_message(self, client, _userdata, msg) -> None:
        parts = msg.topic.split("/")
        if len(parts) != 3:
            return
        prefix, topic, suffix = parts
        text = msg.payload.decode("utf-8", "replace")
        if prefix == "tele" and suffix == "LWT" and not text:
            return  # a cleared retained LWT, from forget()
        try:
            data = json.loads(text) if text.startswith("{") else None
        except ValueError:
            data = None

        with self._lock:
            plug = self._plugs.get(topic)
            if plug is None:
                plug = self._plugs[topic] = {
                    "topic": topic, "name": topic, "online": False, "power": None,
                    "energy": None, "ip": None, "mac": None, "signal": None,
                    "firmware": None, "last_seen": None,
                }
                client.publish(f"cmnd/{topic}/Status", "0")
            plug["last_seen"] = _now()

            if prefix == "tele" and suffix == "LWT":
                was_online = plug["online"]
                plug["online"] = text == "Online"
                if plug["online"] and not was_online:
                    client.publish(f"cmnd/{topic}/Status", "0")
            elif suffix == "POWER" or suffix == "POWER1":
                plug["power"] = text
                plug["online"] = True
            elif data is not None:
                plug["online"] = True
                self._merge(plug, data)
                if suffix == "STATE" and str(data.get("Time", "")).startswith("1970"):
                    self._set_clock(client, topic)
        # Stamp and log power alerts as they happen, not only when polled.
        self.power_status()

    @staticmethod
    def _set_clock(client, topic: str) -> None:
        """Give a plug the Pi's time. The hotspot has no route to an NTP
        server, and a plug stuck in 1970 never rolls its "Today" energy
        count over at midnight. `Time <epoch>` sets UTC and stops NTP tries;
        the timezone follows the Pi's."""
        offset = time.localtime().tm_gmtoff
        sign = "+" if offset >= 0 else "-"
        hours, minutes = divmod(abs(offset) // 60, 60)
        client.publish(f"cmnd/{topic}/Backlog",
                       f"Timezone {sign}{hours:02d}:{minutes:02d}; Time {int(time.time())}")
        logger.info("Set the clock on %s", topic)

    @staticmethod
    def _merge(plug: dict, data: dict) -> None:
        """Fold any Tasmota JSON payload (STATE, SENSOR, RESULT, STATUSn) in."""
        for key in ("POWER", "POWER1"):
            if isinstance(data.get(key), str):
                plug["power"] = data[key]
                break
        sts = data.get("StatusSTS") or data
        if isinstance(sts.get("Wifi"), dict):
            plug["signal"] = sts["Wifi"].get("RSSI")
        for key in ("POWER", "POWER1"):
            if isinstance(sts.get(key), str):
                plug["power"] = sts[key]
                break
        sns = data.get("StatusSNS") or data
        if isinstance(sns.get("ENERGY"), dict):
            plug["energy"] = sns["ENERGY"]
        status = data.get("Status")
        if isinstance(status, dict):
            names = status.get("FriendlyName")
            name = names[0] if isinstance(names, list) and names else status.get("DeviceName")
            if name:
                plug["name"] = name
        if isinstance(data.get("FriendlyName1"), str):
            plug["name"] = data["FriendlyName1"]
        net = data.get("StatusNET")
        if isinstance(net, dict):
            plug["ip"] = net.get("IPAddress", plug["ip"])
            plug["mac"] = net.get("Mac", plug["mac"])
        fwr = data.get("StatusFWR")
        if isinstance(fwr, dict):
            plug["firmware"] = fwr.get("Version", plug["firmware"])

    def _publish(self, topic: str, payload: str) -> None:
        if not self._connected:
            raise SetupError("not connected to the MQTT broker")
        self._client.publish(topic, payload)

    # ------------------------------------------------------------------
    # Public API used by server.py
    # ------------------------------------------------------------------

    def status(self) -> dict:
        with self._lock:
            plugs = sorted((dict(p) for p in self._plugs.values()),
                           key=lambda p: (p["name"] or p["topic"]).lower())
            stations = dict(self._stations)
            split = sorted(self._split)
        return {
            "ts": _now(),
            "available": self._connected,
            "error": self._error,
            "hotspot": {"ssid": HOTSPOT_SSID or None, "password": HOTSPOT_PASSWORD or None,
                        "address": HOTSPOT_ADDRESS},
            "hotspot_up": self._hotspot_up(),
            "automatic_setup": bool(RADIO_HELPER),
            "profiles": [{"id": k, "label": v["label"]} for k, v in DEVICE_PROFILES.items()],
            "plugs": plugs,
            "stations": stations,
            "split": split,
            "power_chain": power_chain.tracker.stamp(power_chain.evaluate(plugs, stations)),
        }

    def power_status(self) -> dict:
        """The VLC room's power chain and alerts (power_chain.py)."""
        with self._lock:
            plugs = [dict(p) for p in self._plugs.values()]
            stations = dict(self._stations)
        return power_chain.tracker.stamp(power_chain.evaluate(plugs, stations))

    def _known(self, topic: str) -> None:
        if not TOPIC_RE.match(topic) or topic not in self._plugs:
            raise KeyError(topic)

    def set_power(self, topic: str, state: str) -> None:
        self._known(topic)
        state = state.upper()
        if state not in ("ON", "OFF", "TOGGLE"):
            raise ValueError("state must be ON, OFF or TOGGLE")
        self._publish(f"cmnd/{topic}/POWER", state)

    def rename(self, topic: str, name: str) -> None:
        self._known(topic)
        name = _clean_name(name)
        if not name:
            raise ValueError("name must not be empty")
        self._publish(f"cmnd/{topic}/Backlog", f"FriendlyName1 {name}; DeviceName {name}")
        with self._lock:
            self._plugs[topic]["name"] = name

    def forget(self, topic: str) -> None:
        """Drop a plug from the list. It reappears if it comes back online."""
        self._known(topic)
        if self._connected:
            self._client.publish(f"tele/{topic}/LWT", "", retain=True)
        with self._lock:
            self._plugs.pop(topic, None)
            if topic in self._stations.values():
                self._stations = {s: t for s, t in self._stations.items() if t != topic}
                self._save_stations()

    # ------------------------------------------------------------------
    # Station allocation
    # ------------------------------------------------------------------

    @staticmethod
    def _valid_station(station: str) -> bool:
        m = STATION_RE.match(station)
        return bool(m) and 1 <= int(m.group(1)) <= STATION_COUNT

    @classmethod
    def _valid_target(cls, target: str) -> bool:
        if target in AREA_DEVICES:
            return True
        m = TARGET_RE.match(target)
        return bool(m) and cls._valid_station(m.group(1))

    def _load_stations(self) -> tuple[dict[str, str], set[str]]:
        try:
            data = json.loads(STATION_PLUGS_FILE.read_text("utf-8"))
        except FileNotFoundError:
            return {}, set()
        except (OSError, ValueError) as exc:
            logger.warning("Ignoring unreadable %s: %s", STATION_PLUGS_FILE, exc)
            return {}, set()
        if not isinstance(data, dict):
            return {}, set()
        # The original format was a flat {station: topic} map.
        if "allocations" in data:
            allocations, split = data["allocations"], data.get("split", [])
        else:
            allocations, split = data, []
        if not isinstance(allocations, dict) or not isinstance(split, list):
            return {}, set()
        return (
            {t: p for t, p in allocations.items()
             if isinstance(p, str) and self._valid_target(t) and TOPIC_RE.match(p)},
            {s for s in split if isinstance(s, str) and self._valid_station(s)},
        )

    def _save_stations(self) -> None:
        """Write allocations atomically. Caller holds self._lock."""
        tmp = STATION_PLUGS_FILE.with_suffix(".tmp")
        data = {"allocations": self._stations, "split": sorted(self._split)}
        try:
            STATION_PLUGS_FILE.parent.mkdir(parents=True, exist_ok=True)
            with tmp.open("w", encoding="utf-8") as f:
                f.write(json.dumps(data, indent=2, sort_keys=True))
                f.flush()
                # On disk before the rename, so a power cut leaves either
                # the old file or the new one, never an empty one.
                os.fsync(f.fileno())
            os.replace(tmp, STATION_PLUGS_FILE)
        except OSError as exc:
            raise SetupError(f"could not save station allocations ({exc})") from exc

    def allocate(self, topic: str, target: str) -> None:
        """Allocate a plug to a station or one of its components, replacing
        whichever plug that target had. An empty target unallocates the
        plug, which works even for a plug that has not reported since the
        server restarted."""
        if target:
            self._known(topic)
            if not self._valid_target(target):
                raise ValueError("unknown station or component")
        elif not TOPIC_RE.match(topic):
            raise KeyError(topic)
        with self._lock:
            stations = {t: p for t, p in self._stations.items() if p != topic}
            if target:
                stations[target] = topic
            previous, self._stations = self._stations, stations
            try:
                self._save_stations()
            except SetupError:
                self._stations = previous
                raise

    def set_split(self, station: str, split: bool) -> None:
        """Treat a station as one unit (the default) or as four components.
        Allocations for the inactive mode are kept for switching back."""
        if not self._valid_station(station):
            raise ValueError("unknown station")
        with self._lock:
            previous = set(self._split)
            if split:
                self._split.add(station)
            else:
                self._split.discard(station)
            try:
                self._save_stations()
            except SetupError:
                self._split = previous
                raise

    # ------------------------------------------------------------------
    # Discovery
    # ------------------------------------------------------------------

    def scan(self) -> dict:
        """Find plugs in setup mode (by Wi-Fi) and plugs on the hotspot
        that are not yet on the broker (by HTTP)."""
        return {"setup_networks": self._setup_networks(), "unconfigured": self._unconfigured()}

    def _setup_networks(self) -> list[dict]:
        # NetworkManager's cached results only. Forcing a rescan sends the
        # shared radio off-channel for seconds, which drops every plug and
        # phone on the hotspot mid-scan.
        found: dict[str, dict] = {}
        self._list_setup_networks(found)
        return sorted(found.values(), key=lambda n: -n["signal"])

    @staticmethod
    def _list_setup_networks(found: dict[str, dict]) -> None:
        try:
            out = subprocess.run(
                ["nmcli", "-t", "-f", "SSID,SIGNAL,CHAN", "device", "wifi", "list",
                 "ifname", WIFI_INTERFACE, "--rescan", "no"],
                capture_output=True, text=True, timeout=15, check=True,
            ).stdout
        except (OSError, subprocess.SubprocessError) as exc:
            logger.warning("Wi-Fi scan failed: %s", exc)
            return
        for line in out.splitlines():
            # nmcli -t escapes ':' inside fields as '\:'.
            fields = re.split(r"(?<!\\):", line)
            if len(fields) < 3:
                continue
            ssid = fields[0].replace("\\:", ":")
            m = SETUP_SSID_RE.match(ssid)
            if not m:
                continue
            signal = int(fields[1]) if fields[1].isdigit() else 0
            if ssid not in found or signal > found[ssid]["signal"]:
                found[ssid] = {"ssid": ssid, "signal": signal, "id": m.group(1).upper(),
                               "channel": fields[2]}

    @staticmethod
    def _hotspot_up() -> bool:
        # Binding succeeds only when the address is on one of our interfaces.
        try:
            with socket.socket() as s:
                s.bind((HOTSPOT_ADDRESS, 0))
            return True
        except OSError:
            return False

    def _unconfigured(self) -> list[dict]:
        # Without the hotspot, 10.42.0.x would route out over the building
        # network, and sweeping someone else's subnet is not acceptable.
        if not self._hotspot_up():
            return []
        net = ipaddress.ip_network(f"{HOTSPOT_ADDRESS}/24", strict=False)
        hosts = [str(h) for h in net.hosts() if str(h) != HOTSPOT_ADDRESS]
        with self._lock:
            on_broker = {p["ip"] for p in self._plugs.values() if p["online"] and p["ip"]}

        def probe(ip: str) -> dict | None:
            if ip in on_broker:
                return None
            try:
                status = _tasmota_get(ip, "Status 0", timeout=1.0)
            except (OSError, ValueError):
                return None
            st = status.get("Status", {})
            mqt = status.get("StatusMQT", {})
            names = st.get("FriendlyName") or [st.get("DeviceName") or st.get("Topic")]
            return {"ip": ip, "name": names[0], "topic": st.get("Topic"),
                    "mac": status.get("StatusNET", {}).get("Mac"),
                    "mqtt_host": mqt.get("MqttHost")}

        with concurrent.futures.ThreadPoolExecutor(max_workers=64) as pool:
            return [r for r in pool.map(probe, hosts) if r]

    # ------------------------------------------------------------------
    # Setup jobs
    # ------------------------------------------------------------------

    def job(self, job_id: str) -> dict:
        with self._lock:
            return json.loads(json.dumps(self._jobs[job_id]))

    @staticmethod
    def _profile(profile: str) -> str:
        if profile and profile not in DEVICE_PROFILES:
            raise ValueError("unknown device profile")
        return profile

    def start_setup(self, ssid: str, name: str, profile: str = "") -> str:
        m = SETUP_SSID_RE.match(ssid)
        if not m:
            raise ValueError("not a Tasmota setup network")
        if not RADIO_HELPER:
            raise SetupError("automatic setup needs the server started by ./run.sh")
        if not HOTSPOT_SSID or not HOTSPOT_PASSWORD:
            raise SetupError("hotspot credentials are not configured")
        return self._spawn("setup", self._run_setup, ssid, m.group(1).upper(), _clean_name(name),
                           self._profile(profile))

    def start_configure(self, ip: str, name: str, profile: str = "") -> str:
        addr = ipaddress.ip_address(ip)
        if addr not in ipaddress.ip_network(f"{HOTSPOT_ADDRESS}/24", strict=False):
            raise ValueError("address is not on the hotspot")
        return self._spawn("configure", self._run_configure, str(addr), _clean_name(name),
                           self._profile(profile))

    def _spawn(self, kind: str, target, *args) -> str:
        if not self._radio_busy.acquire(blocking=False):
            raise SetupError("another plug is being set up; wait for it to finish")
        job_id = uuid.uuid4().hex[:10]
        with self._lock:
            self._jobs[job_id] = {"id": job_id, "kind": kind, "state": "running",
                                  "steps": [], "error": None, "topic": None}

        def run() -> None:
            try:
                target(job_id, *args)
                self._update(job_id, state="done")
            except Exception as exc:  # reported to the GUI, not raised
                logger.warning("Plug %s job failed: %s", kind, exc)
                self._update(job_id, state="error", error=str(exc))
            finally:
                self._radio_busy.release()

        threading.Thread(target=run, name=f"plug-{kind}", daemon=True).start()
        return job_id

    def _update(self, job_id: str, **fields) -> None:
        with self._lock:
            self._jobs[job_id].update(fields)

    def _step(self, job_id: str, text: str) -> None:
        logger.info("Plug setup: %s", text)
        with self._lock:
            steps = self._jobs[job_id]["steps"]
            if steps:
                steps[-1]["done"] = True
            steps.append({"text": text, "done": False})

    def _radio(self, *args: str) -> str:
        res = subprocess.run(["sudo", "-n", RADIO_HELPER, *args],
                             capture_output=True, text=True, timeout=JOIN_TIMEOUT_S)
        if res.returncode != 0:
            detail = (res.stderr or res.stdout).strip().splitlines()
            if any("password is required" in line for line in detail):
                raise SetupError("sudo access expired; restart ./run.sh")
            message = detail[-1] if detail else f"radio helper exited {res.returncode}"
            raise SetupError(message.removeprefix("Error: "))
        return res.stdout.strip()

    def _backlog(self, name: str, profile: str, *, wifi: bool) -> str:
        cmds = []
        if profile:
            # Module 0 selects the template just loaded.
            cmds += [f"Template {DEVICE_PROFILES[profile]['template']}", "Module 0"]
        cmds += [f"MqttHost {HOTSPOT_ADDRESS}", f"MqttPort {PLUG_MQTT_PORT}",
                f"TelePeriod {TELE_PERIOD_S}"]
        if name:
            cmds += [f"FriendlyName1 {name}", f"DeviceName {name}"]
        # Wi-Fi last: Tasmota restarts once the backlog has drained.
        if wifi:
            cmds += [f"SSID1 {HOTSPOT_SSID}", f"Password1 {HOTSPOT_PASSWORD}"]
        return "Backlog " + "; ".join(cmds)

    def _run_setup(self, job_id: str, ssid: str, mac_id: str, name: str, profile: str) -> None:
        topic = f"tasmota_{mac_id}"
        self._update(job_id, topic=topic)
        self._step(job_id, f"Pausing the hotspot and Wi-Fi, joining {ssid}")
        self._radio("join", ssid)
        mqtt_sent = True
        try:
            self._step(job_id, "Sending the hotspot Wi-Fi and MQTT settings")
            try:
                _tasmota_get(TASMOTA_SETUP_ADDRESS, self._backlog(name, profile, wifi=True), timeout=8)
            except (OSError, ValueError) as exc:
                # Older builds only expose the Wi-Fi form in setup mode; MQTT
                # is then sent once the plug is on the hotspot.
                logger.info("Console unavailable in setup mode (%s); using Wi-Fi form", exc)
                mqtt_sent = False
                form = urllib.parse.urlencode({"s1": HOTSPOT_SSID, "p1": HOTSPOT_PASSWORD, "save": ""})
                try:
                    urllib.request.urlopen(f"http://{TASMOTA_SETUP_ADDRESS}/wi?{form}", timeout=8).read()
                except OSError as exc2:
                    raise SetupError(f"the plug did not accept the Wi-Fi settings ({exc2})") from exc2
            time.sleep(3)
        finally:
            self._step(job_id, "Reconnecting the Pi's Wi-Fi and restarting the hotspot")
            self._radio("leave")

        self._step(job_id, "Waiting for the plug to join the hotspot")
        if mqtt_sent and self._wait_online(topic, mac_id):
            self._finish(job_id, topic, name)
            return
        ip = self._find_on_hotspot(mac_id)
        if not ip:
            raise SetupError("the plug did not join the hotspot; it reopens its setup network "
                             "after about 3 minutes, so try again then")
        # Only reached when the Wi-Fi form fallback was used, so the
        # template and MQTT settings still need sending.
        self._configure_ip(job_id, ip, name, profile)

    def _run_configure(self, job_id: str, ip: str, name: str, profile: str) -> None:
        self._configure_ip(job_id, ip, name, profile)

    def _configure_ip(self, job_id: str, ip: str, name: str, profile: str) -> None:
        self._step(job_id, f"Sending MQTT settings to the plug at {ip}")
        try:
            status = _tasmota_get(ip, "Status 0")
            topic = status["Status"]["Topic"]
            _tasmota_get(ip, self._backlog(name, profile, wifi=False))
        except (OSError, ValueError, KeyError) as exc:
            raise SetupError(f"could not configure the plug at {ip} ({exc})") from exc
        self._update(job_id, topic=topic)
        self._step(job_id, "Waiting for the plug to connect to the broker")
        if not self._wait_online(topic, None):
            raise SetupError(f"the plug at {ip} did not connect to the broker at "
                             f"{HOTSPOT_ADDRESS}:{PLUG_MQTT_PORT}")
        self._finish(job_id, topic, name)

    def _finish(self, job_id: str, topic: str, name: str) -> None:
        self._update(job_id, topic=topic)
        with self._lock:
            steps = self._jobs[job_id]["steps"]
            if steps:
                steps[-1]["done"] = True
        logger.info("Plug %s (%s) is online", name or topic, topic)

    def _wait_online(self, topic: str, mac_id: str | None) -> bool:
        deadline = time.monotonic() + MQTT_WAIT_S
        while time.monotonic() < deadline:
            with self._lock:
                for p in self._plugs.values():
                    mac = (p["mac"] or "").replace(":", "").upper()
                    if p["online"] and (p["topic"] == topic or (mac_id and mac.endswith(mac_id))):
                        return True
            time.sleep(1)
        return False

    def _find_on_hotspot(self, mac_id: str) -> str | None:
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            for plug in self._unconfigured():
                if (plug["mac"] or "").replace(":", "").upper().endswith(mac_id):
                    return plug["ip"]
            time.sleep(5)
        return None


manager = PlugManager()
