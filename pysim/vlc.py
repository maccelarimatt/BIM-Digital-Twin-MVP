"""
Visible-light sensing (VLC) room: wall photodiode receivers and the ceiling
LED transmitter, over the LightNet-Sense ESP-Mesh-Lite network.

Ported from LightNet-Sense (sensing/rx_network.py and sensing/ceiling_network.py,
Nidal Boorany and Talhah Patelia), without its FastAPI/pydantic layer.

The ESPs reach this host through the Pi's `LNS-2.4G` hotspot at 10.42.0.1:

  - Each wall receiver (ESP32-S3, two BPW34 photodiodes) sends blocks of 32
    timestamped LEFT/RIGHT sample pairs, 4,000 pairs per second, as JSON over
    UDP port 5557 (protocol `lns-rx-v2`).
  - The ceiling ESP sends its eight LED output frequencies and its AM2301
    temperature/humidity about once a second (`lns-ceiling-v1`), and accepts
    `LNS_CEILING_SET <gpio> <hz> <nonce>`, acknowledging with the same nonce.

Nothing here invents readings: a board that stops sending goes stale after
five seconds, and with no network at all `available` is false.

Discovery broadcasts are off by default because the boards send unprompted;
set VLC_BROADCAST (e.g. 10.42.0.255) to also poll them.

Watchdog: after the hotspot restarts or the ESPs lose power, the ceiling ESP
can stay associated with the hotspot yet pass no traffic at all, which holds
the whole mesh silent. When the ceiling ESP is associated but has sent
nothing for WATCHDOG_SECONDS, it is deauthenticated through the hotspot's
wpa_supplicant (wpa_cli; the netdev group suffices), and it rejoins within
seconds. Set VLC_AP_INTERFACE if the hotspot is not uap0.
"""

from __future__ import annotations

import json
import logging
import math
import os
import re
import secrets
import shutil
import socket
import subprocess
import threading
import time
from collections import deque
from copy import deepcopy
from ipaddress import IPv4Address

from vlc_waveforms import PhotodiodeWaveform


logger = logging.getLogger("pysim.vlc")

UDP_PORT = int(os.environ.get("VLC_UDP_PORT", "5557"))
STALE_SECONDS = 5
AP_INTERFACE = os.environ.get("VLC_AP_INTERFACE", "uap0")
WATCHDOG_SECONDS = 20
WATCHDOG_COOLDOWN_SECONDS = 60

# ---------------------------------------------------------------------------
# Room installation, as confirmed by the LightNet-Sense team (19 Oct 2026)
# ---------------------------------------------------------------------------

CEILING_MAC = "28:84:85:50:55:7c"
LED_GPIOS = (3, 46, 9, 10, 11, 12, 13, 14)
LED_LOCATIONS = {
    46: "Inner north-west", 9: "Outer south-west", 10: "Outer south-east",
    11: "Outer north-west", 13: "Outer north-east", 3: "Inner south-east",
}
UNUSED_GPIOS = (12, 14)
LED_REPORTS = {11: "Team reported irregular oscillation on 12 October 2026."}

# Wall receivers by station MAC. North has only its LEFT photodiode fitted.
RECEIVERS = {
    "28:84:85:4f:1a:c0": {"wall": "North", "installed": ("left",)},
    "28:84:85:4f:20:b4": {"wall": "East", "installed": ("left", "right")},
    "28:84:85:50:ab:b4": {"wall": "South", "installed": ("left", "right")},
    "28:84:85:4f:0e:00": {"wall": "West", "installed": ("left", "right")},
}


# ---------------------------------------------------------------------------
# Packet validation
# ---------------------------------------------------------------------------

_MAC = re.compile(r"[0-9a-f]{2}(?::[0-9a-f]{2}){5}")
_BOOT = re.compile(r"[0-9a-f]{8}")
_ADC_ERRORS = {"waiting", "timeout", "read_error", "calibration_error"}


def _integer(value, minimum, maximum) -> bool:
    return type(value) is int and minimum <= value <= maximum


