# frontend/

The twin's dashboard: Vite + TypeScript (no framework), with the 3D views
built on [That Open Components](https://thatopen.com/) and Three.js.

```bash
npm run dev      # http://localhost:5173/, /api proxied to pysim/server.py on :8000
npm run build    # production bundle in dist/, served by pysim/server.py
```

## The IFC model

The browser never parses the IFC. `npm run build` converts
`../model/electronicslab.ifc` into `public/electronicslab.frag` (a
Fragments file, about 130 KB instead of 6 MB of IFC plus WASM) with
[`scripts/convert-ifc.mjs`](./scripts/convert-ifc.mjs), and ships the
matching Fragments worker, because phones on the hotspot have no internet.
`npm run dev` converts on request instead (`vite.config.ts`), so a
re-export shows up on the next reload.

## Layout

```
src/
├── main.ts, router.ts, nav.ts     page shell and hash routes
├── pages/                         overview, twin, sensing (VLC Room), room (VLC room 3D), assets, plugs
├── viewer.ts, sceneMaterials.ts   3D viewer setup and lab styling
├── stationLayer.ts, stationPanel.ts, areaLayer.ts, ifcItems.ts
│                                  workstation labels, panel, DSL Lab and VLC Room devices
├── vlcRoomInLab.ts                the VLC room placed in the lab model
├── vlcRoomDesk.ts                 the VLC room's desk, PC, UPS, monitor, socket and cables
├── powerAlerts.ts                 the VLC room power-alert banner on every page
├── telemetry.ts, plugsClient.ts, vlcClient.ts, statusSettings.ts
│                                  pollers for the server's APIs
├── assistant.ts                   help chat
└── data/                          workstation register and VLC room geometry
```
