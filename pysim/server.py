"""
Unified HTTP + WebSocket server for the apartment digital twin.

Runs on a single port. HTTP serves the static frontend; WebSocket
handshakes on path `/ws` upgrade to the live state stream.

    [Browser]
        |  GET /                         -> index.html etc.
        |  GET /apartment.ifc, /*.wasm   -> assets
        |  WS  /ws                       -> JSON state stream + commands
        v
    [pysim/server.py]
        |
        v
    ApartmentModel (model.py)

Defaults (dev): port 8000, binds localhost, serves `frontend/dist/` if
it exists else `pysim/static/` (the original test GUI).

Production (Fly.io): set PORT env var; the server binds 0.0.0.0 and
expects `frontend/dist/` to be present.

Single port is required for one-URL hosting (Fly.io, Render, etc.) and
makes the proxy story behind Cloudflare / nginx / etc. trivial.
"""

from __future__ import annotations

import argparse
import asyncio
import functools
import json
import logging
import mimetypes
import os
import signal
import sys
from http import HTTPStatus
from pathlib import Path

import websockets
from websockets.asyncio.server import serve
from websockets.datastructures import Headers
from websockets.http11 import Response

from model import ApartmentModel


logger = logging.getLogger("pysim")

# ---------------------------------------------------------------------------
# Defaults
# ---------------------------------------------------------------------------

DEFAULT_PORT = 8000
DEFAULT_TICK_HZ = 10.0
WS_PATH = "/ws"

# Static-file search order. First existing dir wins. The repo root is
# the parent of pysim/. `frontend/dist/` is what `npm run build`
# produces; `pysim/static/` is the legacy in-tree test GUI kept as a
# fallback (handy if you fire up the server without building the
# frontend).
_REPO_ROOT = Path(__file__).resolve().parent.parent
STATIC_CANDIDATES = (
    _REPO_ROOT / "frontend" / "dist",
    _REPO_ROOT / "pysim" / "static",
)

# Common MIME types Python's mimetypes module gets wrong or doesn't know.
_MIME_OVERRIDES = {
    ".wasm": "application/wasm",
    ".mjs":  "text/javascript",
    ".ifc":  "application/octet-stream",
}


# ---------------------------------------------------------------------------
# Static file response
# ---------------------------------------------------------------------------

def _resolve_static(static_dir: Path, path: str) -> Path | None:
    """Map a URL path to a file inside `static_dir`. Returns None if the
    path escapes the directory (path-traversal protection) or the file
    does not exist."""
    rel = path.lstrip("/")
    if rel == "" or rel.endswith("/"):
        rel += "index.html"
    candidate = (static_dir / rel).resolve()
    try:
        candidate.relative_to(static_dir.resolve())
    except ValueError:
        return None
    if candidate.is_file():
        return candidate
    return None


def _http_response(status: HTTPStatus, body: bytes,
                   content_type: str = "text/plain") -> Response:
    headers = Headers([
        ("Content-Type", content_type),
        ("Content-Length", str(len(body))),
        # Demo deployment: never cache so an IFC re-export shows up
        # immediately. Trade-off: every reload re-fetches the bundle.
        ("Cache-Control", "no-store"),
    ])
    return Response(
        status_code=status.value,
        reason_phrase=status.phrase,
        headers=headers,
        body=body,
    )


def _serve_file(file_path: Path) -> Response:
    body = file_path.read_bytes()
    suffix = file_path.suffix.lower()
    mime = _MIME_OVERRIDES.get(suffix)
    if mime is None:
        mime, _ = mimetypes.guess_type(str(file_path))
    return _http_response(HTTPStatus.OK, body, mime or "application/octet-stream")


def make_process_request(static_dir: Path):
    """Build the `process_request` callback that `websockets.serve`
    invokes for every incoming request. Returning None lets the
    WebSocket upgrade proceed (only on `/ws`); returning a Response
    short-circuits the connection with an HTTP reply."""

    async def process_request(connection, request):
        # Strip query string before path matching.
        path = request.path.split("?", 1)[0]

        # WebSocket handshake passes through on the dedicated path.
        if path == WS_PATH:
            return None

        # Tiny health endpoint for Fly.io / uptime checks.
        if path == "/health":
            return _http_response(HTTPStatus.OK, b"ok\n")

        # All other paths are static-file lookups.
        file_path = _resolve_static(static_dir, path)
        if file_path is None:
            # SPA fallback: if the path looks like a route (no extension)
            # and we have an index.html, return that. Lets the user
            # refresh on a deep link without 404ing.
            index = _resolve_static(static_dir, "/index.html")
            if "." not in path.rsplit("/", 1)[-1] and index is not None:
                return _serve_file(index)
            return _http_response(HTTPStatus.NOT_FOUND, b"404 not found\n")

        return _serve_file(file_path)

    return process_request


# ---------------------------------------------------------------------------
# Command dispatch
# ---------------------------------------------------------------------------

