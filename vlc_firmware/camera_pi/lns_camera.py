#!/usr/bin/env python3
"""
VLC room ceiling camera agent, for the camera Pi (Pi Zero 2 W, IMX477).

Joins the twin's MQTT broker like the ESPs (see vlc_firmware/PROTOCOL.md) and
sends JPEG stills only while the twin asks for them, so the camera adds no
load on the Wi-Fi when nobody is watching and needs no fixed address:

  lns/camera/<id>/status   "online" / "offline" (retained, last will)
  lns/camera/<id>/info     retained JSON: frame size, sensor mode, rate,
                           and "camera_error" while the camera will not start
  lns/camera/<id>/frame    one JPEG per message
  lns/camera/want          from the twin: {"fps": 2}. Frames flow for
                           LEASE_SECONDS after the latest request.

The sensor mode (2028x1520, 12-bit, scaled to 960x720) matches the original
LightNet-Sense stream, so the twin's camera calibration still applies.

It joins the broker before it opens the camera, so a camera that will not
start shows on the twin (with the reason) instead of the agent restarting
unseen; it keeps retrying the camera every few seconds. A camera that fails
while running (a loose ribbon cable makes the sensor drop out) is closed and
reopened in place rather than taking the agent down, and one that stops
delivering frames altogether (libcamera can then block forever) makes the
agent exit so systemd restarts it. The retained info also carries the Pi's
power state (under-voltage, the usual cause of a camera and Wi-Fi that come
and go on a Pi Zero) and its uptime, so reboots show on the twin.

MQTT is built in (MiniMqtt below) rather than taken from paho-mqtt: the
hotspot gives its clients no internet, so a package missing on the camera Pi
could not be installed there, and the agent would die on import without ever
reaching the broker. picamera2 and simplejpeg come with Raspberry Pi OS.

Install (on the camera Pi; no internet needed):
  sudo cp lns_camera.py /usr/local/bin/ && sudo cp lns-camera.service /etc/systemd/system/
  sudo systemctl daemon-reload && sudo systemctl enable --now lns-camera
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import select
import signal
import socket
import struct
import subprocess
import threading
import time
from typing import Callable

LEASE_SECONDS = 10
MAX_FPS = 5.0
CAMERA_RETRY_SECONDS = 5
# A capture taking this long means libcamera has hung; exit so systemd restarts us.
CAPTURE_HANG_SECONDS = 15
POWER_CHECK_SECONDS = 30
# Under-voltage alarm from the rpi_volt hwmon driver, used when vcgencmd is
# missing. (The firmware's sysfs get_throttled is deprecated: every read
# puts a warning with a stack trace in the kernel log.)
HWMON_GLOB = "/sys/class/hwmon/hwmon*"

logger = logging.getLogger("lns_camera")


def _encode_length(n: int) -> bytes:
    out = bytearray()
    while True:
        n, digit = divmod(n, 128)
        out.append(digit | (0x80 if n else 0))
        if not n:
            return bytes(out)


def _string(value: str | bytes) -> bytes:
    data = value.encode() if isinstance(value, str) else value
    return struct.pack("!H", len(data)) + data


def _recv_exact(sock: socket.socket, n: int) -> bytes:
    data = bytearray()
    while len(data) < n:
        chunk = sock.recv(n - len(data))
        if not chunk:
            raise ConnectionError("the broker closed the connection")
        data += chunk
    return bytes(data)


def _read_packet(sock: socket.socket) -> tuple[int, bytes]:
    header = _recv_exact(sock, 1)[0]
    length, shift = 0, 0
    while True:
        digit = _recv_exact(sock, 1)[0]
        length += (digit & 0x7F) << shift
        if not digit & 0x80:
            break
        shift += 7
        if shift > 21:
            raise ConnectionError("malformed packet length")
    return header, _recv_exact(sock, length)


class MiniMqtt:
    """Just enough MQTT 3.1.1 for this agent: QoS 0 publish and subscribe,
    a retained last will, keepalive pings and reconnecting with backoff."""

    def __init__(self, client_id: str, will_topic: str, will_payload: bytes, keepalive: int = 15):
        self.client_id, self.keepalive = client_id, keepalive
        self.will_topic, self.will_payload = will_topic, will_payload
        self.on_connect: Callable[[], None] | None = None
        self.on_message: Callable[[str, bytes], None] | None = None
        self._sock: socket.socket | None = None
        self._send_lock = threading.Lock()
        self._stopping = threading.Event()
        self._thread: threading.Thread | None = None
        self._next_packet_id = 0

    def start(self, host: str, port: int) -> None:
        self._thread = threading.Thread(target=self._run, args=(host, port), daemon=True, name="mqtt")
        self._thread.start()

    def stop(self) -> None:
        """Disconnect cleanly (the broker then does not send the will)."""
        self._stopping.set()
        sock = self._sock
        if sock is not None:
            try:
                with self._send_lock:
                    sock.sendall(b"\xe0\x00")
            except OSError:
                pass
            self._close(sock)
        if self._thread is not None:
            self._thread.join(timeout=5)

    def publish(self, topic: str, payload: str | bytes, retain: bool = False) -> bool:
        data = payload.encode() if isinstance(payload, str) else payload
        body = _string(topic) + data
        return self._send(bytes([0x30 | (1 if retain else 0)]) + _encode_length(len(body)) + body)

    def subscribe(self, topic: str) -> bool:
        self._next_packet_id = self._next_packet_id % 0xFFFF + 1
        body = struct.pack("!H", self._next_packet_id) + _string(topic) + b"\x00"
        return self._send(b"\x82" + _encode_length(len(body)) + body)

    def _send(self, packet: bytes) -> bool:
        sock = self._sock
        if sock is None:
            return False
        try:
            with self._send_lock:
                sock.sendall(packet)
            return True
        except OSError as err:
            logger.warning("Lost the broker while sending: %s", err)
            self._close(sock)
            return False

    def _close(self, sock: socket.socket) -> None:
        if self._sock is sock:
            self._sock = None
        try:
            sock.close()
        except OSError:
            pass

    def _connect_packet(self) -> bytes:
        # Clean session, will flag, will QoS 1, will retain.
        flags = 0x02 | 0x04 | 0x08 | 0x20
        body = (_string("MQTT") + bytes([4, flags]) + struct.pack("!H", self.keepalive)
                + _string(self.client_id) + _string(self.will_topic) + _string(self.will_payload))
        return b"\x10" + _encode_length(len(body)) + body

    def _run(self, host: str, port: int) -> None:
        delay = 1.0
        while not self._stopping.is_set():
            sock = None
            try:
                sock = socket.create_connection((host, port), timeout=10)
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                sock.sendall(self._connect_packet())
                header, body = _read_packet(sock)
                if header >> 4 != 2 or len(body) < 2:
                    raise ConnectionError("the broker did not acknowledge the connection")
                if body[1] != 0:
                    raise ConnectionError(f"the broker refused the connection (code {body[1]})")
                self._sock = sock
                delay = 1.0
                if self.on_connect:
                    self.on_connect()
                self._serve(sock)
            except OSError as err:  # ConnectionError and socket timeouts are OSErrors
                if not self._stopping.is_set():
                    logger.warning("Broker %s:%d: %s; retrying in %.0f s", host, port, err, delay)
            if sock is not None:
                self._close(sock)
            self._stopping.wait(delay)
            delay = min(10.0, delay * 2)

    def _serve(self, sock: socket.socket) -> None:
        last_heard = last_ping = time.monotonic()
        while not self._stopping.is_set() and self._sock is sock:
            readable, _, _ = select.select([sock], [], [], 1.0)
            now = time.monotonic()
            if readable:
                header, body = _read_packet(sock)
                last_heard = now
                if header >> 4 == 3:
                    self._on_publish(header, body)
            if now - last_heard > self.keepalive * 2:
                raise ConnectionError("the broker stopped answering")
            if now - last_ping >= self.keepalive / 2:
                if not self._send(b"\xc0\x00"):
                    raise ConnectionError("could not ping the broker")
                last_ping = now

    def _on_publish(self, header: int, body: bytes) -> None:
        qos = (header >> 1) & 3
        (topic_len,) = struct.unpack("!H", body[:2])
        topic = body[2:2 + topic_len].decode(errors="replace")
        offset = 2 + topic_len
        if qos:
            packet_id = body[offset:offset + 2]
            offset += 2
            if qos == 1:
                self._send(b"\x40\x02" + packet_id)
        if self.on_message:
            try:
                self.on_message(topic, body[offset:])
            except Exception:  # noqa: BLE001  (one bad message must not drop the connection)
                logger.exception("Could not handle a message on %s", topic)


def _throttled_flags() -> int | None:
    """The firmware's throttling flags from `vcgencmd get_throttled` (needs
    the video group), or just the under-voltage-now bit from hwmon."""
    try:
        out = subprocess.run(["vcgencmd", "get_throttled"], capture_output=True, text=True, timeout=5).stdout
        return int(out.strip().split("=", 1)[1], 16)
    except (OSError, subprocess.SubprocessError, ValueError, IndexError):
        pass
    import glob
    for hwmon in glob.glob(HWMON_GLOB):
        try:
            with open(hwmon + "/name") as f:
                if f.read().strip() != "rpi_volt":
                    continue
            with open(hwmon + "/in0_lcrit_alarm") as f:
                return 0x1 if f.read().strip() == "1" else 0
        except OSError:
            continue
    return None


def power_warning() -> str | None:
    """The Pi's firmware throttling flags as a sentence, or None if the
    supply has been fine since boot (or the flags cannot be read)."""
    flags = _throttled_flags()
    if flags is None:
        return None
    if flags & 0x1:
        return "under-voltage now: the camera Pi's power supply or cable is too weak"
    if flags & 0x10000:
        return "under-voltage since boot: the camera Pi's power supply or cable is too weak"
    if flags & 0x4:
        return "throttled now (too hot or underpowered)"
    if flags & 0x40000:
        return "throttled since boot (too hot or underpowered)"
    return None


def uptime_seconds() -> int | None:
    try:
        with open("/proc/uptime") as f:
            return int(float(f.read().split()[0]))
    except (OSError, ValueError, IndexError):
        return None


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--broker", default="10.42.0.1", help="the twin Pi's address")
    parser.add_argument("--port", type=int, default=1883)
    parser.add_argument("--id", default=socket.gethostname(), help="name in the topics")
    parser.add_argument("--width", type=int, default=960)
    parser.add_argument("--height", type=int, default=720)
    parser.add_argument("--quality", type=int, default=80, help="JPEG quality")
    return parser.parse_args()


class Agent:
    def __init__(self, args: argparse.Namespace):
        self.args = args
        self.prefix = f"lns/camera/{args.id}/"
        self.want_until = 0.0
        self.fps = 2.0
        self.wanted = threading.Event()
        self.stop = threading.Event()
        self.client = MiniMqtt(f"lns-camera-{args.id}", self.prefix + "status", b"offline")
        self.client.on_connect = self.on_connect
        self.client.on_message = self.on_message
        self.camera_error: str | None = None
        self.power: str | None = power_warning()
        self.capture_started: float | None = None

    def publish_info(self) -> None:
        info = {
            "role": "camera", "id": self.args.id,
            "width": self.args.width, "height": self.args.height,
            "sensor_mode": [2028, 1520, 12], "quality": self.args.quality,
            "max_fps": MAX_FPS, "lease_seconds": LEASE_SECONDS,
            "uptime_seconds": uptime_seconds(),
        }
        if self.camera_error:
            info["camera_error"] = self.camera_error
        if self.power:
            info["power_warning"] = self.power
        self.client.publish(self.prefix + "info", json.dumps(info), retain=True)

    def set_camera_error(self, error: str | None) -> None:
        if error != self.camera_error:
            if error:
                logger.error("Camera: %s", error)
            self.camera_error = error
            self.publish_info()

    def watchdog(self) -> None:
        """Watch the power flags, and end the process if a capture hangs:
        a camera that stops answering can block libcamera for good, and only
        a fresh process (systemd restarts it) gets it back."""
        last_power = time.monotonic()
        while not self.stop.wait(2.0):
            started = self.capture_started
            if started is not None and time.monotonic() - started > CAPTURE_HANG_SECONDS:
                self.set_camera_error(
                    f"the camera stopped delivering frames for {CAPTURE_HANG_SECONDS} s; restarting the camera agent")
                time.sleep(0.5)  # let the info message go out
                logger.error("Capture hung; exiting so systemd restarts the agent")
                os._exit(3)
            if time.monotonic() - last_power >= POWER_CHECK_SECONDS:
                last_power = time.monotonic()
                power = power_warning()
                if power != self.power:
                    if power:
                        logger.warning("Power: %s", power)
                    self.power = power
                    self.publish_info()

    def on_connect(self) -> None:
        logger.info("Connected to the broker at %s:%d", self.args.broker, self.args.port)
        self.client.publish(self.prefix + "status", "online", retain=True)
        self.publish_info()
        self.client.subscribe("lns/camera/want")

    def on_message(self, _topic: str, payload: bytes) -> None:
        try:
            fps = float(json.loads(payload or b"{}").get("fps", 2))
        except (ValueError, TypeError, AttributeError):
            fps = 2.0
        self.fps = min(MAX_FPS, max(0.2, fps))
        self.want_until = time.monotonic() + LEASE_SECONDS
        self.wanted.set()

    def open_camera(self):
        """Open and start the camera, or return None (with camera_error set
        and published) if it will not start."""
        camera = None
        try:
            from picamera2 import Picamera2
            import simplejpeg  # noqa: F401  (checked here so a missing package is reported)
            if not Picamera2.global_camera_info():
                # Picamera2() would fail with a bare IndexError. The firmware
                # looks for the sensor only at boot.
                raise RuntimeError("no camera detected: check the ribbon cable at both ends (contacts facing "
                                   "the right way), then reboot the camera Pi")
            camera = Picamera2()
            main = {"size": (self.args.width, self.args.height), "format": "RGB888"}
            try:
                config = camera.create_video_configuration(
                    main=main, sensor={"output_size": (2028, 1520), "bit_depth": 12}, buffer_count=4)
            except TypeError:
                # Picamera2 before 0.3.13 has no sensor=; a raw stream of the
                # same size picks the same sensor mode.
                config = camera.create_video_configuration(main=main, raw={"size": (2028, 1520)}, buffer_count=4)
            camera.configure(config)
            camera.start()
        except Exception as err:  # noqa: BLE001  (any failure is reported, then retried)
            self.set_camera_error(f"{type(err).__name__}: {err}"[:300])
            self.close_camera(camera)
            return None
        logger.info("Camera started")
        self.set_camera_error(None)
        return camera

    @staticmethod
    def close_camera(camera) -> None:
        if camera is None:
            return
        for step in (camera.stop, camera.close):
            try:
                step()
            except Exception:  # noqa: BLE001  (it is being discarded anyway)
                pass

    def shut_down(self) -> None:
        self.client.publish(self.prefix + "status", "offline", retain=True)
        self.client.stop()

    def run(self) -> None:
        self.client.start(self.args.broker, self.args.port)
        threading.Thread(target=self.watchdog, daemon=True, name="watchdog").start()
        camera = None
        try:
            while not self.stop.is_set():
                if camera is None:
                    camera = self.open_camera()
                    if camera is None:
                        self.stop.wait(CAMERA_RETRY_SECONDS)
                        continue
                if time.monotonic() > self.want_until:
                    self.wanted.clear()
                    self.wanted.wait(1.0)
                    continue
                started = time.monotonic()
                try:
                    import simplejpeg
                    self.capture_started = started
                    frame = camera.capture_array("main")
                    self.capture_started = None
                    # Picamera2's RGB888 is laid out B, G, R in memory.
                    jpeg = simplejpeg.encode_jpeg(frame, quality=self.args.quality, colorspace="BGR")
                except Exception as err:  # noqa: BLE001  (reopen the camera rather than die)
                    self.capture_started = None
                    self.set_camera_error(f"the camera failed while running ({type(err).__name__}: {err})"[:300])
                    self.close_camera(camera)
                    camera = None
                    self.stop.wait(CAMERA_RETRY_SECONDS)
                    continue
                self.client.publish(self.prefix + "frame", jpeg)
                self.stop.wait(max(0.0, 1 / self.fps - (time.monotonic() - started)))
        finally:
            self.shut_down()
            self.close_camera(camera)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    agent = Agent(parse_args())
    signal.signal(signal.SIGTERM, lambda *_: agent.stop.set())
    try:
        agent.run()
    except KeyboardInterrupt:
        agent.stop.set()
        agent.shut_down()


if __name__ == "__main__":
    main()
