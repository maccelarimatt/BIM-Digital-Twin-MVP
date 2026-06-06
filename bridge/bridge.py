"""
MQTT <-> Simulink bridge for the apartment digital twin MVP.

Run with:

    # Live mode: starts MATLAB, loads apartment_electrical.slx, runs
    # init_parameters, drives the simulation in response to MQTT
    # commands, and publishes averaged state at the tick rate.
    python bridge/bridge.py

    # Dry-run mode: Python-only stub. Exercises the same averaging,
    # coulombs-to-percent, and source-derivation logic as live mode so
    # the MQTT side can be validated without MATLAB.
    python bridge/bridge.py --dry-run

Architecture:

    [Browser] -- twin/command/...  -->  [Mosquitto]
        ^                                   |
        |                                   v
    twin/state/...                     [bridge.py]
        |                                   |
    [Mosquitto] <-- publishes ----    pause/modify/continue
                                            |
                                       [MATLAB engine]
                                            |
                                  [apartment_electrical.slx]
"""

from __future__ import annotations

import argparse
import logging
import signal
import sys
import time
from typing import Any

from matlab_session import MatlabSession, Session, SessionState, StubSession
from mqtt_client import MqttClient
from topic_map import (
    COMMAND_TOPICS,
    GRID_CONTROL,
    LIGHT_ROOM_CONTROLS,
    LOAD_CONTROLS,
    POWER_SIGNALS,
    STATE_TOPIC_GRID,
    STATE_TOPIC_UPS_SOC,
    asset_id_from_load_topic,
    control_summary,
    derive_source,
    load_asset_register,
    parse_grid_on,
    parse_on_off,
    room_from_lights_topic,
    state_topic_circuit_power,
    state_topic_circuit_source,
)


logger = logging.getLogger("bridge")


# ---------------------------------------------------------------------------
# CLI / logging
# ---------------------------------------------------------------------------

def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(
        description="MQTT <-> Simulink bridge for the apartment digital twin",
    )
    p.add_argument("--dry-run", action="store_true",
                   help="Skip MATLAB. Use the Python stub.")
    p.add_argument("--host", default="localhost",
                   help="MQTT broker host (default: localhost)")
    p.add_argument("--port", type=int, default=1883,
                   help="MQTT broker port (default: 1883)")
    p.add_argument("--tick-hz", type=float, default=1.0,
                   help="State publish rate in Hz (default: 1.0)")
    return p.parse_args(argv)


def configure_logging() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s.%(msecs)03d %(levelname)-5s %(name)s: %(message)s",
        datefmt="%H:%M:%S",
        stream=sys.stdout,
    )


def print_control_table() -> None:
    """Eyeball-checkable table of every command topic the bridge accepts
    and how it maps to a Simulink Constant block."""
    rows = control_summary()
    topic_w = max(len(r[0]) for r in rows)
    block_w = max(len(r[1]) for r in rows)
    logger.info("Control mapping (%d entries):", len(rows))
    logger.info("  %-*s  %-*s  %s", topic_w, "TOPIC", block_w, "BLOCK PATH", "POLARITY")
    for topic, block, polarity in rows:
        logger.info("  %-*s  %-*s  %s", topic_w, topic, block_w, block, polarity)


# ---------------------------------------------------------------------------
# Bridge
# ---------------------------------------------------------------------------

