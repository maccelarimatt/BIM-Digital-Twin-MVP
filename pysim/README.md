# pysim/

Static-file server for the electronics-lab digital twin.

## What lives here

- `server.py` — a small `http.server`-based HTTP server that serves
  the built frontend bundle at `frontend/dist/`, plus a `/health`
  endpoint for cloud host liveness probes. Reads `$PORT` (Render
  convention) and binds `0.0.0.0` when set; otherwise binds
  `localhost` on port 8000 for local dev.
- `requirements.txt` — currently empty. The runtime is stdlib only.

## What used to live here

Earlier revisions of this project shipped an apartment behavioural
simulator (`model.py`) alongside a WebSocket that streamed live state
to the frontend. That has been removed: the model and the domain have
shifted to the electronics lab, and there is no live simulator in
this build. All dashboard values on the frontend are placeholder data
generated in the browser (`frontend/src/data/workstations.ts`).

When real telemetry lands, the intended path is the MQTT pipeline
scaffolded under `iot/` — not a Python WebSocket in this process.

## Local usage

```powershell
python pysim/server.py
```

Serves `http://localhost:8000/`. If `frontend/dist/` exists it serves
the built bundle; otherwise it falls back to `pysim/static/` (a
minimal placeholder page).

For live dev with hot module reload, run Vite instead:

```powershell
cd frontend
npm run dev
```

Vite serves the app on `http://localhost:5173/`. `pysim/server.py` is
only needed for the production-style single-URL deployment (Render).

## Deployment

`pysim/server.py` is the `CMD` in the project `Dockerfile` and the
service declared in `render.yaml`. It serves the built frontend on
whatever port Render injects via `$PORT`. See [`../DEPLOY.md`](../DEPLOY.md).
