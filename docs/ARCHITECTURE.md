# Architecture

## Overview

The full target architecture (for a commercial Bidvest FM deployment) is a four-layer system:

1. **BIM model** — Bonsai (or Revit) authoring the building with electrical assets and structured metadata, exported to IFC.
2. **Simulation engine** — MATLAB Simulink with Simscape Electrical, modelling dynamic electrical behaviour (UPS transfer, loadshedding response, load flow).
3. **Data exchange** — An MQTT broker (Mosquitto) decoupling the simulation and live sensor data from the visualisation.
4. **Visualisation / digital twin platform** — A web-based viewer (That Open Components on Three.js) presenting the model with live or simulated state overlaid.

## MVP simplifications

For the apartment MVP, the architecture is collapsed to the minimum that demonstrates the concept end-to-end while remaining a clean subset of the full design:

- **No MQTT broker.** The simulation is run once in Simulink, and its output is exported as a JSON time-series file (`simulation/output/`) which the frontend plays back.
- **No live sensors.** All electrical state is simulated.
- **Single building, single zone.** One apartment, one DB board, one UPS, a small set of circuits and loads.
- **Pre-recorded scenarios.** Specific events (e.g. "Stage 4 loadshedding at 18:00") are simulated as discrete files rather than generated on the fly.

## Migration path to the production architecture

The design is deliberate about which interfaces are stable and which are MVP-only:

| Component       | MVP                              | Production                     | Migration impact            |
|-----------------|----------------------------------|--------------------------------|-----------------------------|
| Asset register  | IFC + JSON metadata              | IFC + JSON metadata            | None — same schema          |
| Simulation      | Simulink → JSON file             | Simulink → MQTT topics         | Swap data source in frontend |
| Frontend viewer | That Open Components             | That Open Components           | None                        |
| Real sensors    | Not present                      | Modbus/BACnet → MQTT bridge    | Add new MQTT subscribers    |

The asset schema and the time-series channel structure are the load-bearing interfaces. As long as those stay stable, every other layer can be swapped without disturbing the rest.

## Data flow (MVP)

```
Bonsai (.blend) ──[export]──> IFC ──[convert]──> Fragments ──┐
                                                              │
                                                              ▼
Simulink (.slx) ──[run]──> time-series JSON  ──────────> Frontend
                                                          (viewer)
```

## Decisions log

Significant decisions are recorded in `docs/decisions/` as short markdown files. The first of these explains the tooling choices made for the MVP.
