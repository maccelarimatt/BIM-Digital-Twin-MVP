"""
Coarse single-person position from the VLC room's photodiodes.

Ported from LightNet-Sense (sensing/position_fingerprint.py and
sensing/position_live.py, Nidal Boorany and Talhah Patelia), with capture,
training and live prediction run inside this server instead of from the
command line.

Method (unchanged from the original):

  1. Every connected ceiling LED is set to one modulation frequency.
  2. After the LEDs settle, each photodiode's mean and AC RMS form a
     fingerprint; a person's body shadowing some LED-to-photodiode paths
     changes it.
  3. An empty-room reference fingerprint is subtracted from every capture.
  4. A small NumPy network (one 16-unit tanh layer, softmax output) learns
     which marked standing position produced each fingerprint.

One change from the original: it took the statistics over a fixed four-second
window and rejected a capture unless 85% of that window's samples (13,600)
had arrived. Over a busy Wi-Fi link fewer may arrive in that window,
so here a capture keeps collecting after the settle until each photodiode has
those same 13,600 samples, for up to 30 seconds. The statistics rest on the
same number of samples; a lossy link just makes the capture slower.

Scope, as in the original: one person, a fixed scene, and only the marked
positions below. There is no empty-room class and no person count, so a
prediction is always one of the marks and says nothing about presence.

A session lives in data/vlc/sessions/<id>/ (override the root with
VLC_DATA_DIR) and keeps every capture attempt, so a restart resumes it.
Person-position recordings stay on this host: /data/ is not committed.
"""

from __future__ import annotations

import json
import logging
import os
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

import vlc


logger = logging.getLogger("pysim.vlc.position")

_REPO_ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.environ.get("VLC_DATA_DIR") or _REPO_ROOT / "data" / "vlc")

# Room frame, metres: west is +X, north is +Z, origin at the floor centre.
MARKS = {
    "centre":     {"label": "Centre",     "x": 0.0,  "z": 0.0},
    "north-east": {"label": "North-east", "x": -1.0, "z": 1.3},
    "south-west": {"label": "South-west", "x": 1.0,  "z": -1.3},
}
# The original live model's validated setting. All LEDs share it.
DEFAULT_FREQUENCY_HZ = 80
EMITTER_GPIOS = tuple(sorted(vlc.LED_LOCATIONS))
SETTLE_SECONDS = 2.0
# The original gate: 85% of four seconds at 4,000 samples per second.
MIN_SAMPLES = 13_600
COLLECT_SECONDS = 30.0
# Setting or restoring the LEDs keeps retrying through brief mesh outages.
LIGHT_ATTEMPTS = 10
LIGHT_RETRY_SECONDS = 2.0
LIVE_MAX_AGE_SECONDS = 45
SCOPE = ("One person at one of the marked positions in a fixed scene. "
         "No empty-room class or person count.")


def _utc() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _write_json(path: Path, data) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=2, allow_nan=False) + "\n")
    tmp.replace(path)


def _append_json(path: Path, data) -> None:
    with path.open("a") as handle:
        handle.write(json.dumps(data, allow_nan=False) + "\n")


def _read_jsonl(path: Path) -> list[dict]:
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


# ---------------------------------------------------------------------------
# Fingerprints and model
# ---------------------------------------------------------------------------

def _ready(stats: dict | None) -> bool:
    return bool(stats and stats["ok"] and stats["installed"] and stats["samples"] >= MIN_SAMPLES)


def extract_features(stats: dict[str, dict], channels: list[str]) -> list[float]:
    """Mean and AC RMS per channel, in order. A channel short of samples
    rejects the whole capture; nothing is substituted with zero."""
    features: list[float] = []
    for key in channels:
        if not _ready(stats.get(key)):
            raise ValueError(f"Acquisition quality insufficient for {_channel_label(key)}")
        features.extend([stats[key]["mean_mv"], stats[key]["rms_ac_mv"]])
    return features


def _channel_label(key: str) -> str:
    mac, _, side = key.rpartition(":")
    wall = vlc.RECEIVERS.get(mac, {}).get("wall", mac)
    return f"{wall} {side.upper()}"


