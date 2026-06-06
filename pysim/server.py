"""
WebSocket server + static-file HTTP server + tick loop for the
behavioural apartment simulator.

Run:

    python pysim/server.py

Then open http://localhost:8000/ in a browser. The page loads from the
HTTP server in this process, and its JS connects back to the WebSocket
on ws://localhost:8765 -- both bound to localhost, no auth.

Layered like this:

    [Browser]
        |  HTTP (static)           ws://localhost:8765  (state + commands)
        v                          ^                |
    http.server in thread          |                v
    serves pysim/static/           websockets handler + tick loop
                                        |
                                        v
                                  ApartmentModel (model.py)

A tick fires every 1/tick_hz real seconds; the model advances by
real_dt * time_scale simulated seconds and the resulting state is
broadcast to every connected client. Commands flow the other way and
are applied to the model immediately.
"""

from __future__ import annotations

import argparse
import asyncio
import functools
import json
import logging
import signal
import sys
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import websockets

from model import ApartmentModel


logger = logging.getLogger("pysim")

# Defaults; CLI flags can override.
DEFAULT_WS_HOST = "localhost"
DEFAULT_WS_PORT = 8765
DEFAULT_HTTP_HOST = "localhost"
DEFAULT_HTTP_PORT = 8000
DEFAULT_TICK_HZ = 10.0

STATIC_DIR = Path(__file__).resolve().parent / "static"


# ---------------------------------------------------------------------------
# Static HTTP server (stdlib, runs in a daemon thread)
# ---------------------------------------------------------------------------

def _quiet_log(self, fmt, *args):
    """Suppress the per-request HTTP log line -- it spams stdout at the
    page-load rate and obscures the tick loop's output."""
    return


def start_static_server(host: str, port: int) -> None:
    """Spin up a ThreadingHTTPServer in a daemon thread that serves
    `pysim/static/`. Daemon means it dies with the process; no need for
    explicit shutdown coordination."""
    if not STATIC_DIR.is_dir():
        logger.error("Static dir %s missing -- GUI will 404", STATIC_DIR)
    handler = functools.partial(SimpleHTTPRequestHandler, directory=str(STATIC_DIR))
    handler.log_message = _quiet_log  # type: ignore[assignment]
    httpd = ThreadingHTTPServer((host, port), handler)
    thread = threading.Thread(
        target=httpd.serve_forever, name="static-http", daemon=True
    )
    thread.start()
    logger.info("Static GUI served at http://%s:%d/", host, port)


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
            # websockets.broadcast is fire-and-forget: no backpressure,
            # no per-client awaits. Fine for ~10 Hz state and a handful
            # of clients on localhost.
            websockets.broadcast(clients, payload)

        # Drift-free pacing: schedule the next tick on a fixed grid and
        # sleep for the remainder. If something blocked us past the
        # deadline, log it and re-baseline.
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
    p.add_argument("--ws-host", default=DEFAULT_WS_HOST)
    p.add_argument("--ws-port", type=int, default=DEFAULT_WS_PORT)
    p.add_argument("--http-host", default=DEFAULT_HTTP_HOST)
    p.add_argument("--http-port", type=int, default=DEFAULT_HTTP_PORT)
    p.add_argument("--tick-hz", type=float, default=DEFAULT_TICK_HZ)
    return p.parse_args(argv)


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

    start_static_server(args.http_host, args.http_port)

    bound = functools.partial(handler, model=model, clients=clients)
    server = await websockets.serve(bound, args.ws_host, args.ws_port)
    logger.info("WebSocket accepting at ws://%s:%d/", args.ws_host, args.ws_port)
    logger.info("Open http://%s:%d/ to use the test GUI.",
                args.http_host, args.http_port)

    # Trip the shutdown event from SIGINT/SIGTERM on the event loop.
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop.set)
        except NotImplementedError:
            # Windows: add_signal_handler is unsupported for SIGTERM.
            # SIGINT still raises KeyboardInterrupt, which asyncio.run
            # will surface.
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
