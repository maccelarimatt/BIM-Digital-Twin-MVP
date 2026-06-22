"""
iot/datalogger/datalogger.py -- SKELETON, not yet wired into the demo.

Subscribes to the normaliser's output topics

    twin/asset/<asset_id>/<measurement>

and appends each reading to a persistent store. SQLite is the
default (a single readings table; per-asset / per-measurement
queries done at read time). CSV is also supported via --format=csv
for the simplest possible drop-and-grep workflow.

For now this file is intentionally a skeleton; importing it works,
running it sets up the store and exits without connecting to the
broker.
"""

from __future__ import annotations

import argparse
import csv
import logging
import os
import sqlite3
from pathlib import Path
from typing import Any

# TODO: install paho-mqtt and uncomment.
# import paho.mqtt.client as mqtt
# from paho.mqtt.client import CallbackAPIVersion

logger = logging.getLogger("datalogger")

DEFAULT_DB = Path(os.environ.get("DATALOGGER_DB", "iot_readings.sqlite"))
DEFAULT_BROKER = os.environ.get("MQTT_BROKER", "localhost")
DEFAULT_PORT = int(os.environ.get("MQTT_PORT", "1883"))
SUBSCRIBE_TOPIC = "twin/asset/+/+"


# ---------------------------------------------------------------------------
# Storage backends
# ---------------------------------------------------------------------------

def init_sqlite(path: Path) -> sqlite3.Connection:
    """Open (or create) the SQLite store with a flat readings table.

    Schema kept deliberately thin: one row per reading. The asset_id
    column is the join key into the asset register; the measurement
    column distinguishes streams from the same asset (e.g. a single
    appliance might publish both power_w and surface_temperature_c)."""
    con = sqlite3.connect(str(path))
    con.execute("""
        CREATE TABLE IF NOT EXISTS readings (
            ts          TEXT NOT NULL,
            asset_id    TEXT NOT NULL,
            measurement TEXT NOT NULL,
            value       REAL NOT NULL,
            unit        TEXT
        )
    """)
    con.execute("CREATE INDEX IF NOT EXISTS idx_asset_ts ON readings(asset_id, ts)")
    con.commit()
    return con


def insert_sqlite(con: sqlite3.Connection, envelope: dict) -> None:
    """Append one normalised reading to the SQLite store.

    TODO: validate envelope shape (asset_id str, value numeric, etc.)
    and skip + warn on malformed rows rather than letting them crash
    the long-running subscriber."""
    con.execute(
        "INSERT INTO readings (ts, asset_id, measurement, value, unit) "
        "VALUES (?, ?, ?, ?, ?)",
        (
            envelope.get("ts"),
            envelope.get("asset_id"),
            envelope.get("measurement"),
            envelope.get("value"),
            envelope.get("unit"),
        ),
    )
    con.commit()


def open_csv(path: Path) -> tuple[Any, csv.DictWriter]:
    """Open the CSV store, write the header if the file is new.

    TODO: rotate by date so a long-running process doesn't end up
    with a single multi-GB file."""
    new = not path.exists()
    f = path.open("a", newline="", encoding="utf-8")
    writer = csv.DictWriter(f, fieldnames=["ts", "asset_id", "measurement", "value", "unit"])
    if new:
        writer.writeheader()
    return f, writer


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

def main() -> int:
    p = argparse.ArgumentParser(description="Telemetry datalogger (skeleton)")
    p.add_argument("--db", type=Path, default=DEFAULT_DB,
                   help="SQLite store path (default: %(default)s)")
    p.add_argument("--broker", default=DEFAULT_BROKER)
    p.add_argument("--port", type=int, default=DEFAULT_PORT)
    p.add_argument("--format", choices=["sqlite", "csv"], default="sqlite")
    args = p.parse_args()

    logging.basicConfig(level=logging.INFO,
                        format="%(asctime)s %(levelname)-5s %(name)s: %(message)s")

    if args.format == "sqlite":
        con = init_sqlite(args.db)
        logger.info("SQLite store ready at %s", args.db)
    else:
        csv_path = args.db.with_suffix(".csv")
        _f, _writer = open_csv(csv_path)
        logger.info("CSV store ready at %s", csv_path)

    # TODO: connect to broker, subscribe SUBSCRIBE_TOPIC, on each
    # message JSON-parse the envelope and call the chosen insert_*.
    logger.info("Datalogger skeleton -- broker connection not wired in yet.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
