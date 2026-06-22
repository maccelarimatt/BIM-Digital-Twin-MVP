"""
iot/normaliser/normaliser.py -- SKELETON, not yet wired into the demo.

Subscribes to raw device MQTT topics on a local Mosquitto broker,
maps each (device topic, device id) to the corresponding asset id
from the digital-twin register, and republishes a normalised JSON
payload on:

    twin/asset/<asset_id>/<measurement>

Both the asset id and the field naming come from the canonical asset
register at ../../frontend/src/data/sample-assets.json -- see
../schema/mqtt_schema.md for the on-the-wire contract.

Run (once implemented):
    pip install -r requirements.txt
    python normaliser.py

For now this file is intentionally a skeleton; importing it works,
running it prints a banner and exits without connecting.
"""

from __future__ import annotations

import json
import logging
import os
from pathlib import Path
from typing import Any

# TODO: install paho-mqtt and uncomment.
# import paho.mqtt.client as mqtt
# from paho.mqtt.client import CallbackAPIVersion

logger = logging.getLogger("normaliser")

DEFAULT_BROKER = os.environ.get("MQTT_BROKER", "localhost")
DEFAULT_PORT = int(os.environ.get("MQTT_PORT", "1883"))
TOPIC_MAP_PATH = Path(__file__).resolve().parent / "topic_map.example.json"


# ---------------------------------------------------------------------------
# Topic map I/O
# ---------------------------------------------------------------------------

def load_topic_map(path: Path = TOPIC_MAP_PATH) -> dict:
    """Read the device-topic -> asset-id mapping. The on-disk JSON is
    expected to follow the shape demonstrated in
    topic_map.example.json (`devices: [...]`)."""
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


# ---------------------------------------------------------------------------
# Normalisation
# ---------------------------------------------------------------------------

def normalise(device_topic: str, payload: bytes, mapping: dict) -> dict | None:
    """Translate a raw device message into a normalised envelope keyed
    by asset id, or return None if the topic is not in the map.

    The expected envelope shape is documented in
    ../schema/mqtt_schema.md:

        {
          "ts":          "2026-06-22T08:14:00Z",
          "asset_id":    "load_fridge",
          "measurement": "surface_temperature_c",
          "value":       4.2,
          "unit":        "degC"
        }

    TODO:
      - support wildcard match on device_topic
      - parse payload (JSON or scalar) into a numeric value + unit
      - stamp ts at normalisation time (broker-side, not device-side,
        unless the device reliably has NTP)
      - tolerate malformed payloads with a warning, not a crash
    """
    _ = device_topic, payload, mapping  # silence unused warnings
    return None


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

def main() -> int:
    logging.basicConfig(level=logging.INFO,
                        format="%(asctime)s %(levelname)-5s %(name)s: %(message)s")
    mapping = load_topic_map()
    device_count = len(mapping.get("devices", []))
    logger.info("Loaded topic map with %d device entries", device_count)

    # TODO: connect to broker, subscribe to every entry's device_topic,
    # dispatch each message through normalise(), republish on
    # twin/asset/<asset_id>/<measurement>.
    logger.info("Normaliser skeleton -- broker connection not wired in yet.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
