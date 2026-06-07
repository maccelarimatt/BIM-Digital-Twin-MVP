# Deploying the apartment digital twin to Render

The repo is set up to deploy as a single Docker web service on
[Render](https://render.com/)'s free tier. One URL hosts both the
static frontend and the WebSocket simulator.

## What's wired in

| File | Purpose |
|---|---|
| `Dockerfile` | Two-stage build: Node builds `frontend/dist/`, Python image runs `pysim/server.py`. |
| `.dockerignore` | Keeps the build context small (excludes `node_modules`, `bridge/`, `simulation/`, etc.). |
| `render.yaml` | Render Blueprint: declares the web service (Docker env, free plan, `/health` check). |
| `pysim/server.py` | Reads `$PORT` and binds `0.0.0.0` when it's set; serves `frontend/dist/` over HTTP and `/ws` for the WebSocket. |
| `frontend/scripts/sync-assets.mjs` | `npm run prebuild` step that copies `model/apartment.ifc` and `node_modules/web-ifc/*.wasm` into `frontend/public/` so they bundle. |

## First-time setup

1. **Push to GitHub.** Render builds from a connected repo.
   ```powershell
   git add .
   git commit -m "Add Render deploy config"
   git push
   ```
2. **Sign up at <https://render.com/>** (no credit card required for the free tier).
3. In Render's dashboard, click **New + → Blueprint**.
4. Connect your GitHub account and pick this repo.
5. Render reads `render.yaml`, shows you the planned service
   (`apartment-twin`, Docker, free plan, Frankfurt). Click **Apply**.
6. First build takes ~5-8 minutes (npm + pip + frontend bundle). Watch
   the build logs in the dashboard. When it goes green, you get a URL
   like `https://apartment-twin.onrender.com/` — that's the link to share.

## What to expect at runtime

- **Cold starts.** The free plan spins the container down after ~15 min
  of zero traffic. The next viewer pays ~30 s before the page loads
  while the container wakes. Subsequent viewers are immediate.
- **Shared state.** One Python process = one apartment. All viewers see
  the same simulator. If A toggles the geyser, B sees it change too.
- **No auth.** Anyone with the link can drive the controls. For a few
  trusted viewers this is fine; for wider sharing, put basic auth in
  front (Cloudflare Access can do this for free if you proxy through
  your domain).

## Deploying updates

`autoDeploy: true` is on in `render.yaml`, so every push to the
configured branch triggers a rebuild. To deploy a change:

```powershell
git add ...; git commit -m "..."
git push
```

Build progress shows in the Render dashboard.

## Pointing your own domain at it (optional)

If you want `twin.yourdomain.com` instead of `apartment-twin.onrender.com`:

1. In Render, open the service → **Settings → Custom Domains** → add
   your subdomain. Render gives you a CNAME target.
2. In Cloudflare DNS, add a `CNAME` record pointing your subdomain at
   that target. Set Proxy status to **Proxied** (orange cloud) to get
   Cloudflare's edge + cert.
3. Render auto-provisions a TLS cert via Let's Encrypt; usually live
   within a minute.

WebSockets pass through Cloudflare's proxy fine — no extra config needed.

## Local sanity check before pushing

To prove the prod build works on your machine before sending it to
Render:

```powershell
# 1. Build the frontend bundle (runs prebuild copy + tsc + vite build)
cd frontend
npm run build
cd ..

# 2. Run the unified server pointing at the built bundle
python pysim/server.py --port 8080

# 3. In a browser, open http://localhost:8080/ -- you should see the
#    full viewer with live state, exactly as it'll behave on Render.
```

If that works locally, Render will work too.

## Build with Docker locally (optional, mirrors Render exactly)

If you want to test the actual Docker build path that Render runs:

```powershell
docker build -t apartment-twin .
docker run --rm -p 8080:8000 apartment-twin
# browse http://localhost:8080/
```

## Troubleshooting

- **Build fails at `npm ci`**: stale `package-lock.json`. Run
  `npm install` locally, commit the updated lockfile, push.
- **Build fails at sync-assets**: the `model/apartment.ifc` file is
  missing from the repo. Make sure it's committed (not in `.gitignore`).
- **Page loads but WebSocket fails**: check the browser console. The
  most common cause is mixed content — Render serves over HTTPS, so
  the WS URL must be `wss://`. The frontend handles this automatically
  (`main.ts` picks `wss` when `location.protocol === "https:"`).
- **`/health` returns 502** during boot: the container is still
  starting. Render's health check retries until it succeeds.
