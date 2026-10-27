"""
Host hardware readers for the electronics-lab digital twin.

Two independent sources, each of which degrades to "unavailable"
rather than raising, so the same server binary runs unchanged on a
Raspberry Pi with hardware attached and on a cloud host with none:

  - BME280 (temperature / pressure / humidity) over I2C.
  - Raspberry Pi camera stills via picamera2.

The BME280 reader deliberately talks to /dev/i2c-N through
fcntl.ioctl rather than smbus2, which keeps pysim's runtime
dependency list empty (see pysim/requirements.txt).

Both readers are safe to call from the server's request threads:
each holds its own lock, and sensor reads are cached briefly so a
page full of pollers does not hammer the bus.
"""

from __future__ import annotations

import fcntl
import logging
import os
import struct
import threading
import time
from typing import Any

logger = logging.getLogger("pysim.sensors")

# ---------------------------------------------------------------------------
# BME280 over I2C
# ---------------------------------------------------------------------------

_I2C_SLAVE = 0x0703  # linux/i2c-dev.h

_DEFAULT_BUS = int(os.environ.get("TWIN_I2C_BUS", "1"))
# A 4-pin breakout hardwires SDO, so the address is fixed at one of two
# values and which one is board-specific. Probing both removes the need
# to configure it.
_CANDIDATE_ADDRS = (0x76, 0x77)

_REG_CHIP_ID = 0xD0
_REG_CTRL_HUM = 0xF2
_REG_STATUS = 0xF3
_REG_CTRL_MEAS = 0xF4
_REG_CONFIG = 0xF5
_REG_DATA = 0xF7
_REG_CALIB1 = 0x88
_REG_CALIB2 = 0xE1

_CHIP_BME280 = 0x60
_CHIP_BMP280 = 0x58

# osrs_t=x1, osrs_p=x1, mode=forced. Forced mode means one conversion
# per read and sleep in between, so a slow poll costs almost no power.
_CTRL_MEAS_FORCED = 0x25

_READ_CACHE_SECONDS = 1.0


class Bme280Error(RuntimeError):
    pass


