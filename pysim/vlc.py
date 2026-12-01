"""
Visible-light sensing (VLC) room: the wall photodiode receivers, over MQTT.

The LightNet-Sense ESPs join the twin's own Wi-Fi as ordinary clients, like
the smart plugs, and talk to the same mosquitto broker (see
vlc_firmware/PROTOCOL.md for the full contract). Each board publishes under
lns/<role>/<id>/, where <id> is its station MAC as 12 hex digits:

  - status   "online" / "offline", retained; "offline" is its last will, so
             the broker reports a board that vanishes within ~15 s
  - info     retained JSON (IP, RSSI, firmware, pins, counters), every 10 s
  - wave     binary blocks of 400 LEFT/RIGHT millivolt pairs (100 ms at
             4,000 samples/s), timed by their sample index

The ceiling ESP that once drove the six sensing LEDs and carried an AM2301
has been removed from the room; only the wall receivers (role "rx") remain.
Other roles (the camera) go to the handlers registered with add_handler.

Nothing here invents readings: a board that stops sending goes stale after
five seconds, and with no broker at all `available` is false.
"""

from __future__ import annotations

import json
import logging
import math
import os
import struct
import threading
import time
import uuid

import numpy as np

from vlc_waveforms import PhotodiodeWaveform

try:
    import paho.mqtt.client as mqtt
except ImportError:  # pragma: no cover - depends on the host
    mqtt = None


logger = logging.getLogger("pysim.vlc")

MQTT_HOST = os.environ.get("MQTT_HOST", "127.0.0.1")
MQTT_PORT = int(os.environ.get("MQTT_PORT", "1883"))
STALE_SECONDS = 5

# Room installation, as confirmed by the LightNet-Sense team (19 Oct 2026).
# Wall receivers by station MAC. North's RIGHT photodiode was added on
# 23 Nov 2026; until then that board had only its LEFT one.
RECEIVERS = {
    "28:84:85:4f:1a:c0": {"wall": "North", "installed": ("left", "right")},
    "28:84:85:4f:20:b4": {"wall": "East", "installed": ("left", "right")},
    "28:84:85:50:ab:b4": {"wall": "South", "installed": ("left", "right")},
    "28:84:85:4f:0e:00": {"wall": "West", "installed": ("left", "right")},
}

# Binary wave block: version, channels, samples, rate, boot id, flags,
# index of the first sample; then samples x channels little-endian uint16 mV.
WAVE_HEADER = struct.Struct("<BBHIIIQ")
INVALID_MV = 0xFFFF
FLAG_ADC_OVERFLOW = 1
SIDES = ("left", "right")


def _mac(device_id: str) -> str | None:
    """A topic id such as '28848550557c' as '28:84:85:50:55:7c'."""
    if len(device_id) != 12 or any(c not in "0123456789abcdef" for c in device_id):
        return None
    return ":".join(device_id[i:i + 2] for i in range(0, 12, 2))


def _device_id(mac: str) -> str:
    return mac.replace(":", "")


class _Board:
    """What is known about one ESP."""

    def __init__(self, role: str, mac: str):
        self.role, self.mac = role, mac
        self.online: bool | None = None
        self.info: dict = {}
        self.seen: float | None = None      # last live (non-retained) message
        # Wall receivers
        self.boot: int | None = None
        self.next_index = 0
        self.waveforms: dict[str, PhotodiodeWaveform] = {}
        self.latest: dict[str, float] = {}
        self.rate = 0
        self.wave_at: float | None = None
        self.gaps = 0


