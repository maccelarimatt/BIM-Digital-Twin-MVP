# Model

This directory holds the BIM model of the apartment, authored in Blender with the Bonsai extension.

## Files

- `apartment.blend` — Bonsai/Blender source file (created during modelling).
- `exports/apartment.ifc` — Exported IFC file consumed by the frontend.
- `exports/apartment.glb` — Optional glTF export for lightweight viewers (not used by the current viewer pipeline).

## Authoring conventions

The model must follow these conventions for the frontend to interpret it correctly.

**Spatial hierarchy.** Use the standard IFC structure: `IfcProject` → `IfcSite` → `IfcBuilding` → `IfcBuildingStorey` → `IfcSpace`. Every electrical asset must be contained within an `IfcSpace`.

**Electrical assets.** Use the appropriate `IfcDistributionElement` subtype where one exists:

| Asset type   | IFC entity                  |
|--------------|-----------------------------|
| DB board     | `IfcElectricDistributionBoard` |
| Circuit      | `IfcElectricCircuit` (logical, not always geometric) |
| Load (light) | `IfcLightFixture`           |
| Load (other) | `IfcElectricAppliance`      |
| UPS          | `IfcElectricFlowStorageDevice` |

**Custom property set.** Attach a property set named `Pset_BidvestDigitalTwin` to every electrical asset, with fields matching the schema in `frontend/src/types/assets.ts`. At minimum this includes `id`, `rated_power_w`, `criticality`, and the relevant relationship fields (e.g. `parentCircuitId`).

The `id` field in the property set must be the same string used in the asset register JSON, since this is the join key between the IFC model and the simulation data.

## Export

Export to IFC via Bonsai's `File → Save IFC As` and place the result in `exports/`. Use IFC4 (not IFC2x3) — it has richer support for property sets and electrical entities.