class Bme280:
    """Single BME280/BMP280 on an I2C bus.

    Construction probes the bus and raises Bme280Error if nothing
    answers, so callers can treat a successful __init__ as proof the
    sensor is present.
    """

    def __init__(self, bus: int = _DEFAULT_BUS, address: int | None = None) -> None:
        self.bus = bus
        self._lock = threading.Lock()
        self._cache: dict[str, Any] | None = None
        self._cache_at = 0.0

        path = f"/dev/i2c-{bus}"
        if not os.path.exists(path):
            raise Bme280Error(
                f"{path} does not exist -- enable I2C with "
                f"`sudo raspi-config nonint do_i2c 0` and reboot"
            )
        try:
            self._fd = os.open(path, os.O_RDWR)
        except OSError as exc:
            raise Bme280Error(f"cannot open {path}: {exc}") from exc

        try:
            self.address, self.chip_id = self._probe(address)
            self._calib = self._read_calibration()
            self._configure()
        except Exception:
            os.close(self._fd)
            raise

        self.has_humidity = self.chip_id == _CHIP_BME280
        logger.info(
            "BME280: %s at bus %d addr 0x%02X (humidity: %s)",
            self.chip_name, bus, self.address, "yes" if self.has_humidity else "no",
        )

    @property
    def chip_name(self) -> str:
        return {_CHIP_BME280: "BME280", _CHIP_BMP280: "BMP280"}.get(
            self.chip_id, f"unknown(0x{self.chip_id:02X})"
        )

    # -- raw bus access ----------------------------------------------------

    def _select(self, address: int) -> None:
        fcntl.ioctl(self._fd, _I2C_SLAVE, address)

    def _read(self, reg: int, length: int) -> bytes:
        os.write(self._fd, bytes([reg]))
        data = os.read(self._fd, length)
        if len(data) != length:
            raise Bme280Error(f"short read at 0x{reg:02X}: {len(data)}/{length}")
        return data

    def _write(self, reg: int, value: int) -> None:
        os.write(self._fd, bytes([reg, value]))

    def _probe(self, address: int | None) -> tuple[int, int]:
        candidates = (address,) if address is not None else _CANDIDATE_ADDRS
        errors: list[str] = []
        for addr in candidates:
            try:
                self._select(addr)
                chip_id = self._read(_REG_CHIP_ID, 1)[0]
            except OSError as exc:
                errors.append(f"0x{addr:02X}: {exc}")
                continue
            if chip_id in (_CHIP_BME280, _CHIP_BMP280):
                return addr, chip_id
            errors.append(f"0x{addr:02X}: unexpected chip id 0x{chip_id:02X}")
        raise Bme280Error("no BME280/BMP280 found (" + "; ".join(errors) + ")")

    # -- calibration -------------------------------------------------------

    def _read_calibration(self) -> dict[str, int]:
        raw1 = self._read(_REG_CALIB1, 26)
        t1, t2, t3, p1, p2, p3, p4, p5, p6, p7, p8, p9 = struct.unpack_from(
            "<HhhHhhhhhhhh", raw1, 0
        )
        calib = dict(
            T1=t1, T2=t2, T3=t3,
            P1=p1, P2=p2, P3=p3, P4=p4, P5=p5, P6=p6, P7=p7, P8=p8, P9=p9,
        )

        if self.chip_id != _CHIP_BME280:
            return calib

        calib["H1"] = raw1[25]
        raw2 = self._read(_REG_CALIB2, 7)
        calib["H2"] = struct.unpack_from("<h", raw2, 0)[0]
        calib["H3"] = raw2[2]
        # H4/H5 are 12-bit values that share the nibbles of byte 0xE5.
        calib["H4"] = _sign12((raw2[3] << 4) | (raw2[4] & 0x0F))
        calib["H5"] = _sign12((raw2[5] << 4) | (raw2[4] >> 4))
        calib["H6"] = struct.unpack_from("<b", raw2, 6)[0]
        return calib

    def _configure(self) -> None:
        if self.chip_id == _CHIP_BME280:
            self._write(_REG_CTRL_HUM, 0x01)  # humidity oversampling x1
        self._write(_REG_CONFIG, 0x00)  # IIR filter off

    # -- reading -----------------------------------------------------------

    def read(self) -> dict[str, Any]:
        """Return a compensated reading, cached for a second."""
        with self._lock:
            now = time.monotonic()
            if self._cache is not None and now - self._cache_at < _READ_CACHE_SECONDS:
                return self._cache

            self._select(self.address)
            self._write(_REG_CTRL_MEAS, _CTRL_MEAS_FORCED)

            # A forced x1 conversion takes <10 ms; poll the measuring bit
            # rather than trusting a fixed sleep.
            deadline = time.monotonic() + 0.5
            time.sleep(0.01)
            while self._read(_REG_STATUS, 1)[0] & 0x08:
                if time.monotonic() > deadline:
                    raise Bme280Error("conversion did not complete within 500 ms")
                time.sleep(0.005)

            data = self._read(_REG_DATA, 8)
            reading = self._compensate(data)
            self._cache = reading
            self._cache_at = now
            return reading

    def _compensate(self, data: bytes) -> dict[str, Any]:
        adc_p = (data[0] << 12) | (data[1] << 4) | (data[2] >> 4)
        adc_t = (data[3] << 12) | (data[4] << 4) | (data[5] >> 4)
        adc_h = (data[6] << 8) | data[7]
        c = self._calib

        # Floating-point compensation, Bosch BME280 datasheet s4.2.3.
        var1 = (adc_t / 16384.0 - c["T1"] / 1024.0) * c["T2"]
        var2 = (adc_t / 131072.0 - c["T1"] / 8192.0) ** 2 * c["T3"]
        t_fine = var1 + var2
        temperature = t_fine / 5120.0

        var1 = t_fine / 2.0 - 64000.0
        var2 = var1 * var1 * c["P6"] / 32768.0
        var2 = var2 + var1 * c["P5"] * 2.0
        var2 = var2 / 4.0 + c["P4"] * 65536.0
        var1 = (c["P3"] * var1 * var1 / 524288.0 + c["P2"] * var1) / 524288.0
        var1 = (1.0 + var1 / 32768.0) * c["P1"]
        if var1 == 0:
            pressure_pa = 0.0
        else:
            p = 1048576.0 - adc_p
            p = (p - var2 / 4096.0) * 6250.0 / var1
            var1 = c["P9"] * p * p / 2147483648.0
            var2 = p * c["P8"] / 32768.0
            pressure_pa = p + (var1 + var2 + c["P7"]) / 16.0

        out: dict[str, Any] = {
            "chip": self.chip_name,
            "address": f"0x{self.address:02X}",
            "temperature_c": round(temperature, 2),
            "pressure_hpa": round(pressure_pa / 100.0, 2),
        }

        if self.has_humidity:
            h = t_fine - 76800.0
            h = (adc_h - (c["H4"] * 64.0 + c["H5"] / 16384.0 * h)) * (
                c["H2"] / 65536.0 * (
                    1.0 + c["H6"] / 67108864.0 * h
                    * (1.0 + c["H3"] / 67108864.0 * h)
                )
            )
            h = h * (1.0 - c["H1"] * h / 524288.0)
            out["humidity_percent"] = round(min(100.0, max(0.0, h)), 2)

        return out

    def close(self) -> None:
        with self._lock:
            if self._fd is not None:
                os.close(self._fd)
                self._fd = None  # type: ignore[assignment]


