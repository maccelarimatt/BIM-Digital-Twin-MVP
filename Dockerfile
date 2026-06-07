# syntax=docker/dockerfile:1
#
# Two-stage build for the apartment digital twin.
#
# Stage 1 (frontend-build): Node image runs `npm ci` + `npm run build`.
#   The build's prebuild step copies the apartment IFC and the web-ifc
#   WASM files into frontend/public/, so the final frontend/dist/ is
#   fully self-contained -- no runtime dependency on the model/ tree
#   or node_modules.
#
# Stage 2 (runtime): slim Python image runs pysim/server.py, serving
#   the prebuilt frontend/dist/ as static files on the same port as
#   the WebSocket (configured by $PORT, set by Render at runtime).

# -----------------------------------------------------------------
# Stage 1: build the frontend bundle
# -----------------------------------------------------------------
FROM node:20-alpine AS frontend-build

WORKDIR /build

# Install npm deps first so layer caching skips reinstall when only
# source files change.
COPY frontend/package.json frontend/package-lock.json* ./frontend/
RUN cd frontend && npm ci

# The prebuild step (sync-assets.mjs) reads from ../model/, so copy
# the model/ tree as well.
COPY frontend/ ./frontend/
COPY model/ ./model/

RUN cd frontend && npm run build

# -----------------------------------------------------------------
# Stage 2: Python runtime
# -----------------------------------------------------------------
FROM python:3.13-slim AS runtime

WORKDIR /app

# Install Python deps first for caching.
COPY pysim/requirements.txt ./pysim/requirements.txt
RUN pip install --no-cache-dir -r pysim/requirements.txt

# Application code + built frontend.
COPY pysim/ ./pysim/
COPY --from=frontend-build /build/frontend/dist ./frontend/dist

# Render injects $PORT at runtime; the default is harmless for local
# `docker run` testing.
ENV PORT=8000
EXPOSE 8000

# pysim/server.py reads PORT from env and binds 0.0.0.0 when it sees
# one (the containerised-deployment heuristic).
CMD ["python", "pysim/server.py"]
