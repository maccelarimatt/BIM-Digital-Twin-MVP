"""
Static-file server for the electronics-lab digital twin frontend.

Serves the built frontend bundle at frontend/dist/ over HTTP, plus:

  - /health                     tiny liveness probe for cloud hosts
  - /api/telemetry              live BME280 readings as JSON
  - /api/camera/snapshot.jpg    still frame from the Pi camera
  - /api/plugs[...]             Tasmota smart plugs over MQTT (pysim/plugs.py)
  - /api/assistant[/chat]       help chatbot via a hosted model (pysim/assistant.py)
  - /api/settings/status        station status threshold and colours (pysim/status_settings.py)
  - /api/vlc[...]               VLC room: wall photodiodes and the
                                position model, over MQTT (pysim/vlc.py, pysim/vlc_position.py)
  - /api/vlc/camera.jpg         still from the VLC room's ceiling camera (pysim/vlc_camera.py)
  - /api/vlc/camera/reference   POST: empty-room reference for camera people tracking
                                (pysim/vlc_people.py)
  - /api/vlc/camera/realign     POST: the camera turned on its mount; update its pose
                                and the reference (pysim/vlc_people.py)
  - /api/vlc/check/...          POST record / live / evaluate / clear: light sensing
                                labelled and checked by the camera (pysim/vlc_camera_check.py)
  - /api/lights[...]            the room's LED beacons through the Internet of
                                Light's Lights API (pysim/lights.py)

Hardware is read by pysim/sensors.py and is entirely optional: with no
sensors attached (a cloud deploy, or a container without device
access) the endpoints report `available: false` and the dashboard says
so rather than showing invented values.

Reading hardware requires access to /dev/i2c-N and the libcamera
stack, so this process runs directly on the Pi (run.sh). Workstation power comes from the smart plug allocated to
each station.

Usage:
    python pysim/server.py              # dev, port 8000, localhost
    PORT=8080 python pysim/server.py    # $PORT set: binds 0.0.0.0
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
import ipaddress
import signal
import socket
import socketserver
import sys
import threading
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import assistant
import lights
import plugs
import sensors
import status_settings
import vlc
import vlc_camera
import vlc_camera_check
import vlc_people
import vlc_position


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


_HOSTNAME = socket.gethostname().split(".")[0].lower()


def _is_ip_literal(host: str) -> bool:
    try:
        ipaddress.ip_address(host.strip("[]"))
        return True
    except ValueError:
        return False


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

    def _send_json(self, payload: dict, status: int = http.HTTPStatus.OK) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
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
            local_hosts = {portal_host, "localhost", _HOSTNAME, f"{_HOSTNAME}.local"}
            # IP literals are the Pi itself (hotspot or building Wi-Fi
            # address); only DNS names hijacked by dnsmasq get redirected.
            if (request_host and request_host not in local_hosts
                    and not _is_ip_literal(request_host)):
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

        if path == "/api/plugs":
            # Settings ride along with the 2 s poll, so a change made on
            # one screen reaches every other screen within a poll.
            self._send_json({**plugs.manager.status(),
                             "status_settings": status_settings.current()})
            return

        if path == "/api/settings/status":
            self._send_json(status_settings.current())
            return

        if path == "/api/assistant":
            # ?fresh=1 ("Check again" in the chat) re-checks the AI service.
            self._send_json(assistant.status(fresh="fresh=1" in urlsplit(self.path).query))
            return

        if path == "/api/vlc":
            # ?window=<seconds> of waveform plot per photodiode (0 for none);
            # &track=1 while a VLC room page is open runs camera people tracking.
            query = parse_qs(urlsplit(self.path).query)
            try:
                window = float(query.get("window", ["0.1"])[0])
            except ValueError:
                window = 0.1
            if query.get("track") == ["1"]:
                vlc_people.people.watched()
            self._send_json({**vlc.network.snapshot(window),
                             "position": vlc_position.manager.status(),
                             "camera": vlc_camera.camera.status(),
                             "people": vlc_people.people.status(),
                             "camera_check": vlc_camera_check.check.status()})
            return

        if path == "/api/lights":
            self._send_json(lights.client.status())
            return

        if path == "/api/vlc/camera.jpg":
            try:
                frame = vlc_camera.camera.snapshot()
            except vlc_camera.CameraError as exc:
                self._send_json({"error": str(exc)}, http.HTTPStatus.SERVICE_UNAVAILABLE)
                return
            self.send_response(http.HTTPStatus.OK)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Content-Length", str(len(frame)))
            self.end_headers()
            self.wfile.write(frame)
            return

        if path.startswith("/api/plugs/jobs/"):
            try:
                self._send_json(plugs.manager.job(path.rsplit("/", 1)[-1]))
            except KeyError:
                self._send_json({"error": "no such job"}, http.HTTPStatus.NOT_FOUND)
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


    # -- Smart plug actions ---------------------------------------------------

    def _read_json(self, max_bytes: int = 4096) -> dict | None:
        # Requiring a JSON content type stops a plain cross-site form post
        # from toggling lab power.
        if self.headers.get("Content-Type", "").split(";")[0].strip() != "application/json":
            return None
        length = int(self.headers.get("Content-Length") or 0)
        if length > max_bytes:
            return None
        try:
            data = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            return None
        return data if isinstance(data, dict) else None

    def _plug_action(self, method: str) -> None:
        path = self.path.split("?", 1)[0]
        parts = path.strip("/").split("/")  # ["api", "plugs", ...]
        if parts[:2] != ["api", "plugs"]:
            self.send_error(http.HTTPStatus.NOT_FOUND)
            return
        body = self._read_json() if method == "POST" else {}
        if body is None:
            self._send_json({"error": "expected a JSON body"}, http.HTTPStatus.BAD_REQUEST)
            return
        rest = parts[2:]
        mgr = plugs.manager
        try:
            if method == "POST" and rest == ["scan"]:
                self._send_json(mgr.scan())
            elif method == "POST" and rest == ["setup"]:
                job = mgr.start_setup(str(body.get("ssid", "")), str(body.get("name", "")),
                                      str(body.get("profile", "")))
                self._send_json({"job": job}, http.HTTPStatus.ACCEPTED)
            elif method == "POST" and rest == ["configure"]:
                job = mgr.start_configure(str(body.get("ip", "")), str(body.get("name", "")),
                                      str(body.get("profile", "")))
                self._send_json({"job": job}, http.HTTPStatus.ACCEPTED)
            elif method == "POST" and len(rest) == 2 and rest[1] == "power":
                mgr.set_power(rest[0], str(body.get("state", "")))
                self._send_json({"ok": True})
            elif method == "POST" and len(rest) == 2 and rest[1] == "name":
                mgr.rename(rest[0], str(body.get("name", "")))
                self._send_json({"ok": True})
            elif method == "POST" and len(rest) == 2 and rest[1] == "station":
                mgr.allocate(rest[0], str(body.get("station", "")))
                self._send_json({"ok": True})
            elif method == "POST" and len(rest) == 3 and rest[0] == "stations" and rest[2] == "split":
                mgr.set_split(rest[1], bool(body.get("split")))
                self._send_json({"ok": True})
            elif method == "DELETE" and len(rest) == 1:
                mgr.forget(rest[0])
                self._send_json({"ok": True})
            else:
                self._send_json({"error": "unknown plug action"}, http.HTTPStatus.NOT_FOUND)
        except KeyError:
            self._send_json({"error": "unknown plug"}, http.HTTPStatus.NOT_FOUND)
        except ValueError as exc:
            self._send_json({"error": str(exc)}, http.HTTPStatus.BAD_REQUEST)
        except plugs.SetupError as exc:
            self._send_json({"error": str(exc)}, http.HTTPStatus.CONFLICT)

    def _assistant_chat(self) -> None:
        body = self._read_json(max_bytes=64 * 1024)
        if body is None:
            self._send_json({"error": "expected a JSON body"}, http.HTTPStatus.BAD_REQUEST)
            return
        try:
            reply = assistant.chat(body.get("messages"), str(body.get("page", "")))
        except ValueError as exc:
            self._send_json({"error": str(exc)}, http.HTTPStatus.BAD_REQUEST)
        except assistant.AssistantError as exc:
            self._send_json({"error": str(exc)}, http.HTTPStatus.SERVICE_UNAVAILABLE)
        else:
            self._send_json({"reply": reply})

    def _status_settings(self) -> None:
        body = self._read_json()
        if body is None:
            self._send_json({"error": "expected a JSON body"}, http.HTTPStatus.BAD_REQUEST)
            return
        try:
            self._send_json(status_settings.update(body))
        except ValueError as exc:
            self._send_json({"error": str(exc)}, http.HTTPStatus.BAD_REQUEST)
        except OSError as exc:
            self._send_json({"error": str(exc)}, http.HTTPStatus.INTERNAL_SERVER_ERROR)

    def _vlc_action(self, action: str) -> None:
        body = self._read_json()
        if body is None:
            self._send_json({"error": "expected a JSON body"}, http.HTTPStatus.BAD_REQUEST)
            return
        position = vlc_position.manager
        try:
            if action == "position/session":
                self._send_json(position.new_session())
            elif action == "position/capture":
                label, split = str(body.get("label", "")), str(body.get("split", ""))
                result = position.start_capture(label, split)
                if split == "reference" and vlc_people.people.available:
                    # The room is empty now, so refresh the camera reference
                    # too; tracking simply keeps the old one if this fails.
                    try:
                        vlc_people.people.capture_reference()
                    except (ValueError, vlc_camera.CameraError) as exc:
                        logger.warning("Camera reference not refreshed: %s", exc)
                self._send_json(result, http.HTTPStatus.ACCEPTED)
            elif action == "check/record":
                self._send_json(vlc_camera_check.check.set_recording(bool(body.get("running"))))
            elif action == "check/live":
                self._send_json(vlc_camera_check.check.set_live(bool(body.get("running"))))
            elif action == "check/evaluate":
                self._send_json(vlc_camera_check.check.run_evaluation())
            elif action == "check/clear":
                self._send_json(vlc_camera_check.check.clear())
            elif action == "camera/reference":
                self._send_json(vlc_people.people.capture_reference())
            elif action == "camera/realign":
                self._send_json(vlc_people.people.realign())
            elif action == "position/undo":
                self._send_json(position.undo_last())
            elif action == "position/train":
                self._send_json(position.train())
            elif action == "position/live":
                self._send_json(position.set_live(bool(body.get("running"))))
            else:
                self._send_json({"error": "unknown VLC action"}, http.HTTPStatus.NOT_FOUND)
        except ValueError as exc:
            self._send_json({"error": str(exc)}, http.HTTPStatus.BAD_REQUEST)
        except vlc_position.Busy as exc:
            self._send_json({"error": str(exc)}, http.HTTPStatus.CONFLICT)
        except vlc_camera.CameraError as exc:
            self._send_json({"error": f"Camera unavailable: {exc}"}, http.HTTPStatus.SERVICE_UNAVAILABLE)

    def _lights_action(self, rest: list[str]) -> None:
        """POST /api/lights/<id> {mode?, power?}, /<id>/identify, or
        /<id>/transmit {bits, baud}."""
        body = self._read_json()
        if body is None:
            self._send_json({"error": "expected a JSON body"}, http.HTTPStatus.BAD_REQUEST)
            return
        client = lights.client
        try:
            if len(rest) == 1:
                self._send_json(client.change(rest[0], body.get("mode"), body.get("power")))
            elif len(rest) == 2 and rest[1] == "identify":
                self._send_json(client.identify(rest[0]))
            elif len(rest) == 2 and rest[1] == "transmit":
                self._send_json(client.transmit(rest[0], body.get("bits"), body.get("baud", 10)))
            else:
                self._send_json({"error": "unknown light action"}, http.HTTPStatus.NOT_FOUND)
        except ValueError as exc:
            self._send_json({"error": str(exc)}, http.HTTPStatus.BAD_REQUEST)
        except lights.LightsError as exc:
            payload = {"error": str(exc)}
            if exc.retry_after is not None:
                payload["retry_after"] = exc.retry_after
            self._send_json(payload, exc.status)

    def do_POST(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0]
        if path.startswith("/api/lights/"):
            self._lights_action(path[len("/api/lights/"):].split("/"))
            return
        if path.startswith("/api/vlc/"):
            self._vlc_action(path[len("/api/vlc/"):])
            return
        if path == "/api/assistant/chat":
            self._assistant_chat()
            return
        if path == "/api/settings/status":
            self._status_settings()
            return
        self._plug_action("POST")

    def do_DELETE(self) -> None:  # noqa: N802
        self._plug_action("DELETE")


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
    p.add_argument("--host", action="append", default=None,
                   help="Address to listen on; repeat to listen on several. "
                        "run.sh passes only the lab-side addresses so the "
                        "site is never reachable from the building Wi-Fi.")
    p.add_argument("--port", type=int, default=default_port)
    p.add_argument("--static-dir", default=None,
                   help="Override the static-file directory. Defaults to "
                        "frontend/dist/ if present, else pysim/static/.")
    args = p.parse_args(argv)
    args.host = args.host or [default_host]
    return args


class _Server(socketserver.ThreadingTCPServer):
    # Must be set before bind(), so it lives on the class.
    allow_reuse_address = True
    daemon_threads = True


def _interrupt(signum: int, frame: object) -> None:
    raise KeyboardInterrupt


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    configure_logging()
    # systemd (and a Pi shutdown) stops the service with SIGTERM; take the
    # same clean path as Ctrl+C so the camera and plug client are released.
    signal.signal(signal.SIGTERM, _interrupt)

    static_dir = resolve_static_dir(args.static_dir)
    if not static_dir.is_dir():
        logger.warning(
            "Static dir %s missing -- HTTP requests will 404 until you "
            "build the frontend (`cd frontend && npm run build`).",
            static_dir,
        )

    handler_cls = functools.partial(Handler, directory=str(static_dir))
    plugs.manager.start()
    vlc.network.start()
    vlc_people.people.start()
    vlc_camera_check.check.start()
    lights.client.start()

    servers = [_Server((host, args.port), handler_cls) for host in args.host]
    for httpd, host in zip(servers, args.host):
        logger.info("Serving %s at http://%s:%d/", static_dir, host, args.port)
    for httpd in servers[1:]:
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        servers[0].serve_forever()
    except KeyboardInterrupt:
        logger.info("Shutting down")
    finally:
        for httpd in servers:
            httpd.server_close()
        plugs.manager.stop()
        vlc_position.manager.set_live(False)
        vlc_camera_check.check.stop()
        vlc_people.people.stop()
        lights.client.stop()
        vlc.network.stop()
        sensors.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
