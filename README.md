# Apartment Digital Twin MVP

A standalone, offline proof-of-concept digital twin of a residential apartment, built as a learning vehicle and architectural validation for a larger Bidvest Facilities Management deliverable.

## Scope

This MVP demonstrates the core data flow of a building digital twin end-to-end on a single-floor residential model:

- A BIM model of the apartment authored in Bonsai (IFC-native)
- A pre-recorded electrical simulation (loadshedding event with UPS response) generated in MATLAB Simulink
- A browser-based 3D viewer that loads the IFC model and plays back the simulation against it

Real-time sensor data, MQTT integration, and multi-site deployment are explicitly out of scope for this MVP. The architecture is designed so those can be added later without rework — see `docs/ARCHITECTURE.md`.

## Stack

| Layer          | Tool                                  | Purpose                                  |
|----------------|---------------------------------------|------------------------------------------|
| BIM model      | Blender + Bonsai                      | IFC authoring with electrical metadata   |
| Simulation     | MATLAB Simulink + Simscape Electrical | Dynamic electrical behaviour             |
| Viewer         | That Open Components (on Three.js)    | Web-based IFC viewer with BIM awareness  |
| Build tooling  | Vite + TypeScript                     | Frontend bundler and type safety         |

## Repository layout

```
apartment-twin-mvp/
├── docs/              Architecture, setup, and design decisions
├── model/             Bonsai .blend source and exported IFC/glTF
├── simulation/        Simulink models and exported time-series data
└── frontend/          Web viewer application
```

## Getting started

See `docs/SETUP.md` for full Windows setup instructions.

## Status

Early scaffolding. Asset schema and time-series format are defined; viewer and simulation pipelines are not yet implemented.

## Licence

Private. No open-source licence applies at this stage.
