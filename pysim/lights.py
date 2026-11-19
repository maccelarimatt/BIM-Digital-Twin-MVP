"""
The room's visible-light transmitters, through the Internet of Light's
Lights API v1 (https://rtls.setraholdings.africa/api/v1).

Each light is an LED beacon run by that service: it can be dark ("off"),
steady ("on") or flickering at its beacon frequency ("beacon"), which
receivers use to locate themselves. Through this API the twin can:

  - read every light (polled every few seconds while a page is open;
    the API has no push and does not limit reads);
  - switch a light's mode and set its beacon strength ("power", 0.05-1,
    applied in beacon mode only);
  - blink a light at 2 Hz for 8 s to find it ("identify");
  - send a one-off burst of bits as light ("transmit").

A light's beacon frequency is read-only here: the system owner sets it,
and the API refuses it (422). The API limits changes to 30 a minute per
light, so the page sends a brightness change when the slider is released.

The API needs no token yet. Once it does, put it in the environment as
LIGHTS_API_TOKEN (the PDF asks for it to stay on the server, never in a
web page); it is sent as a bearer token on every request.
"""

from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

logger = logging.getLogger("pysim.lights")

API_URL = os.environ.get("LIGHTS_API_URL", "https://rtls.setraholdings.africa/api/v1").rstrip("/")
API_TOKEN = os.environ.get("LIGHTS_API_TOKEN", "").strip()
POLL_SECONDS = 3.0
# Stop polling the service this long after the last page asked.
WATCH_SECONDS = 30.0
TIMEOUT_SECONDS = 8.0

MODES = ("off", "on", "beacon")
POWER_MIN, POWER_MAX = 0.05, 1.0
MAX_BITS = 500
BAUD_MIN, BAUD_MAX = 1, 1000
_ID_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")


class LightsError(Exception):
    """The Lights API refused a request or could not be reached. `status`
    is the HTTP status to pass on to the page."""

    def __init__(self, message: str, status: int = 502, retry_after: int | None = None):
        super().__init__(message)
        self.status, self.retry_after = status, retry_after


def _timestamp(value) -> str | None:
    """ISO 8601 time from either an ISO string (what the service sends) or
    milliseconds since 1970 (what its v1 document describes)."""
    if isinstance(value, (int, float)):
        return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(value / 1000))
    return value if isinstance(value, str) else None


def _light(raw: dict) -> dict:
    """The light object, with times as ISO strings and unknown fields kept
    out (the API may add fields within v1)."""
    reported = raw.get("reported")
    if isinstance(reported, dict):
        reported = {k: reported.get(k) for k in ("mode", "frequencyHz", "power", "transmitting", "identifying")} \
            | {"at": _timestamp(reported.get("at"))}
    else:
        reported = None
    placement = raw.get("placement") if isinstance(raw.get("placement"), dict) else None
    return {
        "id": str(raw.get("id", "")),
        "name": str(raw.get("name") or ""),
        "online": bool(raw.get("online")),
        "mode": raw.get("mode"),
        "power": raw.get("power"),
        "frequencyHz": raw.get("frequencyHz"),
        "onSite": bool(raw.get("onSite")),
        "anchor": raw.get("anchor"),
        "placement": placement,
        "reported": reported,
        "lastSeen": _timestamp(raw.get("lastSeen")),
    }


