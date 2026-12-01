"""
Camera-checked light sensing: the ceiling camera's people tracking labels
the VLC room's photodiode readings, so light-sensing position can be learnt
and, above all, checked against where the person really was.

The manual method (vlc_position.py) needs someone to stand on three taped
marks for hand-started captures, after an empty-room reference, under
lighting that must not change; it can only ever answer "which mark". Here
the camera does the labelling while someone simply uses the room:

  1. While recording, every second the photodiodes' mean and AC RMS over
     that second are stored with what the camera saw: nobody (an empty-room
     reading) or one person at a tracked floor position. Seconds when the
     camera is unsure, sees several people, or a photodiode is short of
     samples are skipped and counted.
  2. A reading is compared with the empty-room readings nearest in time,
     not one fixed reference, so slow lighting changes are absorbed. A
     photodiode stuck at a rail (the south board reads 0 mV) is left out.
  3. Evaluate: k-nearest-neighbour estimates of position (and of whether
     anybody is there) are tested against the camera on two-minute blocks
     of time held out in turn, so neighbouring seconds of the same walk
     cannot vouch for each other. The verdict compares the error with
     simply guessing the average position: light sensing is only useful
     if it beats that clearly.
  4. Live: with a model from the last evaluation, each second gets a
     light-sensing estimate, shown beside the camera's position and the
     distance between them.

The camera is the reference, not the truth: its tracker is good to about a
third of a metre, so errors below that are not resolved. Recordings of
people's positions stay on this host (data/ is not committed).
"""

from __future__ import annotations

import json
import logging
import math
import os
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

import vlc
import vlc_people

logger = logging.getLogger("pysim.vlc.camera_check")

_REPO_ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.environ.get("VLC_DATA_DIR") or _REPO_ROOT / "data" / "vlc") / "camera_check"

WINDOW_SECONDS = 1.0
# A window needs this share of the nominal 4,000 samples per photodiode.
MIN_SAMPLE_SHARE = 0.75
NOMINAL_RATE = 4000
# An empty room changes slowly: keep one empty reading in this many seconds.
EMPTY_EVERY_SECONDS = 5.0
# Readings are compared with up to this many empty readings, within this long.
BASELINE_COUNT = 12
BASELINE_SECONDS = 20 * 60
# A mean outside this range is a photodiode stuck at a rail, not light.
RAIL_LOW_MV, RAIL_HIGH_MV = 30.0, 3100.0
# Person labels from a track that moved further than this within the window are blurred.
MAX_SPREAD_M = 0.5
MAX_ROWS = 200_000
K_NEIGHBOURS = 9
BLOCK_SECONDS = 120.0
FOLDS = 5
# Evaluation subsamples to keep it quick on the Pi.
MAX_EVAL_PERSON, MAX_EVAL_EMPTY = 6000, 2000
# Enough to say anything.
MIN_PERSON, MIN_EMPTY, MIN_BLOCKS, MIN_CELLS = 300, 40, 4, 6
CELL_M = 0.5
ROOM_WIDTH, ROOM_DEPTH = vlc_people.PersonConfig.room_width, vlc_people.PersonConfig.room_depth
LIVE_HISTORY = 120


def _utc() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _label(key: str) -> str:
    mac, _, side = key.rpartition(":")
    return f"{vlc.RECEIVERS.get(mac, {}).get('wall', mac)} {side.upper()}"


def _write_json(path: Path, data) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=1, allow_nan=False) + "\n")
    tmp.replace(path)


# ---------------------------------------------------------------------------
# Features
# ---------------------------------------------------------------------------

def usable_channels(rows: list[dict]) -> list[str]:
    """Photodiodes present in nearly every reading and never stuck at a rail."""
    if not rows:
        return []
    counts: dict[str, int] = {}
    railed: set[str] = set()
    for row in rows:
        for key, (mean, _rms) in row["ch"].items():
            counts[key] = counts.get(key, 0) + 1
            if not RAIL_LOW_MV <= mean <= RAIL_HIGH_MV:
                railed.add(key)
    return sorted(k for k, n in counts.items() if n >= 0.95 * len(rows) and k not in railed)


def _vector(row: dict, channels: list[str]) -> np.ndarray | None:
    try:
        return np.array([v for key in channels for v in row["ch"][key]], dtype=float)
    except KeyError:
        return None


