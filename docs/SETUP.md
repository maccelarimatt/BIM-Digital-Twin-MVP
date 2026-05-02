# Setup (Windows)

## Prerequisites

Install the following before starting:

1. **Git for Windows** — https://git-scm.com/download/win
2. **Node.js 20 LTS or newer** — https://nodejs.org/
3. **Blender 4.2 or newer** with the Bonsai extension — https://www.blender.org/ (Bonsai is installed from `Edit → Preferences → Extensions` inside Blender)
4. **MATLAB R2024a or newer** with Simulink and Simscape Electrical — via your university licence
5. **Visual Studio Code** (recommended editor) — https://code.visualstudio.com/

Verify Node and Git in PowerShell:

```powershell
node --version    # should show v20.x.x or later
git --version
```

## Initial repo setup

Clone the repo from GitHub (replace `<your-username>` with your actual GitHub username):

```powershell
cd $HOME\Documents
git clone https://github.com/<your-username>/apartment-twin-mvp.git
cd apartment-twin-mvp
```

## Frontend setup

The frontend uses Vite with TypeScript and That Open Components. From the repo root:

```powershell
cd frontend
npm create vite@latest . -- --template vanilla-ts
```

When prompted, choose to ignore existing files (the `src/types/` and `src/data/` folders already contain the schema and sample data — Vite's scaffolding will not overwrite them, but confirm before proceeding).

Install runtime dependencies:

```powershell
npm install three @thatopen/components @thatopen/fragments @thatopen/ui web-ifc
npm install -D @types/three
```

Run the dev server to verify the toolchain:

```powershell
npm run dev
```

Visit the URL it prints (typically `http://localhost:5173`). You should see Vite's default page. The actual viewer code is the next thing to build.

## Model setup

Open `model/apartment.blend` in Blender (file does not exist yet — create it as the first modelling task). Use Bonsai to author the apartment as a proper IFC project, with:

- An `IfcSite` → `IfcBuilding` → `IfcBuildingStorey` → `IfcSpace` hierarchy
- Walls, doors, slabs as standard IFC entities
- Electrical assets (DB board, UPS, circuits, loads) using `IfcDistributionElement` subtypes
- A custom property set named `Pset_BidvestDigitalTwin` on each electrical asset, holding the fields defined in `frontend/src/types/assets.ts`

Export to IFC via `File → Save IFC` and place the result in `model/exports/`.

## Simulation setup

In MATLAB, open `simulation/apartment_electrical.slx` (file does not exist yet — create it as the first simulation task). Use Simscape Electrical blocks to model:

- A grid source (with the ability to be switched off to simulate loadshedding)
- A UPS with battery state-of-charge tracking
- Each circuit as a power consumer with the rated values from the asset register

Export simulation results to `simulation/output/<scenario_name>.json` matching the schema in `frontend/src/types/timeseries.ts`.

## Running the full stack

Once each layer has a working artefact (IFC export, simulation JSON, frontend viewer):

```powershell
cd frontend
npm run dev
```

The frontend is configured to load `model/exports/apartment.ifc` and `simulation/output/loadshedding_stage4.json` by default.
