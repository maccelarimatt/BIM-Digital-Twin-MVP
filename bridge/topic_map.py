"""
Mapping between MQTT topics and Simulink signals / block paths.

This module is intentionally pure data: it imports nothing besides the
standard library and exposes lookup tables plus a few helpers. The
mappings are derived from two sources of truth in this repo:

    1. frontend/src/data/sample-assets.json  -- the JSON asset register
       that the brief states is authoritative for asset and circuit IDs
       on the MQTT side.

    2. simulation/COMPONENT_REFERENCE.md     -- the documented layout
       of the apartment_electrical.slx Simulink model, which dictates
       the subsystem names on the Simulink side.

================================================================
KNOWN INCONSISTENCY -- ACTION REQUIRED
================================================================
The two sources above currently disagree on a number of asset IDs.
COMPONENT_REFERENCE.md claims its IDs match sample-assets.json but in
practice many do not. Examples of asset IDs present in the JSON
register but absent from the Simulink model:

    circuit_aircon, load_aircon, load_microwave, load_kettle,
    load_router, load_tv, load_light_lounge (and the other named lights)

Examples present in the Simulink model but absent from the JSON
register:

    Washing_Machine_Circuit, load_oven, load_washing_machine,
    load_plug_1..4, load_light_main_1..6 and the numbered bedroom /
    bathroom lights.

Until the schema is reconciled, the mappings below cover only asset
IDs that exist in BOTH sources, plus a few Simulink-only loads listed
under SIMULINK_ONLY_LOADS for completeness. These should be cleaned
up once the asset register is brought into line with the Simulink
model (or vice versa).

================================================================
SIMULINK INPORT NAMES -- VERIFY BEFORE USE
================================================================
The brief gives one concrete example:
    twin/command/load/load_fridge -> apartment_electrical/Fridge_Circuit/fridge_state
The remaining `<load>_state` inport names below follow the same
convention but have NOT been verified against the actual model.
Open apartment_electrical.slx in Simulink and confirm the inport names
before running the bridge against a live engine.

Likewise the SIGNAL_NAMES table assumes the model exposes named
workspace variables. These names will need to be matched to the actual
To Workspace block / signal logging configuration in the model.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path


# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

MODEL_NAME = "apartment_electrical"

# Project root resolved relative to this file (bridge/topic_map.py).
_PROJECT_ROOT = Path(__file__).resolve().parent.parent
ASSETS_PATH = _PROJECT_ROOT / "frontend" / "src" / "data" / "sample-assets.json"


# ---------------------------------------------------------------------------
# Asset register loader
# ---------------------------------------------------------------------------

def load_asset_register(path: Path = ASSETS_PATH) -> dict:
    """Read the JSON asset register and return it as a dict.

    Raises FileNotFoundError if the register is missing -- the topic
    map cannot meaningfully be built without it, so failing loudly is
    the right thing to do.
    """
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


def asset_ids_by_type(register: dict, type_: str) -> list[str]:
    """Return the IDs of every asset of `type_` in the register."""
    return [a["id"] for a in register["assets"] if a["type"] == type_]


# ---------------------------------------------------------------------------
# Command-side mapping  (browser -> Simulink)
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class CommandTarget:
    """A Simulink block whose parameter is updated by an incoming command.

    `block_path` is the full Simulink path passed to set_param.
    `param`     is the dialog parameter to update (almost always 'Value'
                for a Constant block that gates a downstream switch).
    """
    block_path: str
    param: str = "Value"


# Load commands: twin/command/load/<asset_id>  ->  CommandTarget
#
# Only asset IDs that are documented in BOTH sample-assets.json AND
# COMPONENT_REFERENCE.md are included here. Other JSON loads currently
# have no Simulink counterpart -- see the file header.
LOAD_COMMAND_TARGETS: dict[str, CommandTarget] = {
    # Verified by the brief's example.
    "load_fridge": CommandTarget(f"{MODEL_NAME}/Fridge_Circuit/fridge_state"),
    # Convention-based; verify the inport name in the .slx before live use.
    "load_geyser": CommandTarget(f"{MODEL_NAME}/Geyser_Circuit/geyser_state"),
}

# Simulink-only loads from COMPONENT_REFERENCE.md that have no entry in
# the JSON register today. Listed separately so the user can decide
# whether to add them to sample-assets.json (preferred -- keeps the
# register the single source of truth) or drop them from the model.
SIMULINK_ONLY_LOADS: dict[str, CommandTarget] = {
    "load_oven":            CommandTarget(f"{MODEL_NAME}/Kitchen_Circuit/oven_state"),
    "load_washing_machine": CommandTarget(f"{MODEL_NAME}/Washing_Machine_Circuit/washing_machine_state"),
    "load_plug_1":          CommandTarget(f"{MODEL_NAME}/Plugs_Circuit/plug_1_state"),
    "load_plug_2":          CommandTarget(f"{MODEL_NAME}/Plugs_Circuit/plug_2_state"),
    "load_plug_3":          CommandTarget(f"{MODEL_NAME}/Plugs_Circuit/plug_3_state"),
    "load_plug_4":          CommandTarget(f"{MODEL_NAME}/Plugs_Circuit/plug_4_state"),
}

# Grid command: twin/command/grid  ->  the Step block that toggles the
# grid AC source on/off. The brief identifies this as Step1.
GRID_COMMAND_TARGET = CommandTarget(f"{MODEL_NAME}/Step1", param="After")


def parse_load_value(payload: str) -> int:
    """Translate an incoming load command payload to a numeric switch
    setting. Accepts a few common conventions: 'on'/'off', '1'/'0',
    'true'/'false'. Defaults to 0 on unrecognised input."""
    p = payload.strip().lower()
    if p in {"on", "1", "true"}:
        return 1
    if p in {"off", "0", "false"}:
        return 0
    return 0


def parse_grid_value(payload: str) -> int:
    """Translate a grid command payload to 1 (grid up) or 0 (loadshed)."""
    p = payload.strip().lower()
    if p in {"up", "on", "1", "grid"}:
        return 1
    if p in {"down", "off", "0", "loadshed"}:
        return 0
    return 0


# ---------------------------------------------------------------------------
# State-side mapping  (Simulink -> browser)
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class StateChannel:
    """A single Simulink workspace signal published to a single MQTT
    topic.

    `signal_name` must match a variable in the MATLAB base workspace
    that the running Simulink model updates (e.g. via a To Workspace
    block with `Save format = Array, Limit data points to last = 1`).
    """
    topic: str
    signal_name: str


def build_state_channels(register: dict) -> list[StateChannel]:
    """Construct the list of state channels the bridge will poll and
    publish at each tick.

    Power and source_state channels are generated for every circuit in
    the register so the channel list automatically tracks register
    changes -- there is no per-circuit hardcoding here.

    The Simulink signal names follow the convention
        <circuit_id>_power   for power_w
        <circuit_id>_source  for source_state (a string: grid/ups/off)
    and must be matched on the Simulink side. See file header.
    """
    channels: list[StateChannel] = []
    for circuit_id in asset_ids_by_type(register, "circuit"):
        channels.append(StateChannel(
            topic=f"twin/state/circuit/{circuit_id}/power_w",
            signal_name=f"{circuit_id}_power",
        ))
        channels.append(StateChannel(
            topic=f"twin/state/circuit/{circuit_id}/source_state",
            signal_name=f"{circuit_id}_source",
        ))

    # UPS state of charge -- one per UPS in the register.
    for ups_id in asset_ids_by_type(register, "ups"):
        channels.append(StateChannel(
            topic="twin/state/ups/soc_percent",
            signal_name=f"{ups_id}_soc",
        ))

    # Grid state (single value -- the model has one grid source).
    channels.append(StateChannel(
        topic="twin/state/grid/state",
        signal_name="grid_state",
    ))

    return channels


# ---------------------------------------------------------------------------
# Topic patterns the bridge subscribes to
# ---------------------------------------------------------------------------

COMMAND_TOPICS = {
    "load": "twin/command/load/+",   # the trailing '+' is the asset_id
    "grid": "twin/command/grid",
}


def asset_id_from_load_topic(topic: str) -> str:
    """Pull `<asset_id>` out of a twin/command/load/<asset_id> topic."""
    return topic.rsplit("/", 1)[-1]


# ---------------------------------------------------------------------------
# Convenience aggregator
# ---------------------------------------------------------------------------

def all_known_load_targets() -> dict[str, CommandTarget]:
    """LOAD_COMMAND_TARGETS unioned with SIMULINK_ONLY_LOADS. Useful for
    debug/listing -- bridge.py only treats LOAD_COMMAND_TARGETS as
    register-blessed."""
    return {**LOAD_COMMAND_TARGETS, **SIMULINK_ONLY_LOADS}