class VlcNetwork:
    def __init__(self, host: str = MQTT_HOST, port: int = MQTT_PORT,
                 timeout: float = 2.0, clock=time.monotonic):
        self.host, self.port, self.timeout, self.clock = host, port, timeout, clock
        self._lock = threading.RLock()
        self._boards: dict[tuple[str, str], _Board] = {}
        self._handlers: dict[str, list] = {}
        self._client = None
        self._connected = False
        self._error: str | None = None
        self._cache: dict[float, tuple[float, dict]] = {}

    # -- lifecycle ----------------------------------------------------------

    def start(self) -> None:
        if self._client is not None:
            return
        if mqtt is None:
            self._error = "paho-mqtt is not installed (sudo apt install python3-paho-mqtt)."
            logger.info("VLC room disabled: %s", self._error)
            return
        kwargs = {"client_id": f"twin-vlc-{uuid.uuid4().hex[:6]}"}
        if hasattr(mqtt, "CallbackAPIVersion"):
            kwargs["callback_api_version"] = mqtt.CallbackAPIVersion.VERSION2
        client = mqtt.Client(**kwargs)
        client.on_connect = self._on_connect
        client.on_disconnect = self._on_disconnect
        client.on_message = self._on_message
        client.reconnect_delay_set(min_delay=1, max_delay=10)
        self._client = client
        self._error = f"Connecting to the broker at {self.host}:{self.port}."
        client.connect_async(self.host, self.port, keepalive=30)
        client.loop_start()

    def stop(self) -> None:
        if self._client is not None:
            self._client.loop_stop()
            self._client.disconnect()
        self._client = None

    def _on_connect(self, client, _userdata, _flags, reason_code, *_rest) -> None:
        if getattr(reason_code, "is_failure", reason_code != 0):
            self._error = f"The broker refused the connection ({reason_code})."
            return
        self._connected, self._error = True, None
        logger.info("VLC room listening on MQTT %s:%d", self.host, self.port)
        client.subscribe("lns/#", qos=0)

    def _on_disconnect(self, _client, _userdata, *_rest) -> None:
        self._connected = False
        self._error = f"Lost the broker at {self.host}:{self.port}; reconnecting."

    def add_handler(self, role: str, handler) -> None:
        """handler(device_id, leaf, payload, retained) for lns/<role>/... topics
        this module does not handle itself (the camera)."""
        self._handlers.setdefault(role, []).append(handler)

    def publish(self, topic: str, payload, qos: int = 0, retain: bool = False) -> bool:
        client = self._client
        if client is None or not self._connected:
            return False
        return client.publish(topic, payload, qos=qos, retain=retain).rc == 0

    # -- ingest -------------------------------------------------------------

    def _on_message(self, _client, _userdata, msg) -> None:
        try:
            self.ingest(msg.topic, msg.payload, bool(msg.retain))
        except Exception:  # noqa: BLE001 - one bad message must not stop the loop
            logger.exception("Could not handle %s", msg.topic)

    def ingest(self, topic: str, payload: bytes, retained: bool = False) -> bool:
        parts = topic.split("/")
        if len(parts) != 4 or parts[0] != "lns":
            return False
        _, role, device_id, leaf = parts
        if role != "rx":
            for handler in self._handlers.get(role, ()):
                handler(device_id, leaf, payload, retained)
            return bool(self._handlers.get(role))
        mac = _mac(device_id)
        if mac is None:
            return False
        with self._lock:
            board = self._boards.get((role, mac))
            if board is None:
                board = self._boards[(role, mac)] = _Board(role, mac)
            if leaf == "status":
                text = payload.decode("ascii", "replace")
                if text not in ("online", "offline"):
                    return False
                board.online = text == "online"
                return True
            if leaf == "wave" and role == "rx":
                ok = self._ingest_wave(board, payload)
            else:
                try:
                    data = json.loads(payload)
                except (ValueError, UnicodeDecodeError):
                    return False
                if not isinstance(data, dict):
                    return False
                if leaf != "info":
                    return False
                board.info = data
                ok = True
            if ok and not retained:
                board.seen = self.clock()
                board.online = True
            return ok

    def _ingest_wave(self, board: _Board, payload: bytes) -> bool:
        if len(payload) < WAVE_HEADER.size:
            return False
        version, channels, count, rate, boot, flags, first = WAVE_HEADER.unpack_from(payload)
        if (version != 1 or channels != 2 or not 1 <= count <= 4000
                or not 500 <= rate <= 20000
                or len(payload) != WAVE_HEADER.size + count * channels * 2):
            return False
        if board.boot != boot or rate != board.rate:
            board.boot, board.rate, board.next_index = boot, rate, first
            board.waveforms = {side: PhotodiodeWaveform() for side in SIDES}
        elif first < board.next_index:
            return False  # duplicated or reordered
        if first > board.next_index or flags & FLAG_ADC_OVERFLOW:
            board.gaps += 1
        board.next_index = first + count
        samples = np.frombuffer(payload, dtype="<u2", offset=WAVE_HEADER.size)
        samples = samples.reshape(count, channels).astype(float)
        samples[samples == INVALID_MV] = np.nan
        times_us = ((first + np.arange(count, dtype=np.int64)) * 1_000_000) // rate
        for index, side in enumerate(SIDES):
            board.waveforms[side].ingest(times_us, samples[:, index], rate)
            board.latest[side] = float(samples[-1, index])
        board.wave_at = self.clock()
        return True

    # -- reads --------------------------------------------------------------

    def _live(self, board: _Board, at: float | None) -> bool:
        return (board.online is not False and at is not None
                and self.clock() - at <= STALE_SECONDS)

    def snapshot(self, window_seconds: float = 0.1) -> dict:
        """Every wall receiver. Cached for half a second per
        window, because each call runs a spectral estimate per photodiode."""
        window = round(max(0.0, min(4.0, window_seconds)), 3)
        now = self.clock()
        cached = self._cache.get(window)
        if cached and now - cached[0] < 0.5:
            return cached[1]
        result = {
            "available": self._client is not None,
            "broker": f"{self.host}:{self.port}",
            "connected": self._connected,
            "message": self._error,
            "receivers": self._receiver_states(window),
        }
        if result["message"] is None:
            result["message"] = (
                "Receiving the LightNet-Sense boards." if result["receivers"]
                else "Waiting for the LightNet-Sense ESPs on the twin's Wi-Fi.")
        if len(self._cache) > 8:
            self._cache.clear()
        self._cache[window] = (now, result)
        return result

    def _boards_of(self, role: str) -> list[_Board]:
        with self._lock:
            return [b for (r, _), b in sorted(self._boards.items()) if r == role]

    def _receiver_states(self, window: float) -> list[dict]:
        now = self.clock()
        nodes = []
        for board in self._boards_of("rx"):
            with self._lock:
                info, waveforms = dict(board.info), dict(board.waveforms)
                latest, wave_at, seen, rate = dict(board.latest), board.wave_at, board.seen, board.rate
            # Analysis runs outside the lock so ingest keeps up meanwhile.
            live = self._live(board, wave_at)
            mapping = RECEIVERS.get(board.mac, {})
            pins = info.get("pins") if isinstance(info.get("pins"), dict) else {}
            photodiodes = []
            for side in SIDES:
                wave = waveforms[side].snapshot(window) if side in waveforms else {}
                mv = latest.get(side)
                if not live:
                    wave.update(points=[], frequency_hz=None, frequency_status="stale",
                                mean_mv=None, rms_ac_mv=None)
                    status = "stale" if wave_at is not None else "waiting"
                else:
                    status = "ok" if mv is not None and math.isfinite(mv) else "no_reading"
                photodiodes.append({
                    "side": side, "gpio": pins.get(side), "status": status,
                    "mv": round(mv) if live and status == "ok" else None,
                    "installed": side in mapping.get("installed", SIDES),
                    "waveform": wave,
                })
            age = now - (wave_at if wave_at is not None else seen if seen is not None else now)
            nodes.append({
                "mac": board.mac, "wall": mapping.get("wall"),
                "status": "live" if live else "stale",
                "online": board.online,
                "data_age_seconds": round(max(0.0, age), 2),
                "address": info.get("ip"), "rssi_dbm": info.get("rssi_dbm"),
                "firmware": info.get("firmware"),
                "sample_rate_hz": rate or info.get("sample_rate_hz"),
                "gaps": board.gaps,
                "dropped_blocks": info.get("dropped_blocks"),
                "adc_overflows": info.get("adc_overflows"),
                "photodiodes": photodiodes,
            })
        order = list(RECEIVERS)
        nodes.sort(key=lambda n: order.index(n["mac"]) if n["mac"] in order else len(order))
        return nodes

    def channel_statistics(self, since: float) -> dict[str, dict]:
        """Per photodiode ("mac:side"): samples received since `since`
        (time.monotonic()), their mean and AC RMS, and whether the input is
        fitted, its board live and its latest sample good."""
        result = {}
        for board in self._boards_of("rx"):
            with self._lock:
                waveforms, latest, wave_at = dict(board.waveforms), dict(board.latest), board.wave_at
            live = self._live(board, wave_at)
            installed = RECEIVERS.get(board.mac, {}).get("installed", SIDES)
            for side in SIDES:
                stats = waveforms[side].statistics_since(since) if side in waveforms else \
                    {"samples": 0, "mean_mv": None, "rms_ac_mv": None}
                mv = latest.get(side)
                result[f"{board.mac}:{side}"] = {
                    **stats, "installed": side in installed,
                    "ok": live and mv is not None and math.isfinite(mv)}
        return result


network = VlcNetwork()