def _valid_receiver(node) -> bool:
    if not isinstance(node, dict) or node.get("protocol") not in {"lns-rx-v1", "lns-rx-v2"}:
        return False
    for key, pattern in (("mac", _MAC), ("parent_mac", _MAC), ("boot_id", _BOOT)):
        if not isinstance(node[key], str) or not pattern.fullmatch(node[key]):
            return False
    if (not _integer(node["seq"], 0, 0xFFFFFFFF)
            or not _integer(node["uptime_ms"], 0, 0x7FFFFFFFFFFFFFFF)
            or not _integer(node["mesh_level"], 2, 3)):
        return False
    if node["protocol"] == "lns-rx-v1":
        if not _integer(node["sample_period_ms"], 1, 60000):
            return False
    else:
        rate = node["sample_rate_hz"]
        if not _integer(rate, 500, 10000):
            return False
        period = node["sample_period_ms"]
        if (type(period) not in (int, float) or not math.isfinite(period)
                or abs(period - 1000 / rate) > 0.00001):
            return False
        waveform = node["waveform"]
        if not _integer(waveform["started_us"], 0, 0x7FFFFFFFFFFFFFFF):
            return False
        samples = waveform["samples"]
        if not isinstance(samples, list) or not 1 <= len(samples) <= 32:
            return False
        previous_left = previous_right = -1
        for sample in samples:
            if not isinstance(sample, list) or len(sample) != 4:
                return False
            left, right, left_mv, right_mv = sample
            if (type(left) is not int or not previous_left < left <= 1000000
                    or type(right) is not int or not previous_right < right <= 1000000
                    or right < left):
                return False
            if (left_mv is not None and (type(left_mv) is not int or not 0 <= left_mv <= 5000)
                    or right_mv is not None and (type(right_mv) is not int or not 0 <= right_mv <= 5000)):
                return False
            previous_left, previous_right = left, right
        if waveform["started_us"] + previous_right > 0x7FFFFFFFFFFFFFFF:
            return False
    IPv4Address(node["root_ip"])
    channels = node["photodiodes"]
    if not isinstance(channels, list) or len(channels) != 2:
        return False
    if {p["side"] for p in channels} != {"left", "right"} or {p["gpio"] for p in channels} != {10, 15}:
        return False
    for channel in channels:
        raw, voltage, status = channel["raw"], channel["mv"], channel["status"]
        if status == "ok":
            if not _integer(raw, 0, 4095) or not _integer(voltage, 0, 5000):
                return False
        elif status == "calibration_unavailable":
            if not _integer(raw, 0, 4095) or voltage is not None:
                return False
        elif status in _ADC_ERRORS:
            if raw is not None or voltage is not None:
                return False
        else:
            return False
    return True


def _valid_ceiling(node) -> bool:
    if not isinstance(node, dict) or node.get("protocol") != "lns-ceiling-v1":
        return False
    if not isinstance(node["mac"], str) or not _MAC.fullmatch(node["mac"]):
        return False
    leds = node["leds"]
    if not isinstance(leds, list) or {led["gpio"] for led in leds} != set(LED_GPIOS) \
            or len(leds) != len(LED_GPIOS):
        return False
    if not all(_integer(led["frequency_hz"], 1, 1000) for led in leds):
        return False
    if (not _integer(node["mesh_level"], 0, 3) or node["node_id"] != 2
            or not _integer(node["nonce"], 0, 0xFFFFFFFF)
            or node["error"] is not None and not isinstance(node["error"], str)):
        return False
    sensor = node["sensor"]
    if sensor["status"] not in {"ok", "waiting", "timeout", "invalid_reading"}:
        return False
    for key, lower, upper in (("temperature_c", -40, 80), ("humidity_percent", 0, 100)):
        value = sensor[key]
        if sensor["status"] == "ok":
            if type(value) not in (int, float) or not math.isfinite(value) or not lower <= value <= upper:
                return False
        elif value is not None:
            return False
    return True


# ---------------------------------------------------------------------------
# Network listener
# ---------------------------------------------------------------------------

class ControlError(Exception):
    """An LED command that could not be applied or confirmed."""


