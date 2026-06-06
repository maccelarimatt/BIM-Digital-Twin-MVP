"""
MATLAB Engine session wrapper for the apartment digital twin bridge.

Two implementations expose the same interface:

* MatlabSession  -- drives the real Simulink model via the MATLAB
                    Engine API: starts MATLAB, runs init_parameters,
                    loads the .slx, runs a long simulation, supports
                    live parameter changes via pause/modify/continue.
* StubSession    -- a Python-only stand-in used by `--dry-run`. Tracks
                    fake state internally so the bridge's averaging,
                    coulombs-to-percent, and active-low handling are all
                    exercised without a working MATLAB install.

Both expose:

    start_simulation()
    set_parameter(block_path, raw_value)  -- pauses, writes, resumes
    read_all_state()                      -> SessionState
    stop_simulation()

SessionState is a small dataclass with circuit powers (averaged W),
ups_soc_percent, and grid_on (bool, already de-active-low-ed).
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field
from typing import Any, Protocol

from topic_map import (
    GRID_CONTROL,
    LIGHT_ROOM_CONTROLS,
    LOAD_CONTROLS,
    POWER_SIGNALS,
    SOC_FULL_COULOMBS,
    UPS_SOC_SIGNAL,
    GRID_STATE_SIGNAL,
    coulombs_to_percent,
)


MODEL_NAME = "apartment_electrical"
DEFAULT_SCRIPTS_DIR = "simulation/scripts"
DEFAULT_MODEL_DIR = "simulation"
DEFAULT_STOP_TIME = "86400"     # 24 h; bridge will normally stop sooner

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Shared types
# ---------------------------------------------------------------------------

@dataclass
class SessionState:
    """Snapshot of the live (or fake) Simulink state."""
    powers_w: dict[str, float]   # circuit_id -> averaged power in Watts
    ups_soc_percent: float       # already converted from coulombs
    grid_on: bool                # already de-active-low-ed


class Session(Protocol):
    """Minimal interface every session implementation must satisfy."""
    def start_simulation(self) -> None: ...
    def set_parameter(self, block_path: str, raw_value: str) -> None: ...
    def read_all_state(self) -> SessionState: ...
    def stop_simulation(self) -> None: ...


# ---------------------------------------------------------------------------
# Real MATLAB session
# ---------------------------------------------------------------------------

class MatlabSession:
    """
    Live driver for `apartment_electrical.slx` over the MATLAB Engine.

    Startup sequence (validated against R2026a + Simscape):
        1. Start engine (10-30 s).
        2. addpath simulation/ and simulation/scripts/.
        3. eval init_parameters so cmd_* base-workspace vars exist
           before the model compiles.
        4. load_system the model.
        5. set StopTime to a large value so the sim does not end.
        6. SimulationCommand 'start' to begin running.

    Live parameter changes use the pause/modify/continue pattern --
    set_param on a Constant during a running Simscape sim sometimes
    misbehaves, but the three-step cycle is reliable on this model.

    Uncertainties worth flagging:
      * set_param with SimulationCommand returns immediately; the actual
        state transition is asynchronous. In practice the next eng.* call
        blocks long enough that the model is settled by the time we
        write the new Value, but this has not been measured.
      * Reading a logged timeseries with `.Data` requires the Simulink
        signal-logging buffer to have flushed; with 50-sample buffers at
        the model's solver step this is fine at our 1 Hz poll, but
        higher tick rates may need explicit `pause(0.01)` cycles.
    """

    def __init__(self, model_name: str = MODEL_NAME,
                 model_dir: str = DEFAULT_MODEL_DIR,
                 scripts_dir: str = DEFAULT_SCRIPTS_DIR,
                 stop_time: str = DEFAULT_STOP_TIME):
        self.model_name = model_name
        self.model_dir = model_dir
        self.scripts_dir = scripts_dir
        self.stop_time = stop_time
        self.eng = None  # populated by start_simulation()

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------
    def start_simulation(self) -> None:
        # Lazy import so --dry-run works on machines without matlabengine.
        import matlab.engine  # noqa: WPS433

        logger.info("Starting MATLAB engine -- this typically takes 10-30 s...")
        t0 = time.monotonic()
        self.eng = matlab.engine.start_matlab()
        logger.info("MATLAB engine ready after %.1f s", time.monotonic() - t0)

        logger.info("addpath %s and %s", self.model_dir, self.scripts_dir)
        self.eng.addpath(self.model_dir, nargout=0)
        self.eng.addpath(self.scripts_dir, nargout=0)

        logger.info("Running init_parameters to populate cmd_* vars")
        # init_parameters is a script (not a function) -- eval it so the
        # assignments land in MATLAB's base workspace.
        self.eng.eval("init_parameters", nargout=0)

        logger.info("Loading Simulink model %s", self.model_name)
        self.eng.load_system(self.model_name, nargout=0)

        logger.info("Setting StopTime=%s and starting simulation", self.stop_time)
        self.eng.set_param(self.model_name, "StopTime", self.stop_time, nargout=0)
        self.eng.set_param(self.model_name, "SimulationCommand", "start", nargout=0)

    def stop_simulation(self) -> None:
        if self.eng is None:
            return
        try:
            logger.info("Stopping simulation")
            self.eng.set_param(
                self.model_name, "SimulationCommand", "stop", nargout=0
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("Error stopping simulation: %s", exc)
        try:
            logger.info("Closing MATLAB engine")
            self.eng.quit()
        except Exception as exc:  # noqa: BLE001
            logger.warning("Error closing MATLAB engine: %s", exc)
        self.eng = None

    # ------------------------------------------------------------------
    # Live parameter update
    # ------------------------------------------------------------------
    def set_parameter(self, block_path: str, raw_value: str) -> None:
        """Pause the sim, set `block_path/Value`, resume.

        `raw_value` must already be the string-encoded value the
        Constant block expects (e.g. '1' or '0'), with active-low /
        active-high polarity resolved by the caller.
        """
        if self.eng is None:
            raise RuntimeError("MATLAB session not started")
        # pause -> modify -> continue. set_param wants strings.
        self.eng.set_param(self.model_name, "SimulationCommand", "pause", nargout=0)
        self.eng.set_param(block_path, "Value", str(raw_value), nargout=0)
        self.eng.set_param(self.model_name, "SimulationCommand", "continue", nargout=0)

    # ------------------------------------------------------------------
    # State read
    # ------------------------------------------------------------------
    def read_all_state(self) -> SessionState:
        if self.eng is None:
            raise RuntimeError("MATLAB session not started")

        powers: dict[str, float] = {}
        for circuit_id, var_name in POWER_SIGNALS.items():
            powers[circuit_id] = self._read_averaged(var_name)

        soc_c = self._read_last(UPS_SOC_SIGNAL)
        soc_pct = coulombs_to_percent(soc_c) if soc_c is not None else 0.0

        grid_raw = self._read_last(GRID_STATE_SIGNAL)
        # grid_state mirrors cmd_grid; active-low: 0 = grid on.
        grid_on = (grid_raw == 0 or grid_raw == 0.0) if grid_raw is not None else False

        return SessionState(powers_w=powers, ups_soc_percent=soc_pct, grid_on=grid_on)

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------
    def _read_averaged(self, var_name: str) -> float:
        """Read a timeseries .Data buffer from the base workspace and
        return the arithmetic mean. Returns 0.0 if the variable does not
        yet exist or has no samples (signal logging warm-up)."""
        try:
            data = self.eng.eval(f"{var_name}.Data", nargout=1)
        except Exception:  # noqa: BLE001
            return 0.0
        # `data` may be a scalar, a matlab.double row/col vector, or a
        # nested list. Flatten and average.
        try:
            flat = [float(x) for row in data for x in (row if hasattr(row, '__iter__') else [row])]
        except TypeError:
            try:
                flat = [float(x) for x in data]
            except TypeError:
                try:
                    flat = [float(data)]
                except (TypeError, ValueError):
                    return 0.0
        if not flat:
            return 0.0
        return sum(flat) / len(flat)

    def _read_last(self, var_name: str) -> float | None:
        """Read the most recent sample of a timeseries from the base
        workspace. Returns None if the variable is missing."""
        try:
            value = self.eng.eval(f"{var_name}.Data(end)", nargout=1)
        except Exception:  # noqa: BLE001
            return None
        try:
            return float(value)
        except (TypeError, ValueError):
            return None


# ---------------------------------------------------------------------------
# Stub session (used by --dry-run)
# ---------------------------------------------------------------------------

# Block-path -> internal-state-key reverse lookup, built once. Lets the
# stub track the effect of set_parameter calls without depending on the
# real Simulink model.
def _build_block_to_state_key() -> dict[str, tuple[str, str]]:
    """Return {block_path: (kind, key)} where kind is 'load', 'lights',
    or 'grid', and key is the asset_id, room, or '' respectively."""
    out: dict[str, tuple[str, str]] = {}
    out[GRID_CONTROL.block_path] = ("grid", "")
    for asset_id, cp in LOAD_CONTROLS.items():
        out[cp.block_path] = ("load", asset_id)
    for room, cp in LIGHT_ROOM_CONTROLS.items():
        out[cp.block_path] = ("lights", room)
    return out


class StubSession:
    """
    Python-only Simulink stand-in.

    Mirrors the real session's external behaviour closely enough to
    validate the bridge:

      * `set_parameter` updates internal flags. The stub knows the
        active-low polarity of the grid block and inverts accordingly,
        so dry-run testing exercises the polarity logic end-to-end.
      * `read_all_state` returns powers (synthetic), ups_soc_percent
        (computed from an internal coulombs counter -- exercises the
        SOC conversion), and grid_on (already de-active-low-ed).
      * Internal SOC slowly drains in coulombs when the grid is off,
        so the stream looks alive during dry-run.
    """

    # Synthetic per-circuit "running" power (W). Picked to be
    # distinguishable per circuit when watching the published stream.
    _BASELINE_POWERS: dict[str, float] = {
        "circuit_lights":          108.0,
        "circuit_kitchen_power":  3000.0,
        "circuit_washing_machine": 2200.0,
        "circuit_geyser":         3000.0,
        "circuit_general_plugs":   530.0,
        "circuit_essential":       150.0,
    }

    # Coulombs drained per tick when the grid is off and a UPS-backed
    # load draws (very rough -- just to make the SOC line move).
    _SOC_DRAIN_PER_TICK = 100.0

    def __init__(self, model_name: str = MODEL_NAME, **_kwargs: Any):
        self.model_name = model_name
        self._block_to_state_key = _build_block_to_state_key()
        # Initial state mirrors init_parameters.m defaults.
        self._grid_on: bool = True       # cmd_grid = 0 (active-low) → on
        self._loads_on: dict[str, bool] = {aid: False for aid in LOAD_CONTROLS}
        self._loads_on["load_fridge"] = True  # cmd_fridge = 1 by default
        self._lights_on: dict[str, bool] = {room: False for room in LIGHT_ROOM_CONTROLS}
        self._soc_coulombs: float = SOC_FULL_COULOMBS

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------
    def start_simulation(self) -> None:
        logger.info("[dry-run] would start MATLAB, run init_parameters, and start %s",
                    self.model_name)

    def stop_simulation(self) -> None:
        logger.info("[dry-run] would stop simulation and close MATLAB engine")

    # ------------------------------------------------------------------
    # Live parameter update
    # ------------------------------------------------------------------
    def set_parameter(self, block_path: str, raw_value: str) -> None:
        logger.info("[dry-run] would pause sim, set %s/Value=%s, continue",
                    block_path, raw_value)
        kind_key = self._block_to_state_key.get(block_path)
        if kind_key is None:
            # Unknown block -- still log it (already done above) but do
            # not touch internal state. Mirrors what a typo would do
            # against the real engine: the set_param would error.
            return
        kind, key = kind_key
        if kind == "grid":
            # Grid is active-low: raw '0' = on, '1' = off.
            self._grid_on = (raw_value == "0")
        elif kind == "load":
            self._loads_on[key] = (raw_value == "1")
        elif kind == "lights":
            self._lights_on[key] = (raw_value == "1")

    # ------------------------------------------------------------------
    # State read
    # ------------------------------------------------------------------
    def read_all_state(self) -> SessionState:
        # Drain SOC a touch every tick the grid is off so the published
        # SOC line moves visibly in dry-run.
        if not self._grid_on and self._soc_coulombs > 0.0:
            self._soc_coulombs = max(0.0, self._soc_coulombs - self._SOC_DRAIN_PER_TICK)

        # Powers: baseline if the circuit has at least one on-control,
        # zero otherwise. (Synthetic -- the bridge's job is to publish,
        # not to model.)
        powers = {cid: self._synthetic_power(cid) for cid in POWER_SIGNALS}

        return SessionState(
            powers_w=powers,
            ups_soc_percent=coulombs_to_percent(self._soc_coulombs),
            grid_on=self._grid_on,
        )

    def _synthetic_power(self, circuit_id: str) -> float:
        """Cheap heuristic: baseline if anything on that circuit is
        toggled on, else 0. Good enough for a dry-run signal."""
        baseline = self._BASELINE_POWERS.get(circuit_id, 0.0)
        any_on = self._circuit_has_load_on(circuit_id)
        return baseline if any_on else 0.0

    def _circuit_has_load_on(self, circuit_id: str) -> bool:
        # Lights are room-grouped; the circuit_lights aggregate is "on"
        # if any room group is on.
        if circuit_id == "circuit_lights":
            return any(self._lights_on.values())
        # Map circuit -> the load IDs that affect it.
        members = _CIRCUIT_TO_LOAD_IDS.get(circuit_id, ())
        return any(self._loads_on.get(lid, False) for lid in members)


# Static map from circuit_id to the load asset IDs that live on it.
# Used by StubSession to compute synthetic per-circuit power. Hand-
# maintained because the stub deliberately does not load the register.
_CIRCUIT_TO_LOAD_IDS: dict[str, tuple[str, ...]] = {
    "circuit_kitchen_power":   ("load_oven",),
    "circuit_washing_machine": ("load_washing_machine",),
    "circuit_geyser":          ("load_geyser",),
    "circuit_general_plugs":   ("load_plug_1", "load_plug_2", "load_plug_3", "load_plug_4"),
    "circuit_essential":       ("load_fridge",),
}