def relative_features(rows: list[dict], channels: list[str]) -> tuple[list[int], np.ndarray]:
    """Each reading minus the median of the empty-room readings nearest to it
    in time (never itself). Returns the indices of readings that had a
    baseline, and their features."""
    vectors = [_vector(r, channels) for r in rows]
    empty_idx = np.array([i for i, r in enumerate(rows) if r["kind"] == "empty" and vectors[i] is not None])
    if empty_idx.size == 0:
        return [], np.zeros((0, 2 * len(channels)))
    empty_t = np.array([rows[i]["t"] for i in empty_idx])
    empty_v = np.stack([vectors[i] for i in empty_idx])
    kept, features = [], []
    for i, row in enumerate(rows):
        if vectors[i] is None:
            continue
        gap = np.abs(empty_t - row["t"])
        candidates = np.flatnonzero((gap <= BASELINE_SECONDS) & (empty_idx != i))
        if candidates.size == 0:
            continue
        nearest = candidates[np.argsort(gap[candidates])[:BASELINE_COUNT]]
        kept.append(i)
        features.append(vectors[i] - np.median(empty_v[nearest], axis=0))
    return kept, np.array(features) if features else np.zeros((0, 2 * len(channels)))


def _scale(x: np.ndarray) -> np.ndarray:
    return np.maximum(x.std(axis=0), 1e-3)


def knn_estimate(train_x, train_pos, train_empty, scale, query_x, k=K_NEIGHBOURS):
    """Positions (N x 2, NaN when judged empty) and occupancy votes for the queries."""
    a = train_x / scale
    b = np.atleast_2d(query_x) / scale
    distances = ((b * b).sum(1)[:, None] - 2 * b @ a.T + (a * a).sum(1)[None, :])
    k = min(k, len(a))
    nearest = np.argpartition(distances, k - 1, axis=1)[:, :k]
    occupied = 1 - train_empty[nearest].mean(axis=1)
    positions = np.full((len(b), 2), np.nan)
    for row, idx in enumerate(nearest):
        people = idx[~train_empty[idx]]
        if people.size:
            weights = 1 / (np.sqrt(np.maximum(distances[row, people], 0)) + 1e-6)
            positions[row] = (train_pos[people] * weights[:, None]).sum(0) / weights.sum()
    return positions, occupied


def _position_only(train_x, train_pos, scale, query_x, k=K_NEIGHBOURS):
    """Position from person readings alone (the camera says somebody is there)."""
    return knn_estimate(train_x, train_pos, np.zeros(len(train_x), bool), scale, query_x, k)[0]


