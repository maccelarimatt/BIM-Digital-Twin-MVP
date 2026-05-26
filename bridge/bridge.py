"""
MQTT <-> Simulink bridge for the apartment digital twin MVP.

Run with:

    # Full mode: starts MATLAB, loads apartment_electrical.slx, drives
    # the live simulation in response to MQTT commands.
    python bridge/bridge.py

    # Dry-run mode: skips MATLAB entirely. Logs what it *would* do for
    # every command received and publishes synthetic state samples on
    # the state topics. Used to validate the MQTT plumbing in isolation.
    python bridge/bridge.py --dry-run

Architecture:

    [Browser]
        |  twin/command/...
        v
    [Mosquitto] -- twin/state/... --> [Browser]
        ^
        |  (this process)
    [bridge.py]
        |  matlab_session.set_parameter / read_signal
        v
    [MATLAB engine] -- set_param / workspace read --> [Simulink]
"""

from __future__ import annotations

import argparse
import logging
import signal
import sys
import time
from typing import Any

from matlab_session import MatlabSession, Session, StubSession
from mqtt_client import MqttClient
from topic_map import (
    COMMAND_TOPICS,
    GRID_COMMAND_TARGET,
    LOAD_COMMAND_TARGETS,
    SIMULINK_ONLY_LOADS,
    StateChannel,
    asset_id_from_load_topic,
    build_state_channels,
    load_asset_register,
    parse_grid_value,
    parse_load_value,
)


logger = logging.getLogger("bridge")


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(
        description="MQTT <-> Simulink bridge for the apartment digital twin",
    )
    p.add_argument("--dry-run", action="store_true",
                   help="Skip MATLAB. Log commands and publish synthetic state.")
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


# ---------------------------------------------------------------------------
# Bridge
# ---------------------------------------------------------------------------

class Bridge:
    """Glues the MQTT client and the (real or stub) MATLAB session."""

    def __init__(self, session: Session, mqtt: MqttClient,
                 state_channels: list[StateChannel],
                 tick_hz: float, dry_run: bool):
        self.session = session
        self.mqtt = mqtt
        self.state_channels = state_channels
        self.tick_interval = 1.0 / tick_hz
        self.dry_run = dry_run
        self._stop = False

    # ------------------------------------------------------------------
    # Command handlers (invoked on the MQTT network thread)
    # ------------------------------------------------------------------
    def on_load_command(self, topic: str, payload: str) -> None:
        asset_id = asset_id_from_load_topic(topic)
        target = LOAD_COMMAND_TARGETS.get(asset_id)
        if target is None:
            # Allow Simulink-only loads through too -- they are
            # documented in COMPONENT_REFERENCE.md even if not in the
            # JSON register yet.
            target = SIMULINK_ONLY_LOADS.get(asset_id)
        if target is None:
            logger.warning("Load command for unknown asset_id %r ignored", asset_id)
            return

        value = parse_load_value(payload)
        logger.info("CMD load %s = %s -> %s", asset_id, value, target.block_path)
        try:
            self.session.set_parameter(target.block_path, value)
        except Exception:  # noqa: BLE001
            logger.exception("set_parameter failed for %s", target.block_path)
            return

        # In dry-run, echo a state message so end-to-end MQTT plumbing
        # is observable from a single mosquitto_sub session.
        if self.dry_run:
            self._publish_command_echo(asset_id, value)

    def on_grid_command(self, topic: str, payload: str) -> None:
        value = parse_grid_value(payload)
        logger.info("CMD grid = %s -> %s", value, GRID_COMMAND_TARGET.block_path)
        try:
            self.session.set_parameter(GRID_COMMAND_TARGET.block_path, value)
        except Exception:  # noqa: BLE001
            logger.exception("set_parameter failed for grid")
            return

        if self.dry_run:
            # Mirror the grid command onto the grid state topic.
            state = "grid" if value == 1 else "loadshed"
            self.mqtt.publish("twin/state/grid/state", state)

    def _publish_command_echo(self, asset_id: str, value: int) -> None:
        """Dry-run only: turn a load command into a synthetic state
        message on the corresponding circuit's source_state topic so
        the end-to-end test can observe a state-side reaction."""
        # We do not maintain a full circuit map in dry-run; publish a
        # generic ack topic that is easy to subscribe to with
        # `mosquitto_sub -t twin/state/#`.
        ack_topic = f"twin/state/load/{asset_id}/echo"
        self.mqtt.publish(ack_topic, "on" if value == 1 else "off")

    # ------------------------------------------------------------------
    # Main loop
    # ------------------------------------------------------------------
    def run(self) -> None:
        self.session.start_simulation()
        self.mqtt.connect()

        # Subscribe to command topics. Wildcards are handled inside
        # MqttClient.
        self.mqtt.subscribe(COMMAND_TOPICS["load"], self.on_load_command)
        self.mqtt.subscribe(COMMAND_TOPICS["grid"], self.on_grid_command)

        logger.info("Bridge running. Publishing state at %.1f Hz. Ctrl+C to stop.",
                    1.0 / self.tick_interval)

        next_tick = time.monotonic()
        while not self._stop:
            self._publish_state_tick()

            # Real-time pacing: schedule the next tick on a fixed
            # interval and sleep for the remainder. If we have fallen
            # behind, log it and re-baseline rather than running flat
            # out trying to catch up.
            next_tick += self.tick_interval
            slack = next_tick - time.monotonic()
            if slack > 0:
                time.sleep(slack)
            else:
                logger.warning("Tick overran by %.3f s; re-baselining", -slack)
                next_tick = time.monotonic()

    def _publish_state_tick(self) -> None:
        for ch in self.state_channels:
            value = self.session.read_signal(ch.signal_name)
            if value is None:
                continue
            self.mqtt.publish(ch.topic, value)

    # ------------------------------------------------------------------
    # Shutdown
    # ------------------------------------------------------------------
    def request_stop(self, *_: Any) -> None:
        """Signal handler for SIGINT/SIGTERM."""
        if self._stop:
            return
        logger.info("Shutdown requested")
        self._stop = True

    def shutdown(self) -> None:
        """Best-effort teardown. Safe to call even if startup failed."""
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
    state_channels = build_state_channels(register)
    logger.info("Loaded asset register %s (schema %s) with %d state channels",
                register["projectId"], register["schemaVersion"],
                len(state_channels))

    session: Session = StubSession() if args.dry_run else MatlabSession()
    mqtt = MqttClient(host=args.host, port=args.port)

    bridge = Bridge(
        session=session,
        mqtt=mqtt,
        state_channels=state_channels,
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
