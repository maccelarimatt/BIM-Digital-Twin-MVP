"""
Workstation status thresholds and colours, shared by every browser.

The twin colours each workstation by the state of its smart plug: no plug,
offline, switched off, idle or in use. The in-use threshold and the colour of
each state can be changed from the Digital Twin page. They are saved to
STATUS_SETTINGS_FILE (data/status_settings.json) and sent with every
/api/plugs poll, so all screens on the hotspot and the lab assistant agree.
"""

from __future__ import annotations

import copy
import json
import logging
import os
import re
import threading
from pathlib import Path


logger = logging.getLogger("pysim.status_settings")

STATUS_SETTINGS_FILE = Path(os.environ.get(
    "STATUS_SETTINGS_FILE",
    Path(__file__).resolve().parent.parent / "data" / "status_settings.json",
))

# Mirrors DEFAULT_STATUS_SETTINGS in frontend/src/statusSettings.ts.
DEFAULTS: dict = {
    # A plug that is on is idle up to this draw and in use above it.
    "in_use_above_w": 5.0,
    "colours": {
        "none": "#9ca3af",      # grey: no plug allocated
        "offline": "#ef4444",   # red: plug not reporting
        "idle": "#22c55e",      # green: on, at or below the threshold
        "on": "#facc15",        # yellow: in use, above the threshold
        "off": "#8b5cf6",       # purple: plug online but switched off
    },
}
STATUSES = tuple(DEFAULTS["colours"])
MAX_THRESHOLD_W = 10_000

# Names for the defaults, so the assistant can say "red" rather than a hex code.
COLOUR_NAMES = {"#9ca3af": "grey", "#ef4444": "red", "#22c55e": "green", "#facc15": "yellow",
                "#8b5cf6": "purple"}

_HEX_RE = re.compile(r"^#[0-9a-f]{6}$")
_lock = threading.Lock()
_current: dict | None = None


def _load() -> dict:
    settings = copy.deepcopy(DEFAULTS)
    try:
        data = json.loads(STATUS_SETTINGS_FILE.read_text("utf-8"))
        _merge(settings, data)
    except FileNotFoundError:
        pass
    except (OSError, ValueError) as exc:
        logger.warning("Ignoring unreadable %s: %s", STATUS_SETTINGS_FILE, exc)
    return settings


def _merge(settings: dict, update: object) -> None:
    """Apply a partial update in place, raising ValueError on a bad value."""
    if not isinstance(update, dict):
        raise ValueError("expected an object")
    if "in_use_above_w" in update:
        w = update["in_use_above_w"]
        if isinstance(w, bool) or not isinstance(w, (int, float)) or not 0 <= w <= MAX_THRESHOLD_W:
            raise ValueError(f"the in-use threshold must be between 0 and {MAX_THRESHOLD_W} W")
        settings["in_use_above_w"] = float(w)
    colours = update.get("colours", {})
    if not isinstance(colours, dict):
        raise ValueError("colours must be an object")
    for status, colour in colours.items():
        if status not in STATUSES:
            raise ValueError(f"unknown status {status!r}")
        colour = str(colour).lower()
        if not _HEX_RE.match(colour):
            raise ValueError("colours must look like #rrggbb")
        settings["colours"][status] = colour


def current() -> dict:
    global _current
    with _lock:
        if _current is None:
            _current = _load()
        return copy.deepcopy(_current)


def update(body: dict) -> dict:
    """Merge a partial update (or {"reset": true}) and save it atomically."""
    global _current
    with _lock:
        if body.get("reset"):
            settings = copy.deepcopy(DEFAULTS)
        else:
            settings = copy.deepcopy(_current if _current is not None else _load())
            _merge(settings, body)
        tmp = STATUS_SETTINGS_FILE.with_suffix(".tmp")
        try:
            STATUS_SETTINGS_FILE.parent.mkdir(parents=True, exist_ok=True)
            with tmp.open("w", encoding="utf-8") as f:
                f.write(json.dumps(settings, indent=2, sort_keys=True))
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, STATUS_SETTINGS_FILE)
        except OSError as exc:
            raise OSError(f"could not save status settings ({exc})") from exc
        _current = settings
        return copy.deepcopy(settings)


def colour_name(status: str) -> str:
    colour = current()["colours"][status]
    return COLOUR_NAMES.get(colour, colour)
