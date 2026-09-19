"""
Static-file server for the electronics-lab digital twin frontend.

Serves the built frontend bundle at frontend/dist/ over HTTP, plus:

  - /health                     tiny liveness probe for cloud hosts
  - /api/telemetry              live BME280 readings as JSON
  - /api/camera/snapshot.jpg    still frame from the Pi camera

Hardware is read by pysim/sensors.py and is entirely optional: with no
sensors attached (a cloud deploy, or a container without device
access) the endpoints report `available: false` and the dashboard falls
back to the placeholder data in frontend/src/data/workstations.ts.

Reading hardware requires access to /dev/i2c-N and the libcamera
stack, so the Pi demo runs this process on the host -- see run.sh
--no-docker. The remaining workstation/lighting figures are still
browser-side placeholders; only temperature, pressure, humidity and
the camera are live.

Usage:
    python pysim/server.py              # dev, port 8000, localhost
    PORT=8080 python pysim/server.py    # cloud host, binds 0.0.0.0
"""

from __future__ import annotations

import argparse
import functools
import gzip
import http.server
import json
import logging
import mimetypes
import os
import socketserver
import sys
import threading
from pathlib import Path
from urllib.parse import urlsplit

import sensors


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
    ".frag": "application/octet-stream",
}
for suffix, mtype in _MIME_OVERRIDES.items():
    mimetypes.add_type(mtype, suffix)


# ---------------------------------------------------------------------------
# Request handler
# ---------------------------------------------------------------------------

# Text-like assets worth compressing. The JS bundle and fragments worker
# shrink roughly 5x, which matters on the Pi's 2.4 GHz hotspot.
_GZIP_SUFFIXES = {".js", ".mjs", ".css", ".html", ".json", ".svg", ".wasm", ".frag", ".txt"}
_gzip_cache: dict[str, tuple[str, bytes]] = {}
_gzip_lock = threading.Lock()


def _gzipped(fs_path: str) -> tuple[str, bytes]:
    """Return (etag, gzip bytes) for a file, recompressing only when it changes."""
    st = os.stat(fs_path)
    etag = f'"{st.st_mtime_ns:x}-{st.st_size:x}-gz"'
    with _gzip_lock:
        cached = _gzip_cache.get(fs_path)
        if cached and cached[0] == etag:
            return cached
    with open(fs_path, "rb") as fh:
        body = gzip.compress(fh.read(), compresslevel=6, mtime=0)
    with _gzip_lock:
        _gzip_cache[fs_path] = (etag, body)
    return etag, body


class Handler(http.server.SimpleHTTPRequestHandler):
    """SimpleHTTPRequestHandler with:
      - `/health` -> 200 "ok\n" (cloud health check)
      - deep-link SPA fallback: unknown paths without a file extension
        serve `index.html` so client-side hash routing still works on
        a hard refresh.
      - gzip for text-like assets, cached in memory per file version.
      - caching: Vite's content-hashed /assets/* are immutable; every other
        file revalidates on each load (cheap 304s), so a model rebuild is
        still picked up on the next reload; /api/* is never cached.
    """

    server_version = "twin-static/1.0"

    def log_message(self, format: str, *args) -> None:  # noqa: A002
        # Route Python's logging pipeline through our logger.
        logger.info("%s - %s", self.address_string(), format % args)

    def end_headers(self) -> None:
        path = self.path.split("?", 1)[0]
        if path.startswith("/api/"):
            policy = "no-store"
        elif path.startswith("/assets/"):
            policy = "public, max-age=31536000, immutable"
        else:
            policy = "no-cache"
        self.send_header("Cache-Control", policy)
        super().end_headers()

    def _try_send_gzip(self) -> bool:
        if "gzip" not in self.headers.get("Accept-Encoding", ""):
            return False
        fs_path = self.translate_path(self.path)
        if Path(fs_path).suffix.lower() not in _GZIP_SUFFIXES or not os.path.isfile(fs_path):
            return False
        etag, body = _gzipped(fs_path)
        if self.headers.get("If-None-Match") == etag:
            self.send_response(http.HTTPStatus.NOT_MODIFIED)
            self.send_header("ETag", etag)
            self.end_headers()
            return True
        self.send_response(http.HTTPStatus.OK)
        self.send_header("Content-Type", self.guess_type(fs_path))
        self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("ETag", etag)
        self.send_header("Vary", "Accept-Encoding")
        self.end_headers()
        self.wfile.write(body)
        return True

    def _send_json(self, payload: dict) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(http.HTTPStatus.OK)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0]

        # dnsmasq resolves connectivity-check hosts (for example
        # connectivitycheck.gstatic.com) to this server. An explicit redirect
        # is the strongest legacy captive-portal signal for Android/iOS. Only
        # enable it in hotspot mode so ordinary local/cloud serving is intact.
        portal_url = os.environ.get("CAPTIVE_PORTAL_URL")
        if portal_url:
            request_host = self.headers.get("Host", "").partition(":")[0].lower()
            portal_host = (urlsplit(portal_url).hostname or "").lower()
            local_hosts = {portal_host, "localhost", "127.0.0.1"}
            if request_host and request_host not in local_hosts:
                self.send_response(http.HTTPStatus.FOUND)
                self.send_header("Location", portal_url)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return

        # Common captive-portal connectivity probes. Returning the app rather
        # than each vendor's expected "internet available" response makes the
        # phone display its Wi-Fi sign-in/open-network prompt. The DHCP server
        # also advertises the portal URL directly (RFC 8910).
        captive_probes = {
            "/generate_204",          # Android
            "/gen_204",
            "/hotspot-detect.html",  # Apple
            "/library/test/success.html",
            "/connecttest.txt",      # Windows
            "/ncsi.txt",
            "/canonical.html",       # Firefox
            "/success.txt",
        }
        if path in captive_probes:
            self.send_response(http.HTTPStatus.FOUND)
            self.send_header("Location", portal_url or "/")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return

        # Live hardware. Both endpoints answer 200 with an availability
        # flag rather than an error status when no sensor is attached,
        # because "no hardware" is a supported deployment, not a fault.
        if path == "/api/telemetry":
            self._send_json(sensors.telemetry())
            return

        if path == "/api/camera/snapshot.jpg":
            try:
                frame = sensors.camera_snapshot()
            except Exception as exc:
                logger.warning("Camera snapshot failed: %s", exc)
                self.send_error(http.HTTPStatus.SERVICE_UNAVAILABLE, "camera unavailable")
                return
            self.send_response(http.HTTPStatus.OK)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Content-Length", str(len(frame)))
            self.end_headers()
            self.wfile.write(frame)
            return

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

        if self._try_send_gzip():
            return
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
        finally:
            sensors.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
