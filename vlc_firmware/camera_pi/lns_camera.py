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
unseen; it keeps retrying the camera every few seconds.

Install (on the camera Pi, while it still has internet):
  sudo apt install python3-picamera2 python3-paho-mqtt python3-simplejpeg
  sudo cp lns_camera.py /usr/local/bin/ && sudo cp lns-camera.service /etc/systemd/system/
  sudo systemctl enable --now lns-camera
"""

from __future__ import annotations

import argparse
import json
import logging
import signal
import socket
import threading
import time

import paho.mqtt.client as mqtt

LEASE_SECONDS = 10
MAX_FPS = 5.0
CAMERA_RETRY_SECONDS = 5

logger = logging.getLogger("lns_camera")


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
        kwargs = {"client_id": f"lns-camera-{args.id}"}
        if hasattr(mqtt, "CallbackAPIVersion"):
            kwargs["callback_api_version"] = mqtt.CallbackAPIVersion.VERSION2
        self.client = mqtt.Client(**kwargs)
        self.client.will_set(self.prefix + "status", "offline", qos=1, retain=True)
        self.client.on_connect = self.on_connect
        self.client.on_message = self.on_message
        self.client.reconnect_delay_set(min_delay=1, max_delay=10)
        self.camera_error: str | None = None

    def publish_info(self) -> None:
        info = {
            "role": "camera", "id": self.args.id,
            "width": self.args.width, "height": self.args.height,
            "sensor_mode": [2028, 1520, 12], "quality": self.args.quality,
            "max_fps": MAX_FPS, "lease_seconds": LEASE_SECONDS,
        }
        if self.camera_error:
            info["camera_error"] = self.camera_error
        self.client.publish(self.prefix + "info", json.dumps(info), qos=1, retain=True)

    def on_connect(self, client, _userdata, _flags, reason_code, *_rest) -> None:
        if getattr(reason_code, "is_failure", reason_code != 0):
            logger.warning("Broker refused the connection: %s", reason_code)
            return
        logger.info("Connected to the broker at %s", self.args.broker)
        client.publish(self.prefix + "status", "online", qos=1, retain=True)
        self.publish_info()
        client.subscribe("lns/camera/want", qos=0)

    def on_message(self, _client, _userdata, msg) -> None:
        try:
            fps = float(json.loads(msg.payload or b"{}").get("fps", 2))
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
            error = f"{type(err).__name__}: {err}"[:300]
            if error != self.camera_error:
                logger.error("Camera did not start: %s", error)
            self.camera_error = error
            self.publish_info()
            if camera is not None:
                try:
                    camera.close()
                except Exception:  # noqa: BLE001
                    pass
            return None
        logger.info("Camera started")
        self.camera_error = None
        self.publish_info()
        return camera

    def run(self) -> None:
        self.client.connect_async(self.args.broker, self.args.port, keepalive=15)
        self.client.loop_start()
        camera = None
        while camera is None and not self.stop.is_set():
            camera = self.open_camera()
            if camera is None:
                self.stop.wait(CAMERA_RETRY_SECONDS)
        if camera is None:
            self.client.publish(self.prefix + "status", "offline", qos=1, retain=True)
            self.client.loop_stop()
            self.client.disconnect()
            return
        import simplejpeg

        try:
            while not self.stop.is_set():
                if time.monotonic() > self.want_until:
                    self.wanted.clear()
                    self.wanted.wait(1.0)
                    continue
                started = time.monotonic()
                frame = camera.capture_array("main")
                # Picamera2's RGB888 is laid out B, G, R in memory.
                jpeg = simplejpeg.encode_jpeg(frame, quality=self.args.quality, colorspace="BGR")
                self.client.publish(self.prefix + "frame", jpeg, qos=0)
                self.stop.wait(max(0.0, 1 / self.fps - (time.monotonic() - started)))
        finally:
            self.client.publish(self.prefix + "status", "offline", qos=1, retain=True)
            self.client.loop_stop()
            self.client.disconnect()
            camera.stop()
            camera.close()


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    agent = Agent(parse_args())
    signal.signal(signal.SIGTERM, lambda *_: agent.stop.set())
    try:
        agent.run()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
