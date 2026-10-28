"""
The VLC room's ceiling camera, as stills.

The LightNet-Sense camera Pi (Pi Zero 2 W, IMX477) serves a 40 fps MJPEG
stream at http://192.168.1.50:8081/stream.mjpg (override with
VLC_CAMERA_URL). That stream is about 6 Mbit/s, and it would share the
2.4 GHz LNS-2.4G hotspot with the wall receivers' samples, so instead this
opens the stream only when a still is requested, reads one JPEG frame and
closes it. Viewers and the people tracker share each frame, and nothing is
fetched while nobody is watching.

The camera Pi keeps its fixed 192.168.1.50 address on the hotspot, so this
host needs 192.168.1.1/24 on the hotspot interface (run.sh:
HOTSPOT_EXTRA_ADDRESS=192.168.1.1/24).
"""

from __future__ import annotations

import logging
import os
import threading
import time
import urllib.request

logger = logging.getLogger("pysim.vlc.camera")

CAMERA_URL = os.environ.get("VLC_CAMERA_URL", "http://192.168.1.50:8081/stream.mjpg")
# People tracking (vlc_people.py) reads about two stills a second.
MIN_INTERVAL_SECONDS = 0.4
MAX_FRAME_BYTES = 4 * 1024 * 1024


class CameraError(Exception):
    """No frame could be read from the camera stream."""


class RoomCamera:
    def __init__(self, url: str = CAMERA_URL, timeout: float = 3.0):
        self.url, self.timeout = url, timeout
        self._lock = threading.Lock()
        self._frame: bytes | None = None
        self._frame_at = 0.0
        self._error: str | None = None
        self._attempted = False

    def snapshot(self) -> bytes:
        return self.snapshot_with_time()[0]

    def snapshot_with_time(self, fresh: bool = False) -> tuple[bytes, float]:
        """The JPEG and when it was read (time.monotonic()). Callers within
        MIN_INTERVAL_SECONDS share one frame unless `fresh` is set."""
        # One fetch at a time; waiting callers get the frame it produced.
        with self._lock:
            if (not fresh and self._frame
                    and time.monotonic() - self._frame_at < MIN_INTERVAL_SECONDS):
                return self._frame, self._frame_at
            self._attempted = True
            try:
                frame = self._read_frame()
            except (OSError, CameraError) as exc:
                self._error = str(getattr(exc, "reason", None) or exc)
                raise CameraError(self._error) from exc
            self._frame, self._frame_at, self._error = frame, time.monotonic(), None
            return frame, self._frame_at

    def status(self) -> dict:
        with self._lock:
            age = time.monotonic() - self._frame_at if self._frame else None
            return {"url": self.url,
                    "available": None if not self._attempted else self._error is None,
                    "error": self._error,
                    "frame_age_seconds": round(age, 1) if age is not None else None}

    def _read_frame(self) -> bytes:
        """The first complete part of the multipart MJPEG response."""
        request = urllib.request.Request(self.url, headers={"User-Agent": "bidvest-twin"})
        with urllib.request.urlopen(request, timeout=self.timeout) as response:
            length = None
            for _ in range(16):
                line = response.readline(256).strip()
                if line.lower().startswith(b"content-length:"):
                    length = int(line.split(b":", 1)[1])
                elif not line and length is not None:
                    break
            if not length or not 0 < length <= MAX_FRAME_BYTES:
                raise CameraError("The camera stream sent no recognisable frame.")
            frame = response.read(length)
        if len(frame) != length or not frame.startswith(b"\xff\xd8"):
            raise CameraError("The camera frame was incomplete.")
        return frame


camera = RoomCamera()
