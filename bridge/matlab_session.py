"""
MATLAB Engine session wrapper for the apartment digital twin bridge.

Encapsulates the MATLAB Engine API so the rest of the bridge does not
deal with engine internals. Two concrete implementations are provided:

* MatlabSession  -- starts a real MATLAB engine, loads the Simulink
                    model, and drives it via set_param / signal reads.
* StubSession    -- a no-op stand-in used when the bridge is run with
                    --dry-run. Prints what it would do and returns
                    plausible synthetic readings.

Both expose the same four methods:

    start_simulation()
    set_parameter(block_path, value)
    read_signal(signal_name)  -> float | str | None
    stop_simulation()

This split keeps bridge.py and the MQTT plumbing fully testable without
a working MATLAB install or Simulink model.
"""

from __future__ import annotations

import logging
import time
from typing import Any, Protocol


# Default model name. The .slx file lives in simulation/ but MATLAB
# refers to loaded models by name only (no extension, no path).
MODEL_NAME = "apartment_electrical"

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Common interface
# ---------------------------------------------------------------------------

class Session(Protocol):
    """Minimal interface every session implementation must satisfy."""

    def start_simulation(self) -> None: ...
    def set_parameter(self, block_path: str, value: Any) -> None: ...
    def read_signal(self, signal_name: str) -> Any: ...
    def stop_simulation(self) -> None: ...


# ---------------------------------------------------------------------------
# Real MATLAB session
# ---------------------------------------------------------------------------

class MatlabSession:
    """
    Wraps a live MATLAB engine running the apartment_electrical Simulink
    model.

    MATLAB takes roughly 10-30 seconds to start; progress is logged so
    the caller knows the process is not hung.

    Reading signals while a Simulink simulation is running is non-trivial
    -- the model itself must be configured to expose the relevant
    signals to the MATLAB workspace (e.g. via To Workspace blocks with
    `Save format = Array` and `Limit data points to last = 1`, or via
    signal logging with streaming enabled). `read_signal` assumes one of
    these patterns is in place and that each signal of interest is
    mirrored to a variable in the MATLAB base workspace whose name
    matches `signal_name`.
    """

    def __init__(self, model_name: str = MODEL_NAME, model_dir: str | None = None):
        self.model_name = model_name
        self.model_dir = model_dir
        self.eng = None  # populated by start_simulation()

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------
    def start_simulation(self) -> None:
        """Start MATLAB, load the model, and begin simulation."""
        # Import locally so the bridge can run in --dry-run mode on
        # machines without the matlabengine wheel installed.
        import matlab.engine  # noqa: WPS433 (intentional local import)

        logger.info("Starting MATLAB engine -- this typically takes 10-30 s...")
        t0 = time.monotonic()
        self.eng = matlab.engine.start_matlab()
        logger.info("MATLAB engine ready after %.1f s", time.monotonic() - t0)

        if self.model_dir:
            logger.info("Adding %s to MATLAB path", self.model_dir)
            self.eng.addpath(self.model_dir, nargout=0)

        logger.info("Loading Simulink model %s", self.model_name)
        self.eng.load_system(self.model_name, nargout=0)

        # Start the simulation in normal (non-accelerated) mode. The
        # caller can later switch to 'rapid-accelerator' or 'external'
        # by changing the SimulationMode parameter before this call.
        logger.info("Starting simulation")
        self.eng.set_param(
            self.model_name, "SimulationCommand", "start", nargout=0
        )

    def stop_simulation(self) -> None:
        """Stop the simulation and shut MATLAB down cleanly."""
        if self.eng is None:
            return
        try:
            logger.info("Stopping simulation")
            self.eng.set_param(
                self.model_name, "SimulationCommand", "stop", nargout=0
            )
        except Exception as exc:  # noqa: BLE001
            # We are tearing down -- log and continue regardless.
            logger.warning("Error stopping simulation: %s", exc)
        try:
            logger.info("Closing MATLAB engine")
            self.eng.quit()
        except Exception as exc:  # noqa: BLE001
            logger.warning("Error closing MATLAB engine: %s", exc)
        self.eng = None

    # ------------------------------------------------------------------
    # Parameter / signal I/O
    # ------------------------------------------------------------------
    def set_parameter(self, block_path: str, value: Any) -> None:
        """
        Update a tunable Simulink parameter while the model runs.

        `block_path` is a Simulink path such as
        'apartment_electrical/Fridge_Circuit/fridge_state'. `value` is
        coerced to a string because set_param's underlying API takes
        strings for all dialog parameters.
        """
        if self.eng is None:
            raise RuntimeError("MATLAB session not started")
        self.eng.set_param(block_path, "Value", str(value), nargout=0)

    def read_signal(self, signal_name: str) -> Any:
        """
        Read the latest value of a logged signal from the MATLAB base
        workspace.

        Returns None if the variable does not yet exist (e.g. before the
        simulation has produced its first sample).
        """
        if self.eng is None:
            raise RuntimeError("MATLAB session not started")
        try:
            # workspace acts like a dict.
            value = self.eng.workspace[signal_name]
        except Exception:  # noqa: BLE001 -- missing var raises a generic MatlabExecutionError
            return None
        # matlab.double is array-like; pull the last sample.
        try:
            return float(value[-1][-1])
        except (TypeError, IndexError):
            try:
                return float(value)
            except (TypeError, ValueError):
                return value  # leave strings / enums untouched


# ---------------------------------------------------------------------------
# Stub session (used by --dry-run)
# ---------------------------------------------------------------------------

class StubSession:
    """
    Drop-in replacement for MatlabSession that prints intent rather
    than calling MATLAB. Used to validate the MQTT plumbing in
    isolation.

    `read_signal` returns a small set of plausible synthetic values
    keyed by signal name so the periodic state publisher in bridge.py
    can demonstrate a continuous data flow.
    """

    def __init__(self, model_name: str = MODEL_NAME, model_dir: str | None = None):
        self.model_name = model_name
        self.model_dir = model_dir
        # Latest "what you would have set" values, keyed by block path.
        # Used by read_signal to fabricate plausible state echoes.
        self._set_values: dict[str, Any] = {}

    def start_simulation(self) -> None:
        logger.info(
            "[dry-run] would start MATLAB and run Simulink model %s",
            self.model_name,
        )

    def stop_simulation(self) -> None:
        logger.info("[dry-run] would stop MATLAB engine")

    def set_parameter(self, block_path: str, value: Any) -> None:
        logger.info("[dry-run] would set parameter %s to %s", block_path, value)
        self._set_values[block_path] = value

    def read_signal(self, signal_name: str) -> Any:
        # Synthetic readings for the demo. The bridge does not depend on
        # any specific value here -- it just needs *something* to publish.
        synthetic = {
            "grid_state": "grid",
            "ups_soc": 100.0,
        }
        if signal_name in synthetic:
            return synthetic[signal_name]
        # For power signals fabricate a steady wattage so the published
        # state stream looks alive in dry-run mode.
        if signal_name.endswith("_power"):
            return 100.0
        if signal_name.endswith("_source"):
            return "grid"
        return None
