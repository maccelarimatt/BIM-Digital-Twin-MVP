# MQTT schema (iot pipeline)

> Status: **groundwork**. The hosted demo still runs on the `pysim/`
> WebSocket path; nothing in this folder is wired in yet. This
> document defines the data contract that the skeletons in `iot/`
> will fulfil.

## Topic layers

There are two layers of topics:

```
sensor device --publishes-->  sensors/<sensor_type>/<sensor_id>
                                       |
                              normaliser subscribes,
                              looks up topic_map.json,
                              republishes:
                                       |
                                       v
                              twin/asset/<asset_id>/<measurement>
                                       |
                              datalogger + (future) frontend / pysim subscribe
```

- **Raw device topics** mirror the device's wiring — one sensor,
  one device id, one topic per measurement stream. The normaliser is
  the only place that knows anything about asset semantics at this
  layer.
- **Normalised topics** are keyed by the asset register's `id`. Any
  consumer that knows the register can join straight to mesh,
  geometry, parent circuit, room, etc.

## Asset id — the join key

All normalised topics use the `id` field from
[`../../frontend/src/data/sample-assets.json`](../../frontend/src/data/sample-assets.json).
For example: `load_fridge`, `load_geyser`, `load_light_main_1`,
`ups_main`, `db_main`.

The same id is what `Pset_BidvestDigitalTwin.id` carries on each
electrical IFC element, and what the pysim WebSocket uses in the
`loads` map of its state messages. Keeping a single canonical id
across BIM, simulator, and IoT is the whole point.

## JSON payload (normalised)

Every message on `twin/asset/<asset_id>/<measurement>` is a single
JSON object:

```jsonc
{
  "ts":          "2026-06-22T08:14:00Z",   // ISO 8601, UTC
  "asset_id":    "load_fridge",            // matches register id
  "measurement": "surface_temperature_c",  // see Measurement names below
  "value":       4.2,                      // numeric scalar
  "unit":        "degC"                    // see Units below
}
```

- `ts` is normaliser-stamped, not device-stamped, unless the device
  reliably has NTP. A single clock source avoids skew bugs across
  heterogeneous hardware.
- `value` is always numeric. Categorical signals (`grid` / `ups` /
  `off`) belong on a separate topic if needed; do not stuff enums
  into `value`.
- `asset_id` is duplicated in the topic and the payload deliberately
  — it lets consumers parse either, and keeps logs self-describing.

## Measurement names (initial set)

| measurement              | unit       | typical source                          |
|--------------------------|------------|-----------------------------------------|
| `surface_temperature_c`  | `degC`     | MLX90640 hot-spot or area mean          |
| `power_w`                | `W`        | CT clamp on a circuit; per-circuit logs |
| `current_a`              | `A`        | Same, when only current is available    |
| `voltage_v`              | `V`        | Mains monitor                           |
| `soc_percent`            | `percent`  | UPS state-of-charge                     |
| `humidity_percent`       | `percent`  | Room sensor                             |

This list is the starting point; extend as new sensors come online.
The normaliser is the only thing that should mint new measurement
names — raw device topics can be whatever the device produces.

## Raw device topics — suggested convention

```
sensors/<sensor_type>/<sensor_id>
```

Examples:

- `sensors/thermal/fridge_01`  — MLX90640 on the fridge top
- `sensors/power/db_main`      — CT clamp at the DB
- `sensors/ups/main`           — Modbus poll of the UPS

The normaliser's `topic_map.json` translates each raw topic to an
`(asset_id, measurement)` pair. See
[`../normaliser/topic_map.example.json`](../normaliser/topic_map.example.json)
for the live example.

## Future extensions (out of scope for the skeleton)

- **Retained** state topics (e.g. last known temperature) so a fresh
  subscriber sees the latest value without waiting for the next tick.
- **Last Will and Testament** on each device so the broker tells
  subscribers when a sensor drops off.
- **TLS + per-device credentials** before the broker is ever exposed
  on anything other than loopback.
