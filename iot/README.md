# iot/ — MQTT IoT pipeline (groundwork)

> **Status: scaffolding only.** Nothing in this folder is wired into
> the live demo yet. The hosted website continues to run on the
> `pysim/` Python behavioural simulator over WebSocket — see the
> repo root README. The skeletons here are the staging area for a
> future IoT phase.

## What this will become

Real-time telemetry from physical sensor nodes into the digital
twin, keyed by the same asset register the rest of the project uses.

```
[ ESP32 + MLX90640 thermal node ]   (and friends)
                |
                |  publish on  sensors/thermal/<sensor_id>
                v
[ Mosquitto broker (iot/broker/) ]
                |
                |  normaliser subscribes
                v
[ iot/normaliser/ ]   maps device topic -> asset id (from sample-assets.json)
                |
                |  publish on  twin/asset/<asset_id>/<measurement>
                v
        +-------+----------------+
        |                        |
[ iot/datalogger/ ]      [ frontend / pysim ]   (future)
SQLite store              consume normalised topic
```

## Why a separate normaliser?

Raw device topics are device-shaped (one sensor → one device id).
Anything downstream that cares about the apartment (frontend viewer,
datalogger, dashboards) wants asset-shaped data (which fridge? which
circuit? which room?). The normaliser is the one place that performs
that mapping, so everyone else can join straight to the asset register.

## Folder map

```
iot/
├── README.md                      this file
├── broker/
│   └── mosquitto.conf             minimal local broker config (commented)
├── normaliser/
│   ├── normaliser.py              SKELETON paho-mqtt subscriber + remapper
│   ├── topic_map.example.json     device topic -> asset id mapping
│   └── requirements.txt           paho-mqtt
├── datalogger/
│   └── datalogger.py              SKELETON normalised topic -> SQLite
├── firmware/
│   └── mlx90640_esp32/
│       └── README.md              placeholder for the ESP32 sketch
└── schema/
    └── mqtt_schema.md             topic structure + JSON payload contract
```

## Data contract

See [`schema/mqtt_schema.md`](schema/mqtt_schema.md). The `asset_id`
in every normalised payload is the same id used in
[`../frontend/src/data/sample-assets.json`](../frontend/src/data/sample-assets.json)
and on the IFC's `Pset_BidvestDigitalTwin`. Don't invent parallel ids.

## Running it (once implemented)

```powershell
# 1. broker
mosquitto -c iot/broker/mosquitto.conf -v

# 2. normaliser
pip install -r iot/normaliser/requirements.txt
python iot/normaliser/normaliser.py

# 3. datalogger
python iot/datalogger/datalogger.py
```

For now these are skeletons; running them prints a "not wired yet"
message and exits.
