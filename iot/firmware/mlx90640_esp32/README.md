# ESP32 + MLX90640 thermal sensor node

Placeholder for the ESP32 firmware that drives an MLX90640 24×32
thermal-array sensor and publishes readings over MQTT to the broker
in `iot/broker/`.

## TODO (firmware)

- Arduino / PlatformIO sketch under this folder (`src/main.cpp` or
  `main.ino`).
- Wi-Fi credentials via a config / secrets file kept out of version
  control.
- MQTT publish on `sensors/thermal/<sensor_id>` matching the JSON
  payload described in [`../../schema/mqtt_schema.md`](../../schema/mqtt_schema.md).
- On startup, publish a small device-info message so the normaliser
  can verify a matching `topic_map.json` entry exists for this device.
- Power management for battery operation (sleep between reads).

## Hardware

- ESP32 dev board (any with Wi-Fi).
- MLX90640 breakout — Adafruit, Pimoroni, or similar — over I2C.
- 3.3 V supply.

## Why this lives alongside the rest of `iot/`

The firmware is one end of the same data contract as
`iot/normaliser/` and `iot/datalogger/`. Keeping the sketch in the
repo (rather than in a separate firmware repo) means anyone reading
the schema doc can jump straight to the producer of those bytes.
