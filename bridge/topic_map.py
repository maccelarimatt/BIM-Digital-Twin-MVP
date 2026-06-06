"""
Mapping between MQTT topics, Simulink control blocks, and Simulink
workspace signals -- the single source of truth for the bridge.

This module is pure data: stdlib only, lookup tables plus a handful of
small helpers. The conventions encoded here are dictated by the live
Simulink model (`simulation/apartment_electrical.slx`) and the asset
register (`frontend/src/data/sample-assets.json`).

================================================================
Simulink control conventions
================================================================
There are two switching components in the model and they use OPPOSITE
polarities. The bridge MUST use the per-element flag below; do not
assume a uniform 1=on rule.

  Circuit Breaker block  -- active-LOW   (0 = closed/on, 1 = open/off)
      Used by the grid breaker only (Constant6).

  SPST Switch block      -- active-HIGH  (1 = closed/on, 0 = open/off)
      Used by every load and by the room-level light groups.

State signals in the MATLAB base workspace are MATLAB timeseries
objects. The Simulink model maintains a rolling 50-sample buffer on each
power signal (~50 ms ≈ 2.5 line cycles), which the bridge averages to
strip the 100 Hz AC oscillation. `ups_main_soc` is in COULOMBS (full =
135000 C); the bridge converts to percent. `grid_state` mirrors the raw
cmd_grid value, so the bridge interprets it active-low to get a sensible
"is the grid up?" boolean.

================================================================
Lights are room-grouped
================================================================
The asset register lists 12 individual light assets so each can be a
separate IFC mesh in the viewer. The Simulink model, however, controls
lights in three room groups (main, bedroom, bathroom). The bridge
exposes lights via per-room command topics; individual per-light
commands are rejected with a clear message in `bridge.py`.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path


# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

MODEL_NAME = "apartment_electrical"

# UPS battery: 24 V × 37.5 A·hr × 3600 s/hr = 135000 coulombs at 100% SOC.
# See COMPONENT_REFERENCE.md "UPS / BATTERY BACKUP SYSTEM".
SOC_FULL_COULOMBS = 135000.0

# Set of circuit IDs whose supply is UPS-backed. Used to derive each
# circuit's source state (`grid` / `ups` / `off`) from the grid_state
# alone, because source state is not exposed as a Simulink signal.
# Kept in sync with the UPS asset's `protectedCircuitIds`.
UPS_BACKED_CIRCUITS: frozenset[str] = frozenset({
    "circuit_essential",
    "circuit_lights",
    "circuit_general_plugs",
})

# Project root resolved relative to this file (bridge/topic_map.py).
_PROJECT_ROOT = Path(__file__).resolve().parent.parent
ASSETS_PATH = _PROJECT_ROOT / "frontend" / "src" / "data" / "sample-assets.json"


# ---------------------------------------------------------------------------
# Asset register loader
# ---------------------------------------------------------------------------

def load_asset_register(path: Path = ASSETS_PATH) -> dict:
    """Read the JSON asset register and return it as a dict."""
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


# ---------------------------------------------------------------------------
# Control points (commands)
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class ControlPoint:
    """A Simulink Constant block whose `Value` parameter controls a load,
    a light group, or the grid breaker.

    `active_low` flips the on/off mapping. See file header.
    """
    block_path: str
    active_low: bool = False

    def raw_value(self, on: bool) -> str:
        """The string to write to `Value`. set_param needs a string."""
        if self.active_low:
            return "0" if on else "1"
        return "1" if on else "0"

    @property
    def polarity_label(self) -> str:
        return "active-low" if self.active_low else "active-high"


# Grid -- active-low Circuit Breaker block.
GRID_CONTROL = ControlPoint(f"{MODEL_NAME}/Constant6", active_low=True)

# Per-asset load controls (active-high SPST switches). Keys are register
# asset IDs; one entry per load that the model actually exposes.
LOAD_CONTROLS: dict[str, ControlPoint] = {
    "load_geyser":          ControlPoint(f"{MODEL_NAME}/Constant2"),
    "load_oven":            ControlPoint(f"{MODEL_NAME}/Constant1"),
    "load_washing_machine": ControlPoint(f"{MODEL_NAME}/Constant4"),
    "load_fridge":          ControlPoint(f"{MODEL_NAME}/Constant5"),
    "load_plug_1":          ControlPoint(f"{MODEL_NAME}/Constant3"),
    "load_plug_2":          ControlPoint(f"{MODEL_NAME}/Constant7"),
    "load_plug_3":          ControlPoint(f"{MODEL_NAME}/Constant8"),
    "load_plug_4":          ControlPoint(f"{MODEL_NAME}/Constant9"),
}

# Per-room light controls (active-high). Lights are NOT controlled
# per-asset; sending twin/command/load/load_light_main_1 is rejected.
LIGHT_ROOM_CONTROLS: dict[str, ControlPoint] = {
    "main":     ControlPoint(f"{MODEL_NAME}/Constant11"),
    "bedroom":  ControlPoint(f"{MODEL_NAME}/Constant10"),
    "bathroom": ControlPoint(f"{MODEL_NAME}/Constant"),
}


# ---------------------------------------------------------------------------
# State signals (telemetry)
# ---------------------------------------------------------------------------

# circuit_id -> MATLAB base-workspace variable name. The Simulink model
# logs each as a timeseries with a 50-sample rolling buffer of
# instantaneous AC power; the bridge averages before publishing.
POWER_SIGNALS: dict[str, str] = {
    "circuit_lights":          "circuit_lights_power",
    "circuit_kitchen_power":   "circuit_kitchen_power_power",
    "circuit_washing_machine": "circuit_washing_machine_power",
    "circuit_geyser":          "circuit_geyser_power",
    "circuit_general_plugs":   "circuit_general_plugs_power",
    "circuit_essential":       "circuit_essential_power",
}

UPS_SOC_SIGNAL = "ups_main_soc"     # coulombs; convert via SOC_FULL_COULOMBS
GRID_STATE_SIGNAL = "grid_state"    # raw cmd_grid value; active-low


# ---------------------------------------------------------------------------
# Topic conventions
# ---------------------------------------------------------------------------

# Subscribe patterns -- the trailing '+' captures the asset_id / room.
COMMAND_TOPICS = {
    "load":   "twin/command/load/+",
    "lights": "twin/command/lights/+",
    "grid":   "twin/command/grid",
}


def asset_id_from_load_topic(topic: str) -> str:
    """Pull `<asset_id>` out of a twin/command/load/<asset_id> topic."""
    return topic.rsplit("/", 1)[-1]


def room_from_lights_topic(topic: str) -> str:
    """Pull `<room>` out of a twin/command/lights/<room> topic."""
    return topic.rsplit("/", 1)[-1]


def state_topic_circuit_power(circuit_id: str) -> str:
    return f"twin/state/circuit/{circuit_id}/power_w"


def state_topic_circuit_source(circuit_id: str) -> str:
    return f"twin/state/circuit/{circuit_id}/source_state"


STATE_TOPIC_UPS_SOC = "twin/state/ups/soc_percent"
STATE_TOPIC_GRID    = "twin/state/grid/state"


# ---------------------------------------------------------------------------
# Payload parsing
# ---------------------------------------------------------------------------

def parse_on_off(payload: str) -> bool | None:
    """Translate a command payload to True (on) / False (off).

    Returns None on unrecognised input so the caller can warn rather than
    silently misinterpret. Grid uses different vocabulary; see
    parse_grid_on for that.
    """
    p = payload.strip().lower()
    if p in {"on", "1", "true"}:
        return True
    if p in {"off", "0", "false"}:
        return False
    return None


def parse_grid_on(payload: str) -> bool | None:
    """Translate a grid command payload to True (grid up) / False (loadshed).

    The bridge converts this to the active-low raw value via
    GRID_CONTROL.raw_value().
    """
    p = payload.strip().lower()
    if p in {"on", "up", "1", "grid", "true"}:
        return True
    if p in {"off", "down", "0", "loadshed", "false"}:
        return False
    return None


# ---------------------------------------------------------------------------
# Source-state derivation
# ---------------------------------------------------------------------------

def derive_source(circuit_id: str, grid_on: bool) -> str:
    """Return 'grid', 'ups', or 'off' for the given circuit.

    Source state is not a Simulink signal; it is derived from whether
    the grid is up and whether the circuit is UPS-backed.
    """
    if grid_on:
        return "grid"
    if circuit_id in UPS_BACKED_CIRCUITS:
        return "ups"
    return "off"


def coulombs_to_percent(soc_c: float) -> float:
    """Convert a UPS state-of-charge reading from coulombs to percent."""
    return (soc_c / SOC_FULL_COULOMBS) * 100.0


# ---------------------------------------------------------------------------
# Listing helper (used by bridge.py for the startup summary table)
# ---------------------------------------------------------------------------

def control_summary() -> list[tuple[str, str, str]]:
    """Return rows of (topic, block_path, polarity) covering every
    command this bridge accepts. Used to print a checkable table at
    startup."""
    rows: list[tuple[str, str, str]] = []
    rows.append(("twin/command/grid", GRID_CONTROL.block_path, GRID_CONTROL.polarity_label))
    for asset_id, cp in LOAD_CONTROLS.items():
        rows.append((f"twin/command/load/{asset_id}", cp.block_path, cp.polarity_label))
    for room, cp in LIGHT_ROOM_CONTROLS.items():
        rows.append((f"twin/command/lights/{room}", cp.block_path, cp.polarity_label))
    return rows
