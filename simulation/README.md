# Simulation

This directory holds the Simulink electrical simulation and its exported time-series outputs.

## Files

- `apartment_electrical.slx` — Simulink model (created during simulation development).
- `output/` — JSON time-series files exported from simulation runs, one per scenario.

## Modelling conventions

The Simulink model should be built using Simscape Electrical blocks. The structure that mirrors the asset register cleanly is:

- A controllable grid source representing the Eskom supply, with a switch that can be opened to simulate loadshedding.
- A UPS subsystem with battery state-of-charge tracking and an automatic transfer switch on the essential circuit.
- A subsystem per circuit, with each load modelled as a constant-power consumer (or a more detailed model where useful — e.g. compressor cycles for the fridge).
- A scenario driver (a MATLAB script or Stateflow chart) that toggles the grid source and individual loads according to a defined timeline.

## Export format

Each simulation run must produce a JSON file matching the schema in `frontend/src/types/timeseries.ts`. The recommended workflow:

1. Run the simulation in Simulink with `To Workspace` blocks logging each channel to a `timeseries` object in MATLAB.
2. Use a small MATLAB script (to be written) to assemble those into the `TimeSeriesDataset` JSON structure.
3. Save to `output/<scenario_name>.json`.

The `assetId` field on each channel must match an `id` in the asset register, otherwise the frontend will not know where to display the value.

## Scenarios

Initial scenarios to model:

- `loadshedding_stage4.json` — A full 2.5-hour Stage 4 event with realistic UPS discharge and grid restoration.
- `normal_evening.json` — A typical evening operation profile with no events, useful as a baseline.
- `geyser_cycle.json` — A 24-hour profile showing geyser thermostat cycling, useful for energy consumption analysis.

The sample file at `frontend/src/data/sample-timeseries.json` is a hand-authored placeholder showing the schema and a brief loadshedding transition.