def evaluate(rows: list[dict], rng_seed: int = 7) -> dict:
    """Blocked cross-validation of light-sensing position and presence
    against the camera, and a model fitted on everything for live use."""
    channels = usable_channels(rows)
    person_rows = [r for r in rows if r["kind"] == "person" and r.get("spread", 0) <= MAX_SPREAD_M]
    empty_rows = [r for r in rows if r["kind"] == "empty"]
    railed = sorted({k for r in rows for k, (m, _) in r["ch"].items() if not RAIL_LOW_MV <= m <= RAIL_HIGH_MV})
    cells = {(int((r["x"] + ROOM_WIDTH / 2) // CELL_M), int((r["z"] + ROOM_DEPTH / 2) // CELL_M)) for r in person_rows}
    blocks = {int(r["t"] // BLOCK_SECONDS) for r in person_rows}
    base = {"evaluated": _utc(), "channels": [{"key": k, "label": _label(k)} for k in channels],
            "excluded": [{"key": k, "label": _label(k), "reason": "stuck at a rail"} for k in railed],
            "person_readings": len(person_rows), "empty_readings": len(empty_rows),
            "blocks": len(blocks), "cells": len(cells)}
    short = []
    if len(person_rows) < MIN_PERSON:
        short.append(f"{MIN_PERSON} seconds of one person in view (have {len(person_rows)})")
    if len(empty_rows) < MIN_EMPTY:
        short.append(f"{MIN_EMPTY} empty-room readings (have {len(empty_rows)})")
    if len(blocks) < MIN_BLOCKS:
        short.append(f"people seen in {MIN_BLOCKS} separate two-minute spells (have {len(blocks)})")
    if len(cells) < MIN_CELLS:
        short.append(f"{MIN_CELLS} different half-metre squares of the floor (have {len(cells)})")
    if not channels:
        short.append("at least one working photodiode")
    if short:
        return {**base, "verdict": "insufficient", "summary": "Not enough recorded yet: needs " + "; ".join(short) + "."}

    rng = np.random.default_rng(rng_seed)
    if len(person_rows) > MAX_EVAL_PERSON:
        person_rows = [person_rows[i] for i in sorted(rng.choice(len(person_rows), MAX_EVAL_PERSON, replace=False))]
    # Empty readings serve as baselines too, so keep them all up to the cap.
    if len(empty_rows) > MAX_EVAL_EMPTY:
        empty_rows = [empty_rows[i] for i in sorted(rng.choice(len(empty_rows), MAX_EVAL_EMPTY, replace=False))]
    data = sorted(person_rows + empty_rows, key=lambda r: r["t"])
    kept, x = relative_features(data, channels)
    used = [data[i] for i in kept]
    if sum(r["kind"] == "person" for r in used) < MIN_PERSON // 2:
        return {**base, "verdict": "insufficient",
                "summary": "Too few person readings have an empty-room reading within 20 minutes. "
                           "Leave the room empty for a minute now and then while recording."}
    is_empty = np.array([r["kind"] == "empty" for r in used])
    pos = np.array([[r.get("x", np.nan), r.get("z", np.nan)] for r in used])
    block_ids = sorted({int(r["t"] // BLOCK_SECONDS) for r in used})
    fold_of_block = {b: i % FOLDS for i, b in enumerate(block_ids)}
    folds = np.array([fold_of_block[int(r["t"] // BLOCK_SECONDS)] for r in used])

    errors, guess_errors, presence_hits, presence_total, presence_occupied = [], [], 0, 0, 0
    for fold in range(FOLDS):
        test, train = folds == fold, folds != fold
        train_people = train & ~is_empty
        test_people = test & ~is_empty
        if train_people.sum() < 20 or not test.any():
            continue
        scale = _scale(x[train])
        if test_people.any():
            estimate = _position_only(x[train_people], pos[train_people], scale, x[test_people])
            errors.extend(np.hypot(*(estimate - pos[test_people]).T))
            guess = pos[train_people].mean(axis=0)
            guess_errors.extend(np.hypot(*(guess - pos[test_people]).T))
        if (train & is_empty).sum() >= 5:
            _, occupied = knn_estimate(x[train], pos[train], is_empty[train], scale, x[test])
            presence_hits += int(((occupied >= 0.5) == ~is_empty[test]).sum())
            presence_total += int(test.sum())
            presence_occupied += int((~is_empty[test]).sum())
    if not errors:
        return {**base, "verdict": "insufficient", "summary": "The held-out spells had no person readings to test."}
    errors, guess_errors = np.array(errors), np.array(guess_errors)
    median, guess_median = float(np.median(errors)), float(np.median(guess_errors))
    ratio = median / guess_median if guess_median > 0 else 1.0
    occupied_share = float((~is_empty).mean())
    presence = presence_hits / presence_total if presence_total else None
    if ratio <= 0.6:
        verdict = "useful"
        summary = (f"Light sensing finds the person to within {median:.2f} m (median) of the camera, "
                   f"clearly better than guessing the average position ({guess_median:.2f} m).")
    elif ratio <= 0.85:
        verdict = "weak"
        summary = (f"Light sensing does somewhat better than guessing ({median:.2f} m against "
                   f"{guess_median:.2f} m): some position information, but coarse.")
    else:
        verdict = "none"
        summary = (f"Light sensing is no better than guessing the average position ({median:.2f} m "
                   f"against {guess_median:.2f} m): the photodiodes do not tell where the person is.")

    # How strongly each photodiode responds to a person, against its own
    # empty-room noise (mean level only).
    response = []
    for i, key in enumerate(channels):
        people_spread = float(np.std(x[~is_empty, 2 * i]))
        empty_spread = float(np.std(x[is_empty, 2 * i])) if is_empty.sum() > 2 else float("nan")
        shift = float(np.median(np.abs(x[~is_empty, 2 * i])))
        response.append({"key": key, "label": _label(key), "person_shift_mv": round(shift, 3),
                         "person_spread_mv": round(people_spread, 3),
                         "empty_noise_mv": round(empty_spread, 3) if math.isfinite(empty_spread) else None,
                         "ratio": round(people_spread / empty_spread, 2)
                         if math.isfinite(empty_spread) and empty_spread > 0 else None})

    model = {"channels": channels, "scale": _scale(x).tolist(), "x": x.round(4).tolist(),
             "pos": np.nan_to_num(pos).round(3).tolist(), "empty": is_empty.tolist(), "trained": _utc()}
    return {**base, "verdict": verdict, "summary": summary,
            "median_error_m": round(median, 3), "p80_error_m": round(float(np.percentile(errors, 80)), 3),
            "guess_median_error_m": round(guess_median, 3), "ratio": round(ratio, 3),
            "tested": int(len(errors)), "presence_accuracy": round(presence, 3) if presence is not None else None,
            "presence_tested": presence_total, "occupied_share": round(occupied_share, 3),
            # What always answering the commoner of "somebody" / "nobody" would score.
            "presence_baseline": round(max(presence_occupied, presence_total - presence_occupied) / presence_total, 3)
            if presence_total else None,
            "response": response, "model": model}


# ---------------------------------------------------------------------------
# Recorder and live estimate
# ---------------------------------------------------------------------------

class CameraCheck:
    def __init__(self, network: vlc.VlcNetwork, people: vlc_people.PeopleTracking, data_dir: Path = DATA_DIR):
        self.network, self.people = network, people
        self.dir = data_dir
        self.samples_path = data_dir / "samples.jsonl"
        self.state_path = data_dir / "state.json"
        self.evaluation_path = data_dir / "evaluation.json"
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._recording = False
        self._live = False
        self._counts = {"person": 0, "empty": 0}
        self._skipped: dict[str, int] = {}
        self._last_empty_at = 0.0
        self._last: dict | None = None
        self._cells: dict[tuple[int, int], int] = {}
        self._first_t: float | None = None
        self._last_t: float | None = None
        self._evaluation: dict | None = None
        self._model: dict | None = None
        self._recent_empty: list[tuple[float, np.ndarray]] = []
        self._estimate: dict | None = None
        self._live_errors: list[float] = []
        self._job: str | None = None
        self._load()

    # -- persistence ---------------------------------------------------------

    def _load(self) -> None:
        if self.state_path.exists():
            try:
                state = json.loads(self.state_path.read_text())
                self._recording, self._live = bool(state.get("recording")), bool(state.get("live"))
            except ValueError:
                pass
        for row in self._rows():
            self._count(row)
        if self.evaluation_path.exists():
            try:
                self._evaluation = json.loads(self.evaluation_path.read_text())
                self._model = self._evaluation.pop("model", None)
            except ValueError:
                pass
        if self._model is None:
            self._live = False

    def _rows(self) -> list[dict]:
        if not self.samples_path.exists():
            return []
        rows = []
        for line in self.samples_path.read_text().splitlines():
            try:
                rows.append(json.loads(line))
            except ValueError:
                continue  # a line cut short by a power loss
        return rows

    def _save_state(self) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        _write_json(self.state_path, {"recording": self._recording, "live": self._live})

    def _count(self, row: dict) -> None:
        self._counts[row["kind"]] = self._counts.get(row["kind"], 0) + 1
        self._first_t = row["t"] if self._first_t is None else self._first_t
        self._last_t = row["t"]
        if row["kind"] == "person":
            cell = (int((row["x"] + ROOM_WIDTH / 2) // CELL_M), int((row["z"] + ROOM_DEPTH / 2) // CELL_M))
            self._cells[cell] = self._cells.get(cell, 0) + 1

    # -- control -------------------------------------------------------------

    def start(self) -> None:
        if self._thread is None and self.people.available:
            self._thread = threading.Thread(target=self._run, daemon=True, name="vlc-camera-check")
            self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def set_recording(self, running: bool) -> dict:
        if running and not self.people.available:
            raise ValueError("Camera people tracking is not available on this host (OpenCV is missing).")
        with self._lock:
            if running and sum(self._counts.values()) >= MAX_ROWS:
                raise ValueError(f"The recording is full ({MAX_ROWS:,} readings). Clear it to start again.")
            self._recording = running
            self._save_state()
        return self.status()

    def set_live(self, running: bool) -> dict:
        with self._lock:
            if running and self._model is None:
                raise ValueError("Evaluate first: the live estimate uses the model from the last evaluation.")
            self._live = running
            self._estimate = None
            self._live_errors = []
            self._save_state()
        return self.status()

    def clear(self) -> dict:
        with self._lock:
            if self._job:
                raise ValueError("Wait for the evaluation to finish.")
            for path in (self.samples_path, self.evaluation_path):
                path.unlink(missing_ok=True)
            self._counts, self._skipped, self._cells = {"person": 0, "empty": 0}, {}, {}
            self._first_t = self._last_t = None
            self._evaluation = self._model = self._estimate = None
            self._live, self._live_errors, self._recent_empty = False, [], []
            self._save_state()
        return self.status()

    def run_evaluation(self) -> dict:
        with self._lock:
            if self._job:
                raise ValueError("An evaluation is already running.")
            self._job = "evaluating"
        try:
            result = evaluate(self._rows())
            model = result.pop("model", None)
            self.dir.mkdir(parents=True, exist_ok=True)
            _write_json(self.evaluation_path, {**result, **({"model": model} if model else {})})
            with self._lock:
                self._evaluation = result
                # An evaluation that could not fit a model keeps the previous one.
                if model is not None:
                    self._model = model
                    self._live_errors = []
        finally:
            with self._lock:
                self._job = None
        return self.status()

    # -- worker --------------------------------------------------------------

    def _skip(self, reason: str) -> None:
        self._skipped[reason] = self._skipped.get(reason, 0) + 1
        self._last = {"kind": "skipped", "reason": reason, "at": time.time()}

    @staticmethod
    def _camera_view(status: dict) -> tuple[str, dict | None, str | None]:
        """("empty" | "person" | "unsure", track, reason)."""
        if status.get("status") != "live":
            return "unsure", None, status.get("reason") or f"Camera tracking is {status.get('status')}"
        tracks = status.get("tracks") or []
        if status.get("count") == 0 and not tracks:
            return "empty", None, None
        if status.get("count") == 1 and len(tracks) == 1 and tracks[0].get("visibility") == "observed":
            return "person", tracks[0], None
        return "unsure", None, "The camera does not see exactly one person clearly"

    def _run(self) -> None:
        while not self._stop.is_set():
            with self._lock:
                active = self._recording or self._live
            if not active:
                self._stop.wait(1.0)
                continue
            self.people.watched()
            started = time.monotonic()
            before = self.people.status()
            if self._stop.wait(WINDOW_SECONDS):
                return
            after = self.people.status()
            stats = self.network.channel_statistics(started)
            try:
                self._window(before, after, stats)
            except Exception as exc:  # noqa: BLE001 -- keep recording
                logger.warning("Camera check window failed: %s", exc)
                self._skip(f"Internal error: {exc}")

    def _window(self, before: dict, after: dict, stats: dict) -> None:
        now = time.time()
        needed = MIN_SAMPLE_SHARE * NOMINAL_RATE * WINDOW_SECONDS
        channels = {key: [round(s["mean_mv"], 3), round(s["rms_ac_mv"], 3)]
                    for key, s in stats.items()
                    if s["installed"] and s["ok"] and s["samples"] >= needed and s["mean_mv"] is not None}
        short = [_label(k) for k, s in stats.items() if s["installed"] and k not in channels]
        view0, track0, why0 = self._camera_view(before)
        view1, track1, why1 = self._camera_view(after)
        if not channels:
            self._skip("No photodiode reported a full second")
            return
        row: dict | None = None
        if view0 == view1 == "empty":
            row = {"t": round(now, 2), "kind": "empty", "ch": channels}
        elif view0 == view1 == "person" and track0["id"] == track1["id"]:
            p0, p1 = track0["position"], track1["position"]
            row = {"t": round(now, 2), "kind": "person",
                   "x": round((p0["x"] + p1["x"]) / 2, 3), "z": round((p0["z"] + p1["z"]) / 2, 3),
                   "spread": round(math.hypot(p1["x"] - p0["x"], p1["z"] - p0["z"]), 3), "ch": channels}
        else:
            reason = why1 or why0 or "The camera's view changed during the second"
        with self._lock:
            recording, live = self._recording, self._live
            if row is not None and row["kind"] == "empty":
                vector = _vector(row, self._model["channels"]) if self._model else None
                if vector is not None:
                    self._recent_empty = [(t, v) for t, v in self._recent_empty if now - t <= BASELINE_SECONDS]
                    self._recent_empty.append((now, vector))
                    self._recent_empty = self._recent_empty[-BASELINE_COUNT * 4:]
            if live:
                self._live_estimate(row, channels, now, track1 if view1 == "person" else None, view1)
            if row is None:
                self._skip(reason)
                return
            if short:
                self._last = {"kind": row["kind"], "at": now, "note": f"Short of samples: {', '.join(short)}"}
            else:
                self._last = {"kind": row["kind"], "at": now, "note": None}
            if not recording:
                return
            if row["kind"] == "empty":
                if now - self._last_empty_at < EMPTY_EVERY_SECONDS:
                    return
                self._last_empty_at = now
            if sum(self._counts.values()) >= MAX_ROWS:
                self._recording = False
                self._save_state()
                return
            self.dir.mkdir(parents=True, exist_ok=True)
            with self.samples_path.open("a") as handle:
                handle.write(json.dumps(row, allow_nan=False) + "\n")
            self._count(row)

    def _live_estimate(self, row, channels, now, track, view) -> None:
        """One light-sensing estimate for this second (lock held)."""
        model = self._model
        camera = {"x": track["position"]["x"], "z": track["position"]["z"]} if track else None
        estimate = {"at": now, "camera": camera, "camera_view": view, "position": None,
                    "occupied": None, "error_m": None, "reason": None}
        vector = _vector({"ch": channels}, model["channels"])
        recent = [v for t, v in self._recent_empty if now - t <= BASELINE_SECONDS]
        if vector is None:
            estimate["reason"] = "A photodiode the model uses is not reporting"
        elif not recent:
            estimate["reason"] = ("No empty-room reading in the last 20 minutes to compare with: "
                                  "leave the room empty for a few seconds")
        else:
            features = vector - np.median(np.stack(recent[-BASELINE_COUNT:]), axis=0)
            train_x, train_pos = np.asarray(model["x"]), np.asarray(model["pos"])
            train_empty, scale = np.asarray(model["empty"], bool), np.asarray(model["scale"])
            _, occupied = knn_estimate(train_x, train_pos, train_empty, scale, features)
            position = _position_only(train_x[~train_empty], train_pos[~train_empty], scale, features)[0]
            estimate["occupied"] = round(float(occupied[0]), 2)
            estimate["position"] = {"x": round(float(position[0]), 3), "z": round(float(position[1]), 3)}
            if camera:
                error = math.hypot(position[0] - camera["x"], position[1] - camera["z"])
                estimate["error_m"] = round(error, 3)
                self._live_errors = (self._live_errors + [error])[-LIVE_HISTORY:]
        self._estimate = estimate

    # -- status --------------------------------------------------------------

    def status(self) -> dict:
        with self._lock:
            evaluation = dict(self._evaluation) if self._evaluation else None
            last = dict(self._last) if self._last else None
            if last:
                last["age_seconds"] = round(time.time() - last.pop("at"), 1)
            estimate = dict(self._estimate) if self._estimate else None
            if estimate:
                estimate["age_seconds"] = round(time.time() - estimate.pop("at"), 1)
            skipped = sorted(self._skipped.items(), key=lambda kv: -kv[1])[:4]
            return {
                "available": self.people.available,
                "recording": self._recording,
                "live": self._live,
                "job": self._job,
                "counts": dict(self._counts),
                "minutes": round((self._last_t - self._first_t) / 60, 1) if self._first_t else 0,
                "cells": [{"i": i, "j": j, "n": n} for (i, j), n in self._cells.items()],
                "cell_m": CELL_M, "room": {"width": ROOM_WIDTH, "depth": ROOM_DEPTH},
                "needs": {"person": MIN_PERSON, "empty": MIN_EMPTY, "cells": MIN_CELLS, "blocks": MIN_BLOCKS},
                "last": last,
                "skipped": [{"reason": r, "count": n} for r, n in skipped],
                "evaluation": evaluation,
                "has_model": self._model is not None,
                "estimate": estimate,
                "live_median_error_m": round(float(np.median(self._live_errors)), 3) if self._live_errors else None,
                "live_count": len(self._live_errors),
            }


check = CameraCheck(vlc.network, vlc_people.people)
