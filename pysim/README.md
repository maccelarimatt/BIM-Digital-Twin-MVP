# pysim — behavioural apartment simulator

A lightweight, pure-Python live simulator that replicates the
average-power behaviour of `simulation/apartment_electrical.slx` and
serves a browser test GUI over WebSocket. No MATLAB, no MQTT, no build
step.

The Simulink model remains the authoritative engineering reference for
the electrical system — this is the demo-grade twin that drives the
interactive frontend.

## Layout

```
pysim/
├── model.py            ApartmentModel: pure logic, no I/O
├── server.py           WebSocket + stdlib HTTP, asyncio tick loop
├── requirements.txt    websockets only
├── static/
│   └── index.html      Single-file test GUI (no framework)
└── README.md
```

## Run

```bash
pip install -r pysim/requirements.txt
python pysim/server.py
```

Then open `http://localhost:8000/` in a browser. The page loads from the
HTTP server inside `server.py` and its JavaScript connects back to
`ws://localhost:8765`. Both are bound to localhost; no auth.

Flags (all optional):

```
--ws-host    default localhost
--ws-port    default 8765
--http-host  default localhost
--http-port  default 8000
--tick-hz    default 10
```

### Why two ports?

`websockets` is a WebSocket library, not an HTTP server. Rather than
adding a second dependency (e.g. `aiohttp`) just to serve one HTML file,
`server.py` runs Python's stdlib `http.server.ThreadingHTTPServer` in a
daemon thread. Two ports, one process, one command, one stop. Opening
the GUI from a real `http://` origin avoids the brittleness of loading
`file:///` pages that talk to WebSockets.

## Wire protocol

JSON over WebSocket. The server pushes a state message every tick; the
client sends command messages whenever the user interacts.

### State (server → client)

```jsonc
{
  "type": "state",
  "sim_time_s": 1234.5,
  "time_scale": 1.0,
  "grid_on": true,
  "ups_soc_percent": 87.3,
  "circuits": {
    "circuit_lights":          {"power_w": 54.0,   "source": "grid"},
    "circuit_kitchen_power":   {"power_w": 3000.0, "source": "grid"},
    "circuit_washing_machine": {"power_w": 0.0,    "source": "grid"},
    "circuit_geyser":          {"power_w": 0.0,    "source": "grid"},
    "circuit_general_plugs":   {"power_w": 250.0,  "source": "grid"},
    "circuit_essential":       {"power_w": 150.0,  "source": "grid"}
  },
  "loads":  {"load_oven": false, "load_geyser": false, ...},
  "lights": {"main": false, "bedroom": false, "bathroom": false}
}
```

`source` is one of `grid`, `ups`, `off`.

`loads` and `lights` are echoed so the GUI can sync its toggle buttons
on connect / reconnect. The original MQTT contract didn't include them
(it only published per-circuit aggregate power); they're a small
extension here for ergonomics. A future MQTT migration could add
`twin/state/load/<id>` retained topics to recover the same affordance.

### Commands (client → server)

```jsonc
{"type": "command", "target": "grid",       "on": false}
{"type": "command", "target": "load",       "id": "load_geyser", "on": true}
{"type": "command", "target": "lights",     "id": "main",        "on": true}
{"type": "command", "target": "time_scale", "value": 60}
```

Any other shape is logged and ignored; the connection stays up.

## Model behaviour

`model.ApartmentModel` is pure Python. It exposes `set_grid`,
`set_load`, `set_lights`, `set_time_scale`, and `tick(real_dt_s)`.
Each `tick` advances simulated time by `real_dt_s × time_scale`,
updates the UPS, and returns the state dict (sans envelope).

Topology, ratings, and busbar membership are taken directly from
[`simulation/COMPONENT_REFERENCE.md`](../simulation/COMPONENT_REFERENCE.md):

- Six circuits, three on the grid busbar (kitchen power / geyser /
  washing machine) and three on the essential busbar (lights / general
  plugs / fridge).
- Loads draw rated power when on, zero when off. Lights are aggregated
  from three room groups (main 54 W, bedroom 27 W, bathroom 27 W).
- UPS capacity = 900 Wh (24 V × 37.5 A·hr). SOC tracked in Wh
  internally, exposed as percent.
- Source per circuit: `grid` when grid up, `ups` when grid down and the
  circuit is UPS-backed and SOC > 0, otherwise `off`.

## Simplifications vs the Simulink reference

This is a behavioural model. Things it does NOT do:

| Behaviour                              | Simulink                              | pysim                              |
|----------------------------------------|---------------------------------------|------------------------------------|
| AC waveform / instantaneous power      | 100 Hz oscillation, averaged at output| Always the average                 |
| Motor inrush (washing machine, fridge) | not modelled (pure resistor)          | not modelled                       |
| Thermostat cycling (geyser, fridge)    | not modelled (always-on)              | not modelled                       |
| UPS transfer delay (5–10 ms)           | not modelled                          | not modelled                       |
| UPS recharge                           | not modelled (battery starts full)    | linear at 900 W when grid up; full from empty in 1 simulated hour |
| Internal resistance / losses           | 2 Ω modelled in battery               | not modelled                       |
| Harmonics, power factor                | not modelled                          | not modelled                       |
| Protection coordination                | not modelled                          | not modelled                       |

The UPS recharge rate is a fresh assumption introduced here because the
Simulink model has no charging logic. 900 W (empty → full in one
simulated hour) is plausible for a residential inverter charger and
keeps demos snappy at high `time_scale`.

### Mid-tick UPS depletion

If the UPS depletes part-way through a tick, the drain for that tick
is clamped to the SOC remaining at the tick start — so the integrator
never goes negative — but the full essential demand is treated as drawn
for the whole tick. At 10 Hz and `time_scale = 1` this is a fractional
joule. At `time_scale = 60` it's still under a second of energy. Live
with it; do not bother sub-stepping.

## Hacking on this

`model.py` has no I/O and is trivially unit-testable. If you want to
verify a scenario without spinning up the server, instantiate
`ApartmentModel`, call setters, call `tick()` repeatedly with whatever
`real_dt_s` you like, and read the returned dict.

```python
from model import ApartmentModel
m = ApartmentModel()
m.set_grid(False)
m.set_time_scale(60)
for _ in range(120):       # 120 ticks × 1 s × 60 = 2 sim hours
    state = m.tick(1.0)
print(state["ups_soc_percent"], state["circuits"]["circuit_essential"])
```