def _sign12(value: int) -> int:
    return value - 4096 if value & 0x800 else value


# ---------------------------------------------------------------------------
# Raspberry Pi camera
# ---------------------------------------------------------------------------

_CAMERA_SIZE = (
    int(os.environ.get("TWIN_CAMERA_WIDTH", "1280")),
    int(os.environ.get("TWIN_CAMERA_HEIGHT", "720")),
)
_SNAPSHOT_MIN_INTERVAL = 0.2
# The lab's camera is mounted upside down in its enclosure. 0 or 180; the
# rotation is done by the sensor, so it costs nothing per frame.
_CAMERA_ROTATION = int(os.environ.get("TWIN_CAMERA_ROTATION", "180"))


class CameraError(RuntimeError):
    pass


class Camera:
    """One long-lived picamera2 instance serving JPEG stills.

    Starting the camera costs roughly a second, so the instance is
    created once and held. Captures are serialised by a lock because
    picamera2 is not re-entrant.
    """

    def __init__(self, size: tuple[int, int] = _CAMERA_SIZE) -> None:
        try:
            from picamera2 import Picamera2
        except Exception as exc:
            raise CameraError(f"picamera2 unavailable: {exc}") from exc

        self._lock = threading.Lock()
        self.size = size
        self._last_jpeg: bytes | None = None
        self._last_at = 0.0

        try:
            from libcamera import Transform

            flip = int(_CAMERA_ROTATION % 360 == 180)
            self._cam = Picamera2()
            self._cam.configure(self._cam.create_still_configuration(
                main={"size": size}, transform=Transform(hflip=flip, vflip=flip)))
            self._cam.start()
        except Exception as exc:
            raise CameraError(f"cannot start camera: {exc}") from exc

        info = self._cam.camera_properties.get("Model", "unknown")
        self.model = str(info)
        logger.info("Camera: %s at %dx%d, rotated %d°", self.model, size[0], size[1], 180 * flip)

    def snapshot(self) -> bytes:
        """Return a JPEG frame, reusing the last one if very recent."""
        import io

        with self._lock:
            now = time.monotonic()
            if self._last_jpeg is not None and now - self._last_at < _SNAPSHOT_MIN_INTERVAL:
                return self._last_jpeg
            buf = io.BytesIO()
            try:
                self._cam.capture_file(buf, format="jpeg")
            except Exception as exc:
                raise CameraError(f"capture failed: {exc}") from exc
            self._last_jpeg = buf.getvalue()
            self._last_at = now
            return self._last_jpeg

    def close(self) -> None:
        with self._lock:
            try:
                self._cam.stop()
                self._cam.close()
            except Exception:
                pass