class Bridge:
    """Glues the MQTT client and the (real or stub) MATLAB session."""

    def __init__(self, session: Session, mqtt: MqttClient,
                 tick_hz: float, dry_run: bool):
        self.session = session
        self.mqtt = mqtt
        self.tick_interval = 1.0 / tick_hz
        self.dry_run = dry_run
        self._stop = False

    # ------------------------------------------------------------------
    # Command handlers (invoked on the MQTT network thread)
    # ------------------------------------------------------------------
    def on_load_command(self, topic: str, payload: str) -> None:
        asset_id = asset_id_from_load_topic(topic)
        cp = LOAD_CONTROLS.get(asset_id)
        if cp is None:
            # Common foot-gun: dashboard sends per-light asset IDs.
            if asset_id.startswith("load_light_"):
                logger.warning(
                    "Load command for %s ignored -- lights are room-grouped. "
                    "Use twin/command/lights/main|bedroom|bathroom instead.",
                    asset_id,
                )
            else:
                logger.warning("Load command for unknown asset_id %r ignored", asset_id)
            return

        on = parse_on_off(payload)
        if on is None:
            logger.warning("Unparseable load payload %r on %s", payload, topic)
            return
        raw = cp.raw_value(on)
        logger.info("CMD load %s = %s (raw %s, %s) -> %s",
                    asset_id, "on" if on else "off", raw, cp.polarity_label, cp.block_path)
        self._safe_set(cp.block_path, raw)

    def on_lights_command(self, topic: str, payload: str) -> None:
        room = room_from_lights_topic(topic)
        cp = LIGHT_ROOM_CONTROLS.get(room)
        if cp is None:
            logger.warning("Lights command for unknown room %r ignored", room)
            return
        on = parse_on_off(payload)
        if on is None:
            logger.warning("Unparseable lights payload %r on %s", payload, topic)
            return
        raw = cp.raw_value(on)
        logger.info("CMD lights %s = %s (raw %s, %s) -> %s",
                    room, "on" if on else "off", raw, cp.polarity_label, cp.block_path)
        self._safe_set(cp.block_path, raw)

    def on_grid_command(self, topic: str, payload: str) -> None:
        on = parse_grid_on(payload)
        if on is None:
            logger.warning("Unparseable grid payload %r on %s", payload, topic)
            return
        raw = GRID_CONTROL.raw_value(on)
        logger.info("CMD grid = %s (raw %s, %s) -> %s",
                    "on" if on else "off", raw, GRID_CONTROL.polarity_label,
                    GRID_CONTROL.block_path)
        self._safe_set(GRID_CONTROL.block_path, raw)

    def _safe_set(self, block_path: str, raw: str) -> None:
        try:
            self.session.set_parameter(block_path, raw)
        except Exception:  # noqa: BLE001
            logger.exception("set_parameter failed for %s", block_path)

    # ------------------------------------------------------------------
    # State poll + publish
    # ------------------------------------------------------------------
    def _publish_state_tick(self) -> None:
        try:
            state: SessionState = self.session.read_all_state()
        except Exception:  # noqa: BLE001
            logger.exception("read_all_state failed; skipping tick")
            return

        # Per-circuit power and derived source state.
        for circuit_id in POWER_SIGNALS:
            power = state.powers_w.get(circuit_id, 0.0)
            self.mqtt.publish(state_topic_circuit_power(circuit_id), f"{power:.2f}")
            source = derive_source(circuit_id, state.grid_on)
            self.mqtt.publish(state_topic_circuit_source(circuit_id), source)

        # UPS SOC and grid state.
        self.mqtt.publish(STATE_TOPIC_UPS_SOC, f"{state.ups_soc_percent:.2f}")
        self.mqtt.publish(STATE_TOPIC_GRID, "on" if state.grid_on else "off")

    # ------------------------------------------------------------------
    # Main loop
    # ------------------------------------------------------------------
    def run(self) -> None:
        self.session.start_simulation()
        self.mqtt.connect()

        self.mqtt.subscribe(COMMAND_TOPICS["load"],   self.on_load_command)
        self.mqtt.subscribe(COMMAND_TOPICS["lights"], self.on_lights_command)
        self.mqtt.subscribe(COMMAND_TOPICS["grid"],   self.on_grid_command)

        logger.info("Bridge running. Publishing state at %.1f Hz. Ctrl+C to stop.",
                    1.0 / self.tick_interval)

        next_tick = time.monotonic()
        while not self._stop:
            self._publish_state_tick()
            next_tick += self.tick_interval
            slack = next_tick - time.monotonic()
            if slack > 0:
                time.sleep(slack)
            else:
                logger.warning("Tick overran by %.3f s; re-baselining", -slack)
                next_tick = time.monotonic()

    # ------------------------------------------------------------------
    # Shutdown
    # ------------------------------------------------------------------
    def request_stop(self, *_: Any) -> None:
        if self._stop:
            return
        logger.info("Shutdown requested")
        self._stop = True

    def shutdown(self) -> None:
        try:
            self.mqtt.disconnect()
        except Exception:  # noqa: BLE001
            logger.exception("Error during MQTT shutdown")
        try:
            self.session.stop_simulation()
        except Exception:  # noqa: BLE001
            logger.exception("Error during MATLAB shutdown")


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    configure_logging()

    register = load_asset_register()
    logger.info("Loaded asset register %s (schema %s) with %d assets",
                register["projectId"], register["schemaVersion"],
                len(register["assets"]))
    print_control_table()

    session: Session = StubSession() if args.dry_run else MatlabSession()
    mqtt = MqttClient(host=args.host, port=args.port)

    bridge = Bridge(
        session=session,
        mqtt=mqtt,
        tick_hz=args.tick_hz,
        dry_run=args.dry_run,
    )

    signal.signal(signal.SIGINT, bridge.request_stop)
    signal.signal(signal.SIGTERM, bridge.request_stop)

    try:
        bridge.run()
    except Exception:  # noqa: BLE001
        logger.exception("Bridge crashed")
        bridge.shutdown()
        return 1

    bridge.shutdown()
    logger.info("Bridge stopped cleanly")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