def fit_model(x, labels: list[str]) -> dict:
    """One tanh layer with 16 units, trained by full-batch gradient descent
    with a fixed seed, so the same captures always give the same model."""
    classes = list(MARKS)
    x = np.asarray(x, dtype=float)
    dimensions = x.shape[1]
    mean, scale = x.mean(axis=0), np.maximum(x.std(axis=0), 1e-6)
    x = (x - mean) / scale
    targets = np.eye(len(classes))[[classes.index(label) for label in labels]]
    rng = np.random.default_rng(26)
    w1, b1 = rng.normal(0, 1 / np.sqrt(dimensions), (dimensions, 16)), np.zeros(16)
    w2, b2 = rng.normal(0, 1 / np.sqrt(16), (16, len(classes))), np.zeros(len(classes))
    for _ in range(1200):
        hidden = np.tanh(x @ w1 + b1)
        logits = hidden @ w2 + b2
        probabilities = np.exp(logits - logits.max(axis=1, keepdims=True))
        probabilities /= probabilities.sum(axis=1, keepdims=True)
        delta = (probabilities - targets) / len(x)
        hidden_delta = (delta @ w2.T) * (1 - hidden * hidden)
        w2 -= .1 * (hidden.T @ delta + .001 * w2)
        b2 -= .1 * delta.sum(axis=0)
        w1 -= .1 * (x.T @ hidden_delta + .001 * w1)
        b1 -= .1 * hidden_delta.sum(axis=0)
    return {"classes": classes, "mean": mean.tolist(), "scale": scale.tolist(),
            "w1": w1.tolist(), "b1": b1.tolist(), "w2": w2.tolist(), "b2": b2.tolist(),
            "architecture": [dimensions, 16, len(classes)], "scope": SCOPE}


def predict_probabilities(model: dict, x) -> np.ndarray:
    x = np.atleast_2d(np.asarray(x, dtype=float))
    if x.shape[1] != len(model["mean"]) or not np.isfinite(x).all():
        raise ValueError("Prediction requires finite fingerprints matching the model")
    hidden = np.tanh(((x - model["mean"]) / model["scale"]) @ np.asarray(model["w1"]) + model["b1"])
    logits = hidden @ np.asarray(model["w2"]) + model["b2"]
    probabilities = np.exp(logits - logits.max(axis=1, keepdims=True))
    return probabilities / probabilities.sum(axis=1, keepdims=True)


# ---------------------------------------------------------------------------
# Session manager
# ---------------------------------------------------------------------------

class Busy(Exception):
    """Another capture, training run or live session is using the lights."""