# ---------------------------------------------------------------------------
# Lazy singletons + the shape the HTTP layer serves
# ---------------------------------------------------------------------------

_bme: Bme280 | None = None
_bme_error: str | None = None
_bme_retry_at = 0.0
# A sensor that is unplugged, loses power or locks up comes back without a
# server restart: it is probed again this often while it is missing.
_BME_RETRY_SECONDS = 15.0
_camera: Camera | None = None
_camera_error: str | None = None
_init_lock = threading.Lock()


def _ensure_bme() -> Bme280 | None:
    global _bme, _bme_error, _bme_retry_at
    with _init_lock:
        if _bme is None and time.monotonic() >= _bme_retry_at:
            try:
                _bme = Bme280()
            except Exception as exc:
                if _bme_error != str(exc):
                    logger.warning("BME280 unavailable: %s", exc)
                _bme_error = str(exc)
                _bme_retry_at = time.monotonic() + _BME_RETRY_SECONDS
            else:
                if _bme_error:
                    logger.info("BME280 is back")
                _bme_error = None
        return _bme


def _drop_bme(exc: Exception) -> None:
    """Forget a sensor that stopped answering. A power blip resets its
    configuration, so it is set up from scratch when it is probed again."""
    global _bme, _bme_error, _bme_retry_at
    with _init_lock:
        if _bme is not None:
            _bme.close()
            _bme = None
        _bme_error = str(exc)
        _bme_retry_at = time.monotonic() + _BME_RETRY_SECONDS


def _ensure_camera() -> Camera | None:
    global _camera, _camera_error
    with _init_lock:
        if _camera is None and _camera_error is None:
            try:
                _camera = Camera()
            except Exception as exc:
                _camera_error = str(exc)
                logger.warning("Camera unavailable: %s", exc)
        return _camera


def camera_snapshot() -> bytes:
    cam = _ensure_camera()
    if cam is None:
        raise CameraError(_camera_error or "camera unavailable")
    return cam.snapshot()


def camera_available() -> bool:
    return _ensure_camera() is not None


def telemetry() -> dict[str, Any]:
    """The /api/telemetry payload.

    Every sensor carries its own `available` flag; the top-level one is
    true when any hardware answered. The frontend keeps its placeholder
    data wherever a flag is false, so a cloud deploy with no hardware at
    all is a normal state rather than an error.
    """
    payload: dict[str, Any] = {
        "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "available": False,
        "sensors": {},
    }

    bme = _ensure_bme()
    if bme is not None:
        try:
            reading = bme.read()
        except Exception as exc:
            logger.warning("BME280 read failed: %s", exc)
            _drop_bme(exc)
            payload["sensors"]["bme280"] = {"available": False, "error": str(exc)}
        else:
            payload["available"] = True
            payload["sensors"]["bme280"] = {"available": True, **reading}
    else:
        payload["sensors"]["bme280"] = {
            "available": False,
            "error": _bme_error or "not initialised",
        }

    if camera_available():
        payload["available"] = True
        payload["sensors"]["camera"] = {
            "available": True,
            "model": _camera.model if _camera else "unknown",
            "snapshot_url": "/api/camera/snapshot.jpg",
        }
    else:
        payload["sensors"]["camera"] = {
            "available": False,
            "error": _camera_error or "not initialised",
        }

    return payload


def shutdown() -> None:
    global _bme, _camera
    if _bme is not None:
        _bme.close()
        _bme = None
    if _camera is not None:
        _camera.close()
        _camera = None
