"""
Static-file server for the electronics-lab digital twin frontend.

Serves the built frontend bundle at frontend/dist/ over HTTP, plus a
tiny /health endpoint so cloud hosts (Render etc.) can probe liveness.

There is no live simulator in this build. All values on the demo
dashboard are placeholder data generated in the browser -- see
frontend/src/data/workstations.ts. The earlier apartment behavioural
simulator (pysim/model.py, WebSocket tick loop) was removed; when
real telemetry lands it will come through the MQTT pipeline
scaffolded under iot/, not through this process.

Usage:
    python pysim/server.py              # dev, port 8000, localhost
    PORT=8080 python pysim/server.py    # cloud host, binds 0.0.0.0
"""

from __future__ import annotations

import argparse
import functools
import http.server
import logging
import mimetypes
import os
import socketserver
import sys
from pathlib import Path


logger = logging.getLogger("pysim")

DEFAULT_PORT = 8000

_REPO_ROOT = Path(__file__).resolve().parent.parent
STATIC_CANDIDATES = (
    _REPO_ROOT / "frontend" / "dist",
    _REPO_ROOT / "pysim" / "static",
)

# Python's mimetypes module needs a nudge for these.
_MIME_OVERRIDES = {
    ".wasm": "application/wasm",
    ".mjs":  "text/javascript",
    ".ifc":  "application/octet-stream",
}
for suffix, mtype in _MIME_OVERRIDES.items():
    mimetypes.add_type(mtype, suffix)


# ---------------------------------------------------------------------------
# Request handler
# ---------------------------------------------------------------------------

class Handler(http.server.SimpleHTTPRequestHandler):
    """SimpleHTTPRequestHandler with:
      - `/health` -> 200 "ok\n" (cloud health check)
      - deep-link SPA fallback: unknown paths without a file extension
        serve `index.html` so client-side hash routing still works on
        a hard refresh.
      - no-store cache headers so an IFC re-export is reflected on the
        next reload (dev friendliness -- CDN can override in prod).
    """

    server_version = "twin-static/1.0"

    def log_message(self, format: str, *args) -> None:  # noqa: A002
        # Route Python's logging pipeline through our logger.
        logger.info("%s - %s", self.address_string(), format % args)

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0]

        # /health -- tiny liveness probe.
        if path == "/health":
            body = b"ok\n"
            self.send_response(http.HTTPStatus.OK)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        # SPA fallback: for extensionless deep links (e.g. /assets or
        # /twin), serve index.html so client-side routing takes over.
        # Anything with a file extension goes through SimpleHTTPRequestHandler
        # unchanged so 404s are honest.
        translated = self.translate_path(self.path)
        if (not Path(translated).is_file()
                and "." not in path.rsplit("/", 1)[-1]):
            self.path = "/index.html"

        super().do_GET()


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

def resolve_static_dir(override: str | None) -> Path:
    if override:
        return Path(override).resolve()
    for candidate in STATIC_CANDIDATES:
        if candidate.is_dir():
            return candidate
    return STATIC_CANDIDATES[0]


def configure_logging() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s.%(msecs)03d %(levelname)-5s %(name)s: %(message)s",
        datefmt="%H:%M:%S",
        stream=sys.stdout,
    )


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    env_port = os.environ.get("PORT")
    default_port = int(env_port) if env_port else DEFAULT_PORT
    default_host = "0.0.0.0" if env_port else "localhost"

    p = argparse.ArgumentParser(description="Electronics-lab twin static server")
    p.add_argument("--host", default=default_host)
    p.add_argument("--port", type=int, default=default_port)
    p.add_argument("--static-dir", default=None,
                   help="Override the static-file directory. Defaults to "
                        "frontend/dist/ if present, else pysim/static/.")
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    configure_logging()

    static_dir = resolve_static_dir(args.static_dir)
    if not static_dir.is_dir():
        logger.warning(
            "Static dir %s missing -- HTTP requests will 404 until you "
            "build the frontend (`cd frontend && npm run build`).",
            static_dir,
        )

    handler_cls = functools.partial(Handler, directory=str(static_dir))

    with socketserver.ThreadingTCPServer((args.host, args.port), handler_cls) as httpd:
        httpd.allow_reuse_address = True
        logger.info("Serving %s at http://%s:%d/", static_dir, args.host, args.port)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            logger.info("Shutting down")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