def apply_command(model: ApartmentModel, msg: dict) -> None:
    """Validate and apply one command message. Anything malformed is
    logged at WARNING and discarded; the connection stays up so a buggy
    client does not lose its state stream."""
    if not isinstance(msg, dict):
        logger.warning("Command rejected: not an object")
        return
    if msg.get("type") != "command":
        logger.warning("Command rejected: type=%r", msg.get("type"))
        return

    target = msg.get("target")
    if target == "grid":
        on = msg.get("on")
        if not isinstance(on, bool):
            logger.warning("grid: 'on' must be bool, got %r", on)
            return
        model.set_grid(on)
        logger.info("CMD grid -> %s", on)

    elif target == "load":
        load_id = msg.get("id")
        on = msg.get("on")
        if not (isinstance(load_id, str) and isinstance(on, bool)):
            logger.warning("load: need id (str) + on (bool); got %r", msg)
            return
        if not model.set_load(load_id, on):
            logger.warning("load: unknown id %r ignored", load_id)
            return
        logger.info("CMD load %s -> %s", load_id, on)

    elif target == "lights":
        room = msg.get("id")
        on = msg.get("on")
        if not (isinstance(room, str) and isinstance(on, bool)):
            logger.warning("lights: need id (str) + on (bool); got %r", msg)
            return
        if not model.set_lights(room, on):
            logger.warning("lights: unknown room %r ignored", room)
            return
        logger.info("CMD lights %s -> %s", room, on)

    elif target == "time_scale":
        value = msg.get("value")
        if not model.set_time_scale(value):
            logger.warning("time_scale: invalid value %r ignored", value)
            return
        logger.info("CMD time_scale -> %s", model.time_scale)

    else:
        logger.warning("Command rejected: unknown target %r", target)


# ---------------------------------------------------------------------------
# WebSocket handler + tick loop
# ---------------------------------------------------------------------------

async def handler(websocket, model: ApartmentModel, clients: set) -> None:
    """One coroutine per connected client. Just receives commands; state
    is pushed by the tick loop using websockets.broadcast()."""
    clients.add(websocket)
    peer = websocket.remote_address
    logger.info("Client connected: %s (now %d)", peer, len(clients))
    try:
        async for raw in websocket:
            try:
                msg = json.loads(raw)
            except json.JSONDecodeError as exc:
                logger.warning("Bad JSON from %s: %s", peer, exc)
                continue
            apply_command(model, msg)
    except websockets.exceptions.ConnectionClosed:
        pass
    finally:
        clients.discard(websocket)
        logger.info("Client disconnected: %s (now %d)", peer, len(clients))


async def tick_loop(model: ApartmentModel, clients: set, tick_hz: float) -> None:
    """Drive the model at a fixed real-time rate and broadcast each
    state snapshot to all connected clients."""
    interval = 1.0 / tick_hz
    logger.info("Tick loop running at %.1f Hz (%.3f s interval)", tick_hz, interval)
    next_t = asyncio.get_running_loop().time()
    while True:
        state = model.tick(interval)
        if clients:
            envelope = {"type": "state", **state}
            payload = json.dumps(envelope, separators=(",", ":"))
            websockets.broadcast(clients, payload)

        next_t += interval
        slack = next_t - asyncio.get_running_loop().time()
        if slack > 0:
            await asyncio.sleep(slack)
        else:
            logger.warning("Tick overran by %.3f s; re-baselining", -slack)
            next_t = asyncio.get_running_loop().time()


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Apartment behavioural simulator")
    # PORT env var (Fly.io / Render convention) takes precedence over
    # the default; --port overrides both.
    env_port = os.environ.get("PORT")
    default_port = int(env_port) if env_port else DEFAULT_PORT
    # When PORT is set we assume containerised deployment and bind all
    # interfaces; otherwise localhost only.
    default_host = "0.0.0.0" if env_port else "localhost"

    p.add_argument("--host", default=default_host)
    p.add_argument("--port", type=int, default=default_port)
    p.add_argument("--tick-hz", type=float, default=DEFAULT_TICK_HZ)
    p.add_argument("--static-dir", default=None,
                   help="Override the static-file directory. Defaults to "
                        "frontend/dist/ if present, else pysim/static/.")
    return p.parse_args(argv)


def resolve_static_dir(override: str | None) -> Path:
    if override:
        return Path(override).resolve()
    for candidate in STATIC_CANDIDATES:
        if candidate.is_dir():
            return candidate
    # Fall back to the first candidate even if it doesn't exist; the
    # 404 handler will report on a per-request basis.
    return STATIC_CANDIDATES[0]


def configure_logging() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s.%(msecs)03d %(levelname)-5s %(name)s: %(message)s",
        datefmt="%H:%M:%S",
        stream=sys.stdout,
    )


async def amain(args: argparse.Namespace) -> int:
    model = ApartmentModel()
    clients: set = set()

    static_dir = resolve_static_dir(args.static_dir)
    if not static_dir.is_dir():
        logger.warning(
            "Static dir %s missing -- HTTP requests will 404 until you "
            "build the frontend (`cd frontend && npm run build`).",
            static_dir,
        )

    process_request = make_process_request(static_dir)
    bound_handler = functools.partial(handler, model=model, clients=clients)

    server = await serve(
        bound_handler,
        host=args.host,
        port=args.port,
        process_request=process_request,
    )
    logger.info("Server listening on http://%s:%d/ (WS on %s)",
                args.host, args.port, WS_PATH)
    logger.info("Serving static from %s", static_dir)

    # Trip the shutdown event from SIGINT/SIGTERM on the event loop.
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop.set)
        except NotImplementedError:
            # Windows: add_signal_handler is unsupported for SIGTERM.
            pass

    tick_task = asyncio.create_task(tick_loop(model, clients, args.tick_hz))
    try:
        await stop.wait()
    finally:
        logger.info("Shutting down")
        tick_task.cancel()
        server.close()
        try:
            await server.wait_closed()
        except Exception:  # noqa: BLE001
            pass
    return 0


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    configure_logging()
    try:
        return asyncio.run(amain(args))
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
