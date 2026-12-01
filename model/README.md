# Model

The electronics lab's BIM model, authored in Blender with the Bonsai
extension.

- `electronicslab.blend`: the Bonsai/Blender source.
- `electronicslab.ifc`: the IFC the dashboard is built from. The frontend
  build converts it into `frontend/public/electronicslab.frag`
  (`frontend/scripts/sync-assets.mjs`), so re-export it here after editing.
  It carries a change the `.blend` does not have yet: the north-east
  pocket's east wall moved 3.74 m east (see the main README).
- `objects/`: furniture and instrument models (workbench, enclosure,
  oscilloscope, multimeter, power supply, waveform generator) for the
  Blender scene.

Workstations are found in the IFC by name (see `frontend/src/ifcItems.ts`
and `frontend/src/stationLayer.ts`); export IFC4 from Bonsai's
`File → Save IFC As`.