class VlcNetwork:
    def __init__(self, bind: str = "0.0.0.0", port: int = UDP_PORT,
                 broadcast: str | None = os.environ.get("VLC_BROADCAST") or None,
                 timeout: float = 1.0, clock=time.monotonic):
        self.bind, self.port, self.broadcast = bind, port, broadcast
        self.timeout, self.clock = timeout, clock
        self._lock = threading.RLock()
        self._receivers: dict[str, tuple[dict, tuple, float]] = {}
        self._boots: dict[str, deque] = {}
        self._waveforms: dict[str, dict[str, PhotodiodeWaveform]] = {}
        self._ceilings: dict[str, tuple[dict, tuple, float]] = {}
        self._pending: dict[int, dict] = {}
        self._socket: socket.socket | None = None
        self._reader: threading.Thread | None = None
        self._stop = threading.Event()
        self._error: str | None = None
        self._cache: dict[float, tuple[float, dict]] = {}
        self._started = clock()
        self._watchdog: threading.Thread | None = None
        self._kicks = 0
        self._last_kick: float | None = None

    # -- lifecycle ----------------------------------------------------------

    def start(self) -> None:
        if self._socket is not None:
            return
        device = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            device.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
            device.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 1024 * 1024)
            device.bind((self.bind, self.port))
            device.settimeout(0.2)
        except OSError as exc:
            device.close()
            self._error = f"Cannot listen on UDP {self.port}: {exc}"
            logger.warning("VLC listener disabled: %s", self._error)
            return
        self._socket = device
        self._stop.clear()
        self._reader = threading.Thread(target=self._read, daemon=True, name="vlc-network")
        self._reader.start()
        logger.info("VLC listener on UDP %s:%d", self.bind, self.port)
        if shutil.which("iw") and shutil.which("wpa_cli"):
            self._watchdog = threading.Thread(target=self._watch, daemon=True, name="vlc-watchdog")
            self._watchdog.start()

    def stop(self) -> None:
        self._stop.set()
        for thread in (self._reader, self._watchdog):
            if thread is not None:
                thread.join(timeout=2)
        self._watchdog = None
        if self._socket is not None:
            self._socket.close()
        self._socket = self._reader = None

    def _read(self) -> None:
        device = self._socket
        next_discovery = 0.0
        while not self._stop.is_set():
            try:
                now = self.clock()
                if self.broadcast and now >= next_discovery:
                    next_discovery = now + 3
                    device.sendto(b"LNS_CEILING_GET 0\n", (self.broadcast, self.port))
                    device.sendto(b"LNS_RX_GET 0\n", (self.broadcast, self.port))
                data, source = device.recvfrom(2048)
                self.ingest(data, source)
                self._error = None
            except socket.timeout:
                continue
            except OSError as error:
                if not self._stop.is_set():
                    self._error = str(error)
                    self._stop.wait(0.2)

    def _watch(self) -> None:
        """Rejoin a ceiling ESP that is associated with the hotspot but silent."""
        while not self._stop.wait(5):
            now = self.clock()
            with self._lock:
                entry = self._ceilings.get(CEILING_MAC)
            silent = now - (entry[2] if entry else self._started)
            if silent < WATCHDOG_SECONDS:
                continue
            if self._last_kick is not None and now - self._last_kick < WATCHDOG_COOLDOWN_SECONDS:
                continue
            try:
                # The full station list, rather than `station get`, which
                # logs a kernel error each time the ESP is absent (as it
                # always is on the lab twin's hotspot).
                stations = subprocess.run(
                    ["iw", "dev", AP_INTERFACE, "station", "dump"],
                    capture_output=True, text=True, timeout=5).stdout.lower()
                if f"station {CEILING_MAC}" not in stations:
                    continue  # Off, not yet joined, or another hotspot: nothing to kick.
                result = subprocess.run(
                    ["wpa_cli", "-i", AP_INTERFACE, "deauthenticate", CEILING_MAC],
                    capture_output=True, text=True, timeout=5)
            except (OSError, subprocess.SubprocessError) as exc:
                logger.warning("VLC watchdog could not check the hotspot: %s", exc)
                continue
            self._last_kick = now
            if result.stdout.strip() == "OK":
                self._kicks += 1
                logger.warning("Ceiling ESP associated but silent for %.0f s; "
                               "made it rejoin the hotspot", silent)
            else:
                logger.warning("VLC watchdog could not deauthenticate the ceiling ESP: %s",
                               (result.stdout + result.stderr).strip())

    # -- ingest -------------------------------------------------------------

    def ingest(self, data: bytes, source: tuple[str, int]) -> bool:
        try:
            node = json.loads(data)
        except (ValueError, TypeError):
            return False
        if not isinstance(node, dict):
            return False
        try:
            if node.get("protocol") in {"lns-rx-v1", "lns-rx-v2"}:
                return _valid_receiver(node) and self._ingest_receiver(node, source)
            if _valid_ceiling(node):
                self._ingest_ceiling(node, source)
                return True
        except (ValueError, KeyError, TypeError):
            pass
        return False

    def _ingest_receiver(self, node: dict, source: tuple) -> bool:
        with self._lock:
            mac, boot = node["mac"], node["boot_id"]
            previous = self._receivers.get(mac)
            seen_boots = self._boots.setdefault(mac, deque(maxlen=16))
            # Duplicated, reordered and old packets must not refresh a board.
            if previous:
                old = previous[0]
                if boot == old["boot_id"]:
                    advance = (node["seq"] - old["seq"]) & 0xFFFFFFFF
                    if not 0 < advance < 0x80000000 or node["uptime_ms"] < old["uptime_ms"]:
                        return False
                elif boot in seen_boots:
                    return False
            if boot not in seen_boots:
                seen_boots.append(boot)
            if previous is None or previous[0]["boot_id"] != boot:
                self._waveforms[mac] = {side: PhotodiodeWaveform() for side in ("left", "right")}
            if node["protocol"] == "lns-rx-v2":
                frame = node["waveform"]
                for index, side in enumerate(("left", "right")):
                    self._waveforms[mac][side].ingest(
                        [frame["started_us"] + sample[index] for sample in frame["samples"]],
                        [sample[index + 2] for sample in frame["samples"]], node["sample_rate_hz"])
            self._receivers[mac] = (node, source, self.clock())
        return True

    def _ingest_ceiling(self, node: dict, source: tuple) -> None:
        with self._lock:
            received = self.clock()
            self._ceilings[node["mac"]] = (node, source, received)
            pending = self._pending.get(node["nonce"])
            if (pending is not None and node["mac"] == pending["mac"]
                    and source == pending["source"]
                    and (node["error"] is not None or any(
                        led["gpio"] == pending["gpio"] and led["frequency_hz"] == pending["frequency_hz"]
                        for led in node["leds"]))):
                pending["result"] = node
                pending["received"] = received
                pending["event"].set()

    # -- reads --------------------------------------------------------------

    def snapshot(self, window_seconds: float = 0.1) -> dict:
        """Every receiver and ceiling node. Cached for half a second per
        window, because each call runs a spectral estimate per photodiode."""
        window = round(max(0.0, min(4.0, window_seconds)), 3)
        now = self.clock()
        cached = self._cache.get(window)
        if cached and now - cached[0] < 0.5:
            return cached[1]
        result = {
            "available": self._socket is not None,
            "udp_port": self.port,
            "message": self._error,
            "receivers": self._receiver_states(window),
            "ceilings": self._ceiling_states(),
            "watchdog": {"enabled": self._watchdog is not None, "rejoins": self._kicks,
                         "last_rejoin_seconds_ago": None if self._last_kick is None
                         else round(now - self._last_kick)},
        }
        if result["message"] is None:
            result["message"] = (
                "Receiving the LightNet-Sense mesh." if result["receivers"] or result["ceilings"]
                else "Waiting for the LightNet-Sense ESPs on the LNS-2.4G network.")
        if len(self._cache) > 8:
            self._cache.clear()
        self._cache[window] = (now, result)
        return result

    def _receiver_states(self, window: float) -> list[dict]:
        with self._lock:
            entries = [(deepcopy(record), source, received,
                        dict(self._waveforms.get(mac, {})))
                       for mac, (record, source, received) in sorted(self._receivers.items())]
        # Analysis runs outside the lock so ingest keeps up meanwhile.
        now = self.clock()
        nodes = []
        for node, source, received, waveforms in entries:
            age = max(0.0, now - received)
            live = age <= STALE_SECONDS
            info = RECEIVERS.get(node["mac"], {})
            node.update(status="live" if live else "stale", data_age_seconds=round(age, 2),
                        address=f"{source[0]}:{source[1]}", wall=info.get("wall"))
            node.pop("waveform", None)
            for channel in node["photodiodes"]:
                installed = channel["side"] in info.get("installed", ("left", "right"))
                wave = waveforms[channel["side"]].snapshot(window) if channel["side"] in waveforms else {}
                if not live:
                    wave.update(points=[], frequency_hz=None, frequency_status="stale",
                                mean_mv=None, rms_ac_mv=None)
                    channel.update(status="stale", raw=None, mv=None)
                channel.update(installed=installed, waveform=wave)
            node["photodiodes"].sort(key=lambda c: c["side"])
            nodes.append(node)
        order = list(RECEIVERS)
        nodes.sort(key=lambda n: order.index(n["mac"]) if n["mac"] in order else len(order))
        return nodes

    def _ceiling_state(self, node: dict, source: tuple, received: float) -> dict:
        age = max(0.0, self.clock() - received)
        mine = node["mac"] == CEILING_MAC
        leds = []
        for led in sorted(node["leds"], key=lambda l: LED_GPIOS.index(l["gpio"])):
            gpio = led["gpio"]
            leds.append({**led,
                         "location": LED_LOCATIONS.get(gpio) if mine else None,
                         "in_use": (True if gpio in LED_LOCATIONS else
                                    False if gpio in UNUSED_GPIOS else None) if mine else None,
                         "reported_issue": LED_REPORTS.get(gpio) if mine else None})
        return {**node, "leds": leds, "address": f"{source[0]}:{source[1]}",
                "data_age_seconds": round(age, 2),
                "status": "live" if age <= STALE_SECONDS and node["mesh_level"] > 0 else "stale"}

    def _ceiling_states(self) -> list[dict]:
        with self._lock:
            return [self._ceiling_state(node, source, received)
                    for _, (node, source, received) in sorted(self._ceilings.items())]

    def ceiling(self, mac: str = CEILING_MAC) -> dict | None:
        with self._lock:
            entry = self._ceilings.get(mac)
            return self._ceiling_state(*entry) if entry else None

    # -- control ------------------------------------------------------------

    def set_frequency(self, mac: str, gpio: int, frequency_hz: int) -> dict:
        """Set one LED output and wait for the ESP's matching acknowledgement.
        A requested value is never reported as applied without it."""
        if not isinstance(mac, str) or not _MAC.fullmatch(mac):
            raise ValueError("Unknown ceiling MAC address.")
        if type(gpio) is not int or gpio not in LED_GPIOS:
            raise ValueError("Choose one of the eight LED GPIO outputs.")
        if type(frequency_hz) is not int or not 1 <= frequency_hz <= 1000:
            raise ValueError("Frequency must be a whole number from 1 to 1000 Hz.")
        with self._lock:
            entry = self._ceilings.get(mac)
            if entry is None or self.clock() - entry[2] > STALE_SECONDS or entry[0]["mesh_level"] == 0:
                raise ControlError("The ceiling ESP is offline or stale. Wait for fresh telemetry.")
            if self._socket is None:
                raise ControlError("The VLC network listener is not running.")
            nonce = secrets.randbelow(0xFFFFFFFF) + 1
            while nonce in self._pending:
                nonce = secrets.randbelow(0xFFFFFFFF) + 1
            pending = {"mac": mac, "source": entry[1], "gpio": gpio, "frequency_hz": frequency_hz,
                       "event": threading.Event(), "result": None, "received": None}
            self._pending[nonce] = pending
            device = self._socket
        command = f"LNS_CEILING_SET {gpio} {frequency_hz} {nonce}\n".encode("ascii")
        try:
            for _ in range(3):
                device.sendto(command, pending["source"])
                if pending["event"].wait(self.timeout):
                    result = pending["result"]
                    if result["error"] is not None:
                        raise ControlError(f"The ESP rejected the frequency: {result['error']}")
                    self._cache.clear()
                    return self._ceiling_state(result, pending["source"], pending["received"])
            raise ControlError("No acknowledgement from the ceiling ESP; the frequency is unconfirmed.")
        finally:
            with self._lock:
                self._pending.pop(nonce, None)

    def channel_statistics(self, since: float) -> dict[str, dict]:
        """Per photodiode ("mac:side"): samples received since `since`
        (time.monotonic()), their mean and AC RMS, and whether the input is
        fitted, its board live and its latest ADC conversion good."""
        with self._lock:
            entries = [(mac, record, received, dict(self._waveforms.get(mac, {})))
                       for mac, (record, _, received) in self._receivers.items()]
        now = self.clock()
        result = {}
        for mac, record, received, waveforms in entries:
            installed = RECEIVERS.get(mac, {}).get("installed", ("left", "right"))
            for channel in record["photodiodes"]:
                side = channel["side"]
                stats = waveforms[side].statistics_since(since) if side in waveforms else \
                    {"samples": 0, "mean_mv": None, "rms_ac_mv": None}
                result[f"{mac}:{side}"] = {
                    **stats, "installed": side in installed,
                    "ok": now - received <= STALE_SECONDS and channel["status"] == "ok"}
        return result


network = VlcNetwork()