class PositionManager:
    def __init__(self, network: vlc.VlcNetwork, data_dir: Path = DATA_DIR):
        self.network = network
        self.sessions_dir = data_dir / "sessions"
        self._lock = threading.Lock()
        self._session: Path | None = None
        self._job: dict | None = None
        self._last: dict | None = None
        self._live_stop = threading.Event()
        self._prediction: dict | None = None
        self._load_latest()

    def _load_latest(self) -> None:
        if self.sessions_dir.is_dir():
            sessions = sorted(p for p in self.sessions_dir.iterdir() if (p / "protocol.json").exists())
            if sessions:
                self._session = sessions[-1]

    # -- status -------------------------------------------------------------

    def status(self) -> dict:
        with self._lock:
            job, last, session = self._job, self._last, self._session
            prediction = self._prediction
        if prediction and prediction.get("status") == "live" \
                and time.time() - prediction["updated_at"] > LIVE_MAX_AGE_SECONDS:
            prediction = {**prediction, "status": "stale",
                          "reason": "Waiting for a fresh complete fingerprint"}
        return {
            "marks": [{"id": key, **mark} for key, mark in MARKS.items()],
            "default_frequency_hz": DEFAULT_FREQUENCY_HZ,
            "emitter_gpios": list(EMITTER_GPIOS),
            "scope": SCOPE,
            "session": self._session_summary(session) if session else None,
            "job": dict(job) if job else None,
            "last": last,
            "live": {"running": bool(job and job["kind"] == "live"), "prediction": prediction},
        }

    def _session_summary(self, folder: Path) -> dict:
        protocol = json.loads((folder / "protocol.json").read_text())
        rows = _read_jsonl(folder / "dataset.jsonl")
        counts = {key: {"train": 0, "test": 0} for key in MARKS}
        for row in rows:
            if row["label"] in counts:
                counts[row["label"]][row["split"]] += 1
        evaluation = folder / "evaluation.json"
        return {
            "id": folder.name,
            "created": protocol["created"],
            "frequency_hz": protocol["frequency_hz"],
            "channels": [{"key": key, "label": _channel_label(key)} for key in protocol.get("channels") or []],
            "reference": (folder / "reference.json").exists(),
            "counts": counts,
            "model": json.loads(evaluation.read_text()) if evaluation.exists() else None,
        }

    def busy(self) -> bool:
        with self._lock:
            return self._job is not None

    # -- actions ------------------------------------------------------------

    def new_session(self, frequency_hz: int) -> dict:
        if type(frequency_hz) is not int or not 1 <= frequency_hz <= 1000:
            raise ValueError("Frequency must be a whole number from 1 to 1000 Hz.")
        with self._lock:
            if self._job:
                raise Busy("Finish the current capture or stop live prediction first.")
            folder = self.sessions_dir / datetime.now().strftime("%Y%m%d-%H%M%S")
            folder.mkdir(parents=True, exist_ok=False)
            _write_json(folder / "protocol.json", {
                "created": _utc(), "frequency_hz": frequency_hz,
                "emitter_gpios": list(EMITTER_GPIOS), "ceiling_mac": vlc.CEILING_MAC,
                "marks": MARKS, "channels": None,
                "conditions": "One person; fixed scene and room lighting; reference with nobody inside.",
            })
            self._session, self._last, self._prediction = folder, None, None
        return self.status()

    def start_capture(self, label: str, split: str) -> dict:
        if split not in ("reference", "train", "test"):
            raise ValueError("Split must be reference, train or test.")
        if (split == "reference") != (label == "empty") or (label != "empty" and label not in MARKS):
            raise ValueError("Use 'empty' for the reference, or one of the marked positions.")
        with self._lock:
            if self._session is None:
                raise ValueError("Start a session first.")
            if self._job:
                raise Busy("Another capture or live prediction is running.")
            folder = self._session
            if split != "reference" and not (folder / "reference.json").exists():
                raise ValueError("Capture the empty-room reference first.")
            # Fingerprints are relative to the reference, so a changed scene
            # needs a new session rather than a replaced reference.
            if split == "reference" and _read_jsonl(folder / "dataset.jsonl"):
                raise ValueError("This session already has labelled captures; "
                                 "start a new session for a new reference.")
            self._job = {"kind": "capture", "label": label, "split": split,
                         "message": "Setting the ceiling LEDs", "started": _utc()}
        threading.Thread(target=self._run_capture, args=(folder, label, split),
                         daemon=True, name="vlc-capture").start()
        return self.status()

    def undo_last(self) -> dict:
        with self._lock:
            if self._job:
                raise Busy("Wait for the current capture to finish.")
            if self._session is None:
                raise ValueError("No session.")
            path = self._session / "dataset.jsonl"
            rows = _read_jsonl(path)
            if not rows:
                raise ValueError("There is no labelled capture to remove.")
            removed = rows.pop()
            path.write_text("".join(json.dumps(row) + "\n" for row in rows))
            _append_json(self._session / "captures.jsonl",
                         {"utc": _utc(), "removed_visit": removed["visit_id"]})
            self._last = {"ok": True, "at": _utc(),
                          "message": f"Removed {MARKS[removed['label']]['label']} ({removed['split']})."}
        return self.status()

    def train(self) -> dict:
        with self._lock:
            if self._job:
                raise Busy("Wait for the current capture to finish.")
            folder = self._session
        if folder is None:
            raise ValueError("Start a session first.")
        rows = _read_jsonl(folder / "dataset.jsonl")
        train = [row for row in rows if row["split"] == "train"]
        test = [row for row in rows if row["split"] == "test"]
        missing = [MARKS[key]["label"] for key in MARKS if key not in {row["label"] for row in train}]
        if missing:
            raise ValueError(f"Capture at least one training visit at: {', '.join(missing)}.")
        model = fit_model([row["features"] for row in train], [row["label"] for row in train])
        _write_json(folder / "model.json", model)

        def accuracy(selected: list[dict]) -> float | None:
            if not selected:
                return None
            predicted = predict_probabilities(model, [row["features"] for row in selected]).argmax(axis=1)
            truth = [model["classes"].index(row["label"]) for row in selected]
            return float(np.mean(np.asarray(truth) == predicted))

        evaluation = {"trained": _utc(), "train_count": len(train), "test_count": len(test),
                      "training_accuracy": accuracy(train), "test_accuracy": accuracy(test),
                      "note": "Test accuracy covers these separate marked-position visits only."}
        _write_json(folder / "evaluation.json", evaluation)
        with self._lock:
            self._last = {"ok": True, "at": _utc(), "message": "Model trained."}
        return self.status()

    def set_live(self, running: bool) -> dict:
        if not running:
            self._live_stop.set()
            return self.status()
        with self._lock:
            if self._job:
                raise Busy("Another capture or live prediction is running.")
            folder = self._session
            if folder is None or not (folder / "model.json").exists():
                raise ValueError("Train a model first.")
            self._live_stop.clear()
            self._job = {"kind": "live", "label": None, "split": None,
                         "message": "Setting the ceiling LEDs", "started": _utc()}
            self._prediction = {"status": "acquiring", "label": None, "position": None,
                                "scores": {}, "updated_at": None, "reason": "Collecting a fingerprint"}
        threading.Thread(target=self._run_live, args=(folder,), daemon=True, name="vlc-live").start()
        return self.status()

    # -- lights -------------------------------------------------------------

    def _current_lights(self) -> dict[int, int]:
        ceiling = self.network.ceiling()
        if ceiling is None or ceiling["status"] != "live":
            raise vlc.ControlError("The ceiling ESP is not reporting.")
        return {led["gpio"]: led["frequency_hz"] for led in ceiling["leds"] if led["gpio"] in EMITTER_GPIOS}

    def _with_ceiling(self, action, what: str):
        """Run `action`, retrying through brief Wi-Fi outages (about 20 s)."""
        error: Exception | None = None
        for _ in range(LIGHT_ATTEMPTS):
            try:
                return action()
            except vlc.ControlError as exc:
                error = exc
                self._progress(f"{what}: waiting for the ceiling ESP ({exc})")
                time.sleep(LIGHT_RETRY_SECONDS)
        raise vlc.ControlError(f"{error} Gave up after {LIGHT_ATTEMPTS} attempts.")

    def _read_lights(self) -> dict[int, int]:
        return self._with_ceiling(self._current_lights, "Reading the LEDs")

    def _set_lights(self, settings: dict[int, int], what: str = "Setting the LEDs") -> None:
        """Apply `settings`, skipping outputs already there. Each retry starts
        from the ESP's latest readback, so nothing is set twice."""
        def apply() -> None:
            current = self._current_lights()
            if set(settings) == set(vlc.LED_GPIOS) and len(set(settings.values())) == 1:
                if current != settings:
                    # One command for every LED.
                    self.network.set_frequency(vlc.CEILING_MAC, None, next(iter(settings.values())))
                return
            for gpio, hz in settings.items():
                if current.get(gpio) != hz:
                    self.network.set_frequency(vlc.CEILING_MAC, gpio, hz)
        self._with_ceiling(apply, what)

    def _progress(self, message: str) -> None:
        with self._lock:
            if self._job:
                self._job["message"] = message

    def _wait(self, seconds: float, stop: threading.Event | None) -> None:
        if stop is None:
            time.sleep(seconds)
        elif stop.wait(seconds):
            raise InterruptedError

    def _fingerprint(self, channels: list[str] | None, stop: threading.Event | None = None,
                     log: Path | None = None) -> tuple[list[str], list[float]]:
        """Collect from now until every channel has MIN_SAMPLES samples, for
        up to COLLECT_SECONDS. With no channel list (the reference), every
        fitted, reporting photodiode is used that gets there in time."""
        since = time.monotonic()
        deadline = since + COLLECT_SECONDS
        while True:
            stats = self.network.channel_statistics(since)
            if channels:
                candidates = channels
            else:
                candidates = sorted(k for k, s in stats.items() if s["installed"] and s["ok"])
            ready = [k for k in candidates if _ready(stats.get(k))]
            waiting = [k for k in candidates if k not in ready]
            if candidates and not waiting:
                return candidates, extract_features(stats, candidates)
            if time.monotonic() >= deadline:
                if not channels and ready:
                    return ready, extract_features(stats, ready)
                short = ", ".join(f"{_channel_label(k)} ({stats.get(k, {}).get('samples', 0):,} of {MIN_SAMPLES:,})"
                                  for k in waiting) or "no photodiode is reporting"
                reason = (f"Not enough samples after {COLLECT_SECONDS:.0f} s: {short}. "
                          "The Wi-Fi link to the ESPs is losing too many packets.")
                if log:
                    _append_json(log, {"utc": _utc(), "accepted": False, "reason": reason})
                raise ValueError(reason)
            lowest = min((stats.get(k, {}).get("samples", 0) for k in waiting), default=0)
            self._progress(f"Collecting samples: {min(99, lowest * 100 // MIN_SAMPLES)}% "
                           f"({len(waiting)} photodiode{'s' if len(waiting) != 1 else ''} still collecting)")
            self._wait(0.5, stop)

    # -- workers ------------------------------------------------------------

    def _run_capture(self, folder: Path, label: str, split: str) -> None:
        protocol = json.loads((folder / "protocol.json").read_text())
        log = folder / "captures.jsonl"
        original: dict[int, int] | None = None
        result: dict
        try:
            original = self._read_lights()
            self._set_lights({gpio: protocol["frequency_hz"] for gpio in EMITTER_GPIOS})
            self._progress("Letting the photodiodes settle")
            time.sleep(SETTLE_SECONDS)
            channels, raw = self._fingerprint(protocol.get("channels"), log=log)
            if split == "reference":
                protocol["channels"] = channels
                protocol["feature_order"] = [f"{key}:{stat}" for key in channels
                                             for stat in ("mean_mv", "rms_ac_mv")]
                _write_json(folder / "protocol.json", protocol)
                _write_json(folder / "reference.json", {"utc": _utc(), "mean": raw, "channels": channels})
                message = f"Empty-room reference saved from {len(channels)} photodiodes."
            else:
                reference = json.loads((folder / "reference.json").read_text())
                count = sum(1 for row in _read_jsonl(folder / "dataset.jsonl")
                            if row["label"] == label and row["split"] == split)
                row = {"utc": _utc(), "label": label, "split": split,
                       "visit_id": f"{split}-{label}-{count + 1:02d}",
                       "position_xz_m": [MARKS[label]["x"], MARKS[label]["z"]],
                       "raw_features": raw,
                       "features": (np.asarray(raw) - reference["mean"]).tolist()}
                _append_json(folder / "dataset.jsonl", row)
                message = f"{MARKS[label]['label']} {split} capture saved."
            _append_json(log, {"utc": _utc(), "label": label, "split": split, "accepted": True})
            result = {"ok": True, "message": message}
        except Exception as exc:  # noqa: BLE001 -- reported to the operator
            logger.warning("VLC capture failed: %s", exc)
            result = {"ok": False, "message": str(exc)}
        finally:
            if original:
                self._progress("Restoring the LEDs")
                try:
                    self._set_lights(original, "Restoring the LEDs")
                except Exception as exc:  # noqa: BLE001
                    result = {"ok": False, "message": f"{result['message']} Restoring the LEDs failed: {exc} "
                              "Set them back in the Ceiling LEDs table."}
        with self._lock:
            self._job, self._last = None, {**result, "at": _utc()}

    def _run_live(self, folder: Path) -> None:
        protocol = json.loads((folder / "protocol.json").read_text())
        reference = json.loads((folder / "reference.json").read_text())
        model = json.loads((folder / "model.json").read_text())
        stop = self._live_stop
        original: dict[int, int] | None = None
        failure: str | None = None
        try:
            original = self._read_lights()
            self._set_lights({gpio: protocol["frequency_hz"] for gpio in EMITTER_GPIOS})
            self._progress("Letting the photodiodes settle")
            self._wait(SETTLE_SECONDS, stop)
            while not stop.is_set():
                try:
                    _, raw = self._fingerprint(protocol["channels"], stop=stop)
                    scores = predict_probabilities(model, np.asarray(raw) - reference["mean"])[0]
                    best = model["classes"][int(scores.argmax())]
                    prediction = {"status": "live", "label": best,
                                  "position": {"x": MARKS[best]["x"], "z": MARKS[best]["z"]},
                                  "scores": dict(zip(model["classes"], scores.round(4).tolist())),
                                  "updated_at": time.time(), "reason": None}
                except ValueError as exc:
                    prediction = {"status": "unavailable", "label": None, "position": None,
                                  "scores": {}, "updated_at": time.time(), "reason": str(exc)}
                with self._lock:
                    self._prediction = prediction
        except InterruptedError:
            pass
        except Exception as exc:  # noqa: BLE001
            logger.warning("VLC live prediction failed: %s", exc)
            failure = str(exc)
        finally:
            if original:
                self._progress("Restoring the LEDs")
                try:
                    self._set_lights(original, "Restoring the LEDs")
                except Exception as exc:  # noqa: BLE001
                    failure = (f"{failure + ' ' if failure else ''}Restoring the LEDs failed: {exc} "
                               "Set them back in the Ceiling LEDs table.")
        with self._lock:
            self._job = None
            self._prediction = {"status": "stopped", "label": None, "position": None, "scores": {},
                                "updated_at": None, "reason": failure or "Live prediction stopped"}
            self._last = {"ok": failure is None, "at": _utc(),
                          "message": failure or "Live prediction stopped; LEDs restored."}


manager = PositionManager(vlc.network)
