"""
The VLC room's ceiling camera, as stills over MQTT.

The LightNet-Sense camera Pi (Pi Zero 2 W, IMX477) runs vlc_firmware/camera_pi/lns_camera.py:
it joins the twin's Wi-Fi like the ESPs and publishes JPEG stills to
lns/camera/<id>/frame, but only for ten seconds after this server asks on
lns/camera/want. So the camera adds no Wi-Fi load while nobody is watching,
and it needs no fixed address. Viewers and the people tracker share each
frame.
"""

from __future__ import annotations

import json
import logging
import threading
import time

import vlc

logger = logging.getLogger("pysim.vlc.camera")

# People tracking (vlc_people.py) reads about two stills a second.
MIN_INTERVAL_SECONDS = 0.4
FPS = 2
# The camera streams for 10 s after each request; renew well before that.
RENEW_SECONDS = 4
MAX_FRAME_BYTES = 4 * 1024 * 1024


class CameraError(Exception):
    """No frame could be had from the camera."""


class RoomCamera:
    def __init__(self, network: vlc.VlcNetwork, timeout: float = 4.0):
        self.network, self.timeout = network, timeout
        self._ready = threading.Condition()
        self._frame: bytes | None = None
        self._frame_at = 0.0
        self._source: str | None = None
        self._online: dict[str, bool] = {}
        self._info: dict[str, dict] = {}
        self._asked_at = 0.0
        self._error: str | None = None
        self._attempted = False
        network.add_handler("camera", self._on_message)

    @property
    def url(self) -> str:
        """Where frames come from, for the people tracker's reference metadata."""
        return f"mqtt:lns/camera/{self._source or '+'}/frame"

    def _on_message(self, device_id: str, leaf: str, payload: bytes, retained: bool) -> None:
        if leaf == "frame":
            if not payload.startswith(b"\xff\xd8") or len(payload) > MAX_FRAME_BYTES:
                return
            with self._ready:
                self._frame, self._frame_at, self._source = payload, time.monotonic(), device_id
                self._ready.notify_all()
        elif leaf == "status":
            self._online[device_id] = payload == b"online"
        elif leaf == "info":
            try:
                self._info[device_id] = json.loads(payload)
            except ValueError:
                pass

    def _ask(self) -> None:
        now = time.monotonic()
        if now - self._asked_at >= RENEW_SECONDS:
            if self.network.publish("lns/camera/want", json.dumps({"fps": FPS})):
                self._asked_at = now

    def snapshot(self) -> bytes:
        return self.snapshot_with_time()[0]

    def snapshot_with_time(self, fresh: bool = False) -> tuple[bytes, float]:
        """The latest JPEG and when it arrived (time.monotonic()). Asks the
        camera for frames and waits for one no older than
        MIN_INTERVAL_SECONDS, or a new one if `fresh` is set."""
        self._ask()
        self._attempted = True
        requested = time.monotonic()
        deadline = requested + self.timeout
        with self._ready:
            def current() -> bool:
                if self._frame is None:
                    return False
                if fresh:
                    return self._frame_at > requested
                return time.monotonic() - self._frame_at < MIN_INTERVAL_SECONDS
            while not current():
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    self._error = self._why_no_frame()
                    raise CameraError(self._error)
                self._ready.wait(remaining)
            self._error = None
            return self._frame, self._frame_at

    def _reported(self, key: str) -> str | None:
        """A field of an online camera Pi's info (the first that has one)."""
        for device_id, up in self._online.items():
            value = self._info.get(device_id, {}).get(key) if up else None
            if value:
                return str(value)
        return None

    def _why_no_frame(self) -> str:
        if not any(self._online.values()):
            return "The ceiling camera is offline."
        power = self._reported("power_warning")
        power = f" The camera Pi reports {power}." if power else ""
        fault = self._reported("camera_error")
        if fault:
            return f"The camera Pi is connected, but its camera is not working: {fault}.{power}"
        return f"The ceiling camera sent no frame in {self.timeout:.0f} s.{power}"

    def status(self) -> dict:
        with self._ready:
            age = time.monotonic() - self._frame_at if self._frame else None
        online = any(self._online.values())
        return {"url": self.url,
                "online": online,
                "available": None if not self._attempted else self._error is None,
                "error": self._error,
                # What the camera Pi itself reports, whether or not a page asked for frames.
                "fault": self._reported("camera_error"),
                "power_warning": self._reported("power_warning"),
                "frame_age_seconds": round(age, 1) if age is not None else None}


camera = RoomCamera(vlc.network)