class LightsClient:
    def __init__(self, base_url: str = API_URL, token: str = API_TOKEN):
        self.base_url, self.token = base_url, token
        self._lock = threading.Lock()
        self._lights: list[dict] = []
        self._error: str | None = None
        self._fetched_at: float | None = None   # time.time() of the last good read
        self._watched_until = 0.0
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    # -- HTTP --------------------------------------------------------------

    def _request(self, method: str, path: str, body: dict | None = None):
        headers = {"Accept": "application/json", "User-Agent": "bim-digital-twin/1"}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        req = urllib.request.Request(self.base_url + path, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT_SECONDS) as resp:
                return json.loads(resp.read() or b"null")
        except urllib.error.HTTPError as err:
            try:
                payload = json.loads(err.read() or b"{}")
            except ValueError:
                payload = {}
            message = payload.get("error") if isinstance(payload, dict) else None
            warnings = payload.get("warnings") if isinstance(payload, dict) else None
            if err.code == 401:
                message = "The Lights API now needs a token: set LIGHTS_API_TOKEN on the Pi and restart"
            elif err.code == 429:
                message = message or "Too many changes to this light"
            message = message or f"The Lights API answered {err.code}"
            if warnings:
                message += ": " + "; ".join(str(w) for w in warnings)
            retry = err.headers.get("Retry-After")
            # Pass client errors through; anything else is the service's fault.
            status = err.code if err.code in (404, 409, 422, 429) else 502
            raise LightsError(message, status, int(retry) if retry and retry.isdigit() else None) from None
        except (urllib.error.URLError, TimeoutError, OSError) as err:
            reason = getattr(err, "reason", err)
            raise LightsError(f"Could not reach the Lights API: {reason}", 504) from None
        except ValueError:
            raise LightsError("The Lights API sent something that is not JSON") from None

    # -- Polling -----------------------------------------------------------

    def start(self) -> None:
        if self._thread is None:
            self._thread = threading.Thread(target=self._run, daemon=True, name="lights")
            self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()

    def watched(self) -> None:
        """A page is showing the lights: keep polling for a while."""
        first = time.monotonic() > self._watched_until
        self._watched_until = time.monotonic() + WATCH_SECONDS
        if first:
            self._wake.set()

    def _run(self) -> None:
        while not self._stop.is_set():
            if time.monotonic() < self._watched_until:
                self.refresh()
                self._wake.wait(POLL_SECONDS)
            else:
                self._wake.wait(5.0)
            self._wake.clear()

    def refresh(self) -> None:
        try:
            raw = self._request("GET", "/lights")
            if not isinstance(raw, list):
                raise LightsError("The Lights API sent an unexpected answer")
            lights = sorted((_light(r) for r in raw if isinstance(r, dict)), key=lambda l: l["id"])
        except LightsError as err:
            with self._lock:
                if self._error != str(err):
                    logger.warning("Lights: %s", err)
                self._error = str(err)
            return
        with self._lock:
            self._lights, self._error, self._fetched_at = lights, None, time.time()

    def _replace(self, light: dict) -> dict:
        light = _light(light)
        with self._lock:
            self._lights = [light if l["id"] == light["id"] else l for l in self._lights]
        return light

    def status(self) -> dict:
        self.watched()
        with self._lock:
            age = time.time() - self._fetched_at if self._fetched_at else None
            return {
                "available": self._fetched_at is not None,
                "error": self._error,
                "api": self.base_url,
                "age_seconds": round(age, 1) if age is not None else None,
                "lights": list(self._lights),
                "limits": {"power": [POWER_MIN, POWER_MAX], "bits": MAX_BITS, "baud": [BAUD_MIN, BAUD_MAX]},
            }

    # -- Actions -----------------------------------------------------------

    @staticmethod
    def _path(light_id: str) -> str:
        if not _ID_RE.match(light_id):
            raise ValueError("unknown light")
        return "/lights/" + urllib.parse.quote(light_id, safe="")

    def change(self, light_id: str, mode=None, power=None) -> dict:
        """Switch a light and/or set its beacon strength."""
        body: dict = {}
        if mode is not None:
            if mode not in MODES:
                raise ValueError("mode must be off, on or beacon")
            body["mode"] = mode
        if power is not None:
            if isinstance(power, bool) or not isinstance(power, (int, float)) \
                    or not POWER_MIN <= power <= POWER_MAX:
                raise ValueError(f"brightness must be a number from {POWER_MIN} to {POWER_MAX}")
            body["power"] = round(float(power), 3)
        if not body:
            raise ValueError("nothing to change")
        return self._replace(self._request("PATCH", self._path(light_id), body))

    def identify(self, light_id: str) -> dict:
        return self._request("POST", self._path(light_id) + "/identify")

    def transmit(self, light_id: str, bits, baud=10) -> dict:
        if not isinstance(bits, str) or not 1 <= len(bits) <= MAX_BITS or set(bits) - {"0", "1"}:
            raise ValueError(f"bits must be 1 to {MAX_BITS} characters, each 0 or 1")
        if isinstance(baud, bool) or not isinstance(baud, int) or not BAUD_MIN <= baud <= BAUD_MAX:
            raise ValueError(f"baud must be a whole number of milliseconds from {BAUD_MIN} to {BAUD_MAX}")
        return self._request("POST", self._path(light_id) + "/transmit", {"bits": bits, "baud": baud})


client = LightsClient()
