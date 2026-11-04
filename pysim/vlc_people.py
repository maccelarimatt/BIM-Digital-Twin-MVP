"""
Camera people tracking in the VLC room, for comparison with the light-sensing
position estimate.

The foreground detector is ported from LightNet-Sense
(web/api/person_detection.py, Nidal Boorany and Talhah Patelia): their
classical detector, which needs no learned model. The camera geometry is
our own calibration (CameraCalibration below).

  1. Each ceiling-camera still (vlc_camera.py) is decoded and used as it
     comes, fisheye and all: the calibrated lens model gives every pixel its
     viewing ray in the room, so nothing is resampled or cropped at the
     edges. Only pixels looking into the room (floor to head height) count.
  2. It is compared with an empty-room camera reference. A robust global
     colour offset absorbs small exposure changes; shadow-like darkening
     cannot seed a person, and two-threshold connectivity plus morphology
     keeps whole bodies together.
  3. Each person is placed on the floor. Near the camera, the ray through
     the silhouette's distance-weighted core is cut at an effective body
     height of 1.2 m. Further out, where the camera sees people from the
     side, the feet (the silhouette's end nearest the camera) take over,
     which also places someone whose head is cut off by the frame edge.
  4. Constant-velocity Kalman tracks are confirmed over two frames and
     dropped after three frames of clear absence.
  5. Each track's heading is the direction it walks. Standing still close
     under the camera, where a body is seen from above, the shoulder line
     refines it (facing is across the shoulders; the walking direction
     settles which way). Otherwise the last heading is held, with its age.

Positions are good to about 0.1 to 0.2 m, and headings only when someone
has walked; a person who has stood still since appearing has none. Nothing
is invented when the camera, OpenCV or the reference is missing; the status
says which.

Tracking runs about twice a second, and only while someone has /api/vlc
open, so an idle twin adds no load to the Pi or the hotspot.
"""

from __future__ import annotations

import json
import logging
import math
import os
import threading
import time
from collections import deque
from copy import deepcopy
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from zipfile import BadZipFile

import numpy as np

import vlc_camera

try:
    import cv2
except ImportError:  # Optional: the rest of the VLC room works without it.
    cv2 = None

logger = logging.getLogger("pysim.vlc.people")

_REPO_ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.environ.get("VLC_DATA_DIR") or _REPO_ROOT / "data" / "vlc")
REFERENCE_PATH = DATA_DIR / "camera-reference.npz"
FRAME_SPACE = "raw calibrated fisheye frame"
TRACK_INTERVAL_SECONDS = 0.5
# Track only while a page is polling /api/vlc.
IDLE_AFTER_SECONDS = 15.0
INSTALL_HINT = "OpenCV is not installed on this host (sudo apt install python3-opencv)."


# ---------------------------------------------------------------------------
# Camera model
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class CameraCalibration:
    """OpenCV fisheye model of the ceiling camera at 960 x 720, and its pose
    in the room frame (west +X, up +Y, north +Z, metres, origin at the floor
    centre; the light-sensing marks use the same frame).

    Fitted on 29 October 2026 to a still of the empty room, against the room
    model's geometry: the two taped marks, the fire extinguisher, the
    north-east floor corner and the traced bases of the east and north walls
    (2.1 px RMS). The two concrete columns, left out of the fit, land on
    their model positions. The camera hangs 2.24 m above the floor, 0.35 m
    east and 0.43 m south of the room centre, tilted 8 degrees from straight
    down. Refit if the camera is moved or re-aimed.
    """
    name: str = "2026-10-29"
    width: int = 960
    height: int = 720
    focal: float = 354.31
    centre: tuple[float, float] = (506.10, 328.80)
    distortion: tuple[float, float, float, float] = (0.02118, 0.0, 0.0, 0.0)
    # Room to camera: Rodrigues rotation and translation.
    rotation: tuple[float, float, float] = (-1.31913, -1.20920, 1.32264)
    translation: tuple[float, float, float] = (-0.54930, 0.62176, 2.15393)


class CameraModel:
    """Viewing rays of the calibrated camera, per pixel, in the room frame."""

    def __init__(self, calibration: CameraCalibration = CameraCalibration()):
        self.calibration = calibration
        rotation, _ = cv2.Rodrigues(np.array(calibration.rotation, np.float64))
        self._rotation = rotation
        self.position = -rotation.T @ np.array(calibration.translation, np.float64)
        self.ground = self.position[[0, 2]]
        self._shape: tuple[int, int] | None = None
        self._rays: np.ndarray | None = None
        self._room_mask: np.ndarray | None = None

    def rays(self, shape) -> np.ndarray:
        """Room-frame direction of every pixel's ray (rows x columns x 3)."""
        height, width = shape[:2]
        if self._shape != (height, width):
            c = self.calibration
            if abs(width * c.height - height * c.width) > width:
                raise ValueError(f"camera frames are {width} x {height}; the calibration is for "
                                 f"{c.width} x {c.height}")
            scale = width / c.width
            intrinsic = np.array([[c.focal * scale, 0, c.centre[0] * scale],
                                  [0, c.focal * scale, c.centre[1] * scale], [0, 0, 1]])
            pixels = np.stack(np.meshgrid(np.arange(width, dtype=np.float64),
                                          np.arange(height, dtype=np.float64)), axis=-1)
            normalised = cv2.fisheye.undistortPoints(
                pixels.reshape(-1, 1, 2), intrinsic, np.array(c.distortion, np.float64)).reshape(-1, 2)
            camera_rays = np.column_stack([normalised, np.ones(len(normalised))])
            self._rays = (camera_rays @ self._rotation).reshape(height, width, 3).astype(np.float32)
            self._room_mask = None
            self._shape = (height, width)
        return self._rays

    def at_height(self, rays: np.ndarray, height: float) -> np.ndarray:
        """Room (x, z) where rays cross the horizontal plane at `height`;
        NaN for rays that do not reach it (pointing level or upwards)."""
        rays = np.asarray(rays, np.float64)
        with np.errstate(divide="ignore", invalid="ignore"):
            distance = (height - self.position[1]) / rays[..., 1]
        distance = np.where(rays[..., 1] < -1e-3, distance, np.nan)
        return self.ground + distance[..., None] * rays[..., [0, 2]]

    def room_mask(self, shape, config: "PersonConfig") -> np.ndarray:
        """Pixels whose ray passes over the room between the floor and head
        height: everything else (walls, tarps, beyond) cannot be a person
        in the room."""
        rays = self.rays(shape)
        if self._room_mask is None:
            inside = np.zeros(rays.shape[:2], bool)
            half_x = config.room_width / 2 + config.room_margin
            half_z = config.room_depth / 2 + config.room_margin
            for height in np.linspace(0, config.head_height, 5):
                p = self.at_height(rays, height)
                with np.errstate(invalid="ignore"):
                    inside |= (np.abs(p[..., 0]) <= half_x) & (np.abs(p[..., 1]) <= half_z)
            self._room_mask = inside
        return self._room_mask


# ---------------------------------------------------------------------------
# Floor position and body axis
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class PersonConfig:
    room_width: float = 3.93
    room_depth: float = 4.60
    # Silhouettes may reach this far past the walls (arms, leaning).
    room_margin: float = 0.15
    head_height: float = 1.9
    # Effective height of the silhouette core, not a person's measured height.
    effective_height: float = 1.20
    height_variation: float = 0.30
    # Beyond this floor distance from the camera, the feet take over from
    # the core (fully at twice it).
    foot_blend_from: float = 0.8
    # The shoulder line is only read this close under the camera, where a
    # body is seen from above rather than from the side.
    body_axis_within: float = 0.9
    # Shoulder width over body depth, seen from above, for a usable axis.
    body_axis_elongation: float = 1.3
    maximum_people: int = 10
    miss_confirmation_frames: int = 3
    stale_seconds: float = 3.0
    difference_threshold: float = 25.0
    minimum_area_fraction: float = 0.0015
    maximum_area_fraction: float = 0.16


def locate_person(region: np.ndarray, origin: tuple[int, int], cropped: bool,
                  camera: CameraModel, rays: np.ndarray, config: PersonConfig) -> dict | None:
    """Floor position (and, close under the camera, shoulder axis) of one
    silhouette. `region` is its mask inside its bounding box at `origin`."""
    ys, xs = np.nonzero(region)
    ys = ys + origin[1]
    xs = xs + origin[0]
    blob = rays[ys, xs]
    # A distance-weighted core is steadier than the centroid under swinging limbs.
    weights = cv2.distanceTransform(np.pad(region.astype(np.uint8), 1), cv2.DIST_L2, 5)[1:-1, 1:-1][region]
    core_pixel = (int(round(np.sum(ys * weights) / weights.sum())),
                  int(round(np.sum(xs * weights) / weights.sum())))
    core = camera.at_height(rays[core_pixel], config.effective_height)
    # The feet are the silhouette's end nearest the camera's floor point.
    floor = camera.at_height(blob, 0.0)
    floor = floor[np.isfinite(floor).all(axis=1)]
    if not np.isfinite(core).all() and not len(floor):
        return None
    foot = None
    if len(floor):
        reach = np.linalg.norm(floor - camera.ground, axis=1)
        foot = np.median(floor[reach <= np.percentile(reach, 8)], axis=0)
    camera_height = camera.position[1]
    if foot is None:
        blend = 0.0
    elif cropped or not np.isfinite(core).all():
        blend = 1.0
    else:
        distance = np.linalg.norm(core - camera.ground)
        blend = float(np.clip((distance - config.foot_blend_from) / config.foot_blend_from, 0, 1))
    position = foot if blend == 1.0 else core if blend == 0.0 else (1 - blend) * core + blend * foot
    reach = np.linalg.norm(position - camera.ground)
    # How far the position moves per height_variation of body height: the
    # core depends on it fully, the feet barely.
    sensitivity = reach * config.height_variation * (
        (1 - blend) / (camera_height - config.effective_height) + blend * 0.25 / camera_height)

    body_axis = None
    if not cropped and blend == 0.0 and reach <= config.body_axis_within:
        points = camera.at_height(blob[::max(1, len(blob) // 3000)], config.effective_height)
        points = points[np.isfinite(points).all(axis=1)]
        if len(points) >= 20:
            values, vectors = np.linalg.eigh(np.cov(points.T))
            if values[0] > 0 and values[1] / values[0] >= config.body_axis_elongation ** 2:
                # Facing is along the minor axis, across the shoulders.
                body_axis = vectors[:, 0]
    return {"position": {"x": float(position[0]), "y": 0.0, "z": float(position[1])},
            "heightSensitivityMetres": float(sensitivity),
            "footWeight": blend, "bodyAxis": body_axis}


# ---------------------------------------------------------------------------
# Tracking
# ---------------------------------------------------------------------------

def _assignment(costs: np.ndarray, miss_cost: float) -> list[tuple[int, int]]:
    """Exact minimum-cost association for at most ten candidates."""
    rows, columns = costs.shape

    @lru_cache(None)
    def solve(row, used):
        if row == rows:
            return 0., ()
        rest, pairs = solve(row + 1, used)
        best = (rest + miss_cost, pairs)
        for column in range(columns):
            if used & (1 << column) or not np.isfinite(costs[row, column]):
                continue
            rest, pairs = solve(row + 1, used | (1 << column))
            candidate = (rest + float(costs[row, column]), ((row, column),) + pairs)
            if candidate[0] < best[0]:
                best = candidate
        return best
    return list(solve(0, 0)[1])


# Walking: at least this far within the last two seconds, at this speed.
WALK_DISTANCE = 0.35
WALK_SPEED = 0.25


def _heading_json(vector: np.ndarray, source: str, age: float) -> dict:
    """Room-frame facing as a three.js rotation about +Y (a figure facing
    +Z turned by it) and a compass bearing (north 0, east 90)."""
    dx, dz = float(vector[0]), float(vector[1])
    return {"rotationY": math.atan2(dx, dz),
            "bearingDegrees": math.degrees(math.atan2(-dx, dz)) % 360,
            "source": source, "ageSeconds": round(age, 1)}


class _Track:
    def __init__(self, identifier, candidate, now):
        self.id = identifier
        self.filter = cv2.KalmanFilter(4, 2)
        self.filter.measurementMatrix = np.array([[1, 0, 0, 0], [0, 1, 0, 0]], np.float32)
        self.filter.measurementNoiseCov = np.eye(2, dtype=np.float32) * .025
        self.filter.errorCovPost = np.diag([.05, .05, 1., 1.]).astype(np.float32)
        p = candidate["position"]
        self.filter.statePost = np.array([[p["x"]], [p["z"]], [0.], [0.]], np.float32)
        self.last_seen = self.updated = now
        self.hits = 1
        self.missed_frames = 0
        self.candidate = candidate
        self.observed = True
        self.history: deque = deque([(now, p["x"], p["z"])], maxlen=12)
        self.heading: np.ndarray | None = None
        self.heading_source: str | None = None
        self.heading_at: float | None = None

    def predict(self, now):
        dt = max(.001, min(now - self.updated, 3.))
        self.filter.transitionMatrix = np.array(
            [[1, 0, dt, 0], [0, 1, 0, dt], [0, 0, 1, 0], [0, 0, 0, 1]], np.float32)
        noise = np.array([[dt * dt / 2, 0], [0, dt * dt / 2], [dt, 0], [0, dt]], np.float32)
        self.filter.processNoiseCov = noise @ noise.T * 2.
        self.filter.predict()
        self.updated = now
        self.observed = False

    def correct(self, candidate, now):
        p = candidate["position"]
        self.filter.correct(np.array([[p["x"]], [p["z"]]], np.float32))
        self.candidate = candidate
        self.last_seen = now
        self.hits += 1
        self.missed_frames = 0
        self.observed = True
        state = self.filter.statePost[:2, 0]
        self.history.append((now, float(state[0]), float(state[1])))
        self._update_heading(candidate, now)

    def _turn_to(self, direction, source, now, weight):
        direction = direction / np.linalg.norm(direction)
        if self.heading is not None:
            blended = (1 - weight) * self.heading + weight * direction
            # Opposite directions cancel: take the new one.
            direction = blended / np.linalg.norm(blended) if np.linalg.norm(blended) > 1e-3 else direction
        self.heading, self.heading_source, self.heading_at = direction, source, now

    def _update_heading(self, candidate, now):
        t, x, z = self.history[-1]
        recent = [h for h in self.history if t - h[0] <= 2.0]
        t0, x0, z0 = recent[0]
        moved = np.array([x - x0, z - z0])
        distance = float(np.linalg.norm(moved))
        if t - t0 >= 0.9 and distance >= WALK_DISTANCE and distance / (t - t0) >= WALK_SPEED:
            self._turn_to(moved, "walking", now, 0.6)
            return
        axis = candidate.get("bodyAxis")
        if axis is not None and self.heading is not None:
            # The shoulder line says which axis; the last heading says which way.
            self._turn_to(axis if axis @ self.heading >= 0 else -axis, "standing", now, 0.4)

    def serialise(self):
        state = self.filter.statePost[:, 0]
        return {"id": self.id,
                "position": {"x": float(state[0]), "y": 0., "z": float(state[1])},
                "heightSensitivityMetres": self.candidate["heightSensitivityMetres"],
                "visibility": "observed" if self.observed else "occluded",
                "lastSeenAt": self.last_seen, "missedFrames": self.missed_frames,
                "fromFeet": self.candidate["footWeight"] >= 0.5,
                "heading": None if self.heading is None else _heading_json(
                    self.heading, self.heading_source, self.updated - self.heading_at)}


def _inside(point, bbox):
    x, y, w, h = bbox
    return x <= point[0] <= x + w and y <= point[1] <= y + h


class PersonDetector:
    """Fixed-reference foreground detection with temporal association."""

    def __init__(self, reference_path: Path, config: PersonConfig = PersonConfig(),
                 camera: CameraModel | None = None):
        self.config = config
        self.camera = camera or CameraModel()
        self.path = Path(reference_path)
        self._lock = threading.RLock()
        self._tracks: list[_Track] = []
        self._merged: list[tuple] = []
        self._next_id = 1
        self._last_frame: float | None = None
        self._reference = None
        self._metadata: dict = {}
        self._signature = None
        self._orb = cv2.ORB_create(nfeatures=400)
        self._keypoints = []
        self._descriptors = None
        self._snapshot = {"status": "reference_required", "count": None, "updatedAt": None,
                          "tracks": [], "reason": "Empty-room camera reference required"}

    # -- publishing -----------------------------------------------------------

    def _publish(self, status, now, reason=None, *, count=None, tracks=None):
        self._snapshot = {"status": status, "count": count, "updatedAt": now,
                          "reason": reason, "tracks": tracks or []}

    def _confirmed_tracks(self):
        result = [track.serialise() for track in self._tracks if track.hits >= 2]
        for track in result:
            p = track["position"]
            p["x"] = float(np.clip(p["x"], -self.config.room_width / 2, self.config.room_width / 2))
            p["z"] = float(np.clip(p["z"], -self.config.room_depth / 2, self.config.room_depth / 2))
        return result

    def _mark_tracks_unobserved(self):
        for track in self._tracks:
            track.observed = False
        return self._confirmed_tracks()

    def unavailable(self, reason: str, status: str = "unavailable") -> None:
        with self._lock:
            tracks = self._mark_tracks_unobserved()
            self._publish(status, self._last_frame, reason, tracks=tracks)

    def snapshot(self, now: float | None = None) -> dict:
        now = time.time() if now is None else now
        with self._lock:
            result = deepcopy(self._snapshot)
        if result["status"] in ("live", "uncertain", "capacity_exceeded") and (
                result["updatedAt"] is None or now - result["updatedAt"] > self.config.stale_seconds):
            for track in result["tracks"]:
                track["visibility"] = "occluded"
            result.update(status="stale", count=None, reason="No recent camera observation")
        return result

    # -- association ----------------------------------------------------------

    def _update_tracks(self, candidates, ambiguous, now):
        if len(candidates) > self.config.maximum_people:
            self._publish("capacity_exceeded", now, "More foreground candidates than supported",
                          tracks=self._mark_tracks_unobserved())
            return
        # Latch unresolved merges: losing a track is not evidence that two
        # people became one. Release only after splitting or clearing.
        merged_indices = set()
        next_merged = []
        for box in self._merged:
            overlapping = [i for i, c in enumerate(candidates) if _inside(c["pixel"], box)]
            if len(overlapping) == 1:
                merged_indices.add(overlapping[0])
                next_merged.append(candidates[overlapping[0]]["bbox"])
        for i, candidate in enumerate(candidates):
            contained = [t for t in self._tracks
                         if t.hits >= 2 and _inside(t.candidate["pixel"], candidate["bbox"])]
            if len(contained) >= 2:
                merged_indices.add(i)
                next_merged.append(candidate["bbox"])
        self._merged = next_merged
        ambiguous |= bool(merged_indices)
        candidates = [c for i, c in enumerate(candidates) if i not in merged_indices]
        for track in self._tracks:
            track.predict(now)
        costs = np.full((len(self._tracks), len(candidates)), np.inf)
        for row, track in enumerate(self._tracks):
            predicted = track.filter.statePost[:2, 0]
            gate = .45 + 2.5 * (now - track.last_seen)
            for column, candidate in enumerate(candidates):
                p = candidate["position"]
                distance = np.linalg.norm(predicted - [p["x"], p["z"]])
                area_ratio = candidate["area"] / track.candidate["area"]
                if distance <= gate and .35 <= area_ratio <= 2.85:
                    costs[row, column] = distance / gate + .1 * abs(np.log(area_ratio))
        assigned = _assignment(costs, 1.5)
        for row, column in assigned:
            self._tracks[row].correct(candidates[column], now)
        assigned_tracks = {row for row, _ in assigned}
        used = {column for _, column in assigned}
        for column, candidate in enumerate(candidates):
            if column not in used:
                if len(self._tracks) >= self.config.maximum_people:
                    ambiguous = True
                    continue
                self._tracks.append(_Track(f"person-{self._next_id}", candidate, now))
                self._next_id += 1
        for row, track in enumerate(self._tracks[:len(costs)]):
            if row not in assigned_tracks:
                # Ambiguous frames cannot prove absence.
                track.missed_frames = 0 if ambiguous else track.missed_frames + 1
        self._tracks = [t for t in self._tracks if t.missed_frames < self.config.miss_confirmation_frames]
        confirmed = [t for t in self._tracks if t.hits >= 2]
        ambiguous |= any(t.hits < 2 or not t.observed for t in self._tracks)
        self._publish("uncertain" if ambiguous else "live", now,
                      "Foreground count is not resolved" if ambiguous else None,
                      count=None if ambiguous else len(confirmed), tracks=self._confirmed_tracks())

    # -- reference ------------------------------------------------------------

    def save_reference(self, frame: np.ndarray, source: str) -> dict:
        metadata = {"calibration": self.camera.calibration.name, "frameSpace": FRAME_SPACE,
                    "source": source, "captured": time.time()}
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_name(self.path.stem + ".tmp.npz")
        np.savez_compressed(tmp, reference=frame, metadata=json.dumps(metadata))
        tmp.replace(self.path)
        with self._lock:
            self._signature = None  # reload, and restart tracks against it
        return metadata

    def reference_info(self) -> dict | None:
        with self._lock:
            if not self._load_reference():
                return None
            return {"captured": self._metadata.get("captured"), "source": self._metadata.get("source")}

    def _load_reference(self) -> bool:
        try:
            stat = self.path.stat()
            signature = (stat.st_mtime_ns, stat.st_size)
            if signature == self._signature:
                return self._reference is not None
            with np.load(self.path, allow_pickle=False) as archive:
                reference = archive["reference"].copy()
                metadata = json.loads(str(archive["metadata"]))
            if reference.ndim != 3 or reference.shape[2] != 3 or reference.dtype != np.uint8:
                raise ValueError("invalid reference image")
            if metadata.get("frameSpace") != FRAME_SPACE or not isinstance(metadata.get("source"), str):
                raise ValueError("reference must use the raw calibrated frame")
            self._metadata, self._reference, self._signature = metadata, reference, signature
            self._tracks.clear()
            self._merged.clear()
            self._keypoints, self._descriptors = self._orb.detectAndCompute(
                cv2.cvtColor(reference, cv2.COLOR_BGR2GRAY), None)
            return True
        except (OSError, ValueError, KeyError, TypeError, BadZipFile, EOFError):
            self._reference = self._signature = None
            return False

    def _camera_moved(self, frame) -> bool:
        # Verify static feature coordinates; never warp or enrol a changed view.
        if self._descriptors is None or len(self._keypoints) < 12:
            return False
        keypoints, descriptors = self._orb.detectAndCompute(cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY), None)
        if descriptors is None:
            return False
        matches = cv2.BFMatcher(cv2.NORM_HAMMING).knnMatch(self._descriptors, descriptors, k=2)
        good = [p[0] for p in matches if len(p) == 2 and p[0].distance < .7 * p[1].distance]
        if len(good) < 12:
            return False
        before = np.float32([self._keypoints[m.queryIdx].pt for m in good])
        after = np.float32([keypoints[m.trainIdx].pt for m in good])
        matrix, inliers = cv2.estimateAffinePartial2D(before, after, method=cv2.RANSAC)
        if matrix is None or inliers.sum() < 10:
            return False
        corners = np.float32([[0, 0], [frame.shape[1], 0], [0, frame.shape[0]],
                              [frame.shape[1], frame.shape[0]]])
        shift = corners @ matrix[:, :2].T + matrix[:, 2] - corners
        return bool(np.max(np.linalg.norm(shift, axis=1)) > 4.)

    # -- detection ------------------------------------------------------------

    def process(self, frame: np.ndarray, *, source: str, now: float | None = None) -> None:
        now = time.time() if now is None else now
        with self._lock:
            if not self._load_reference():
                self._publish("reference_required", now, "Empty-room camera reference required",
                              tracks=self._mark_tracks_unobserved())
                return
            if (source != self._metadata["source"] or frame.shape != self._reference.shape
                    or self._metadata.get("calibration") != self.camera.calibration.name):
                self._publish("reference_mismatch", now,
                              "Camera source, frame size or calibration changed; recapture the reference",
                              tracks=self._mark_tracks_unobserved())
                return
            try:
                rays = self.camera.rays(frame.shape)
            except ValueError as exc:
                self._publish("unavailable", now, f"Camera calibration does not fit: {exc}",
                              tracks=self._mark_tracks_unobserved())
                return
            if self._last_frame is not None and now <= self._last_frame:
                return
            self._last_frame = now
            current = cv2.GaussianBlur(frame, (5, 5), 0).astype(np.float32)
            reference = cv2.GaussianBlur(self._reference, (5, 5), 0).astype(np.float32)
            delta = current - reference
            # A robust global channel offset absorbs modest exposure and white
            # balance changes without absorbing a standing person.
            offset = np.median(delta[::4, ::4], axis=(0, 1))
            difference = np.max(np.abs(delta - offset), axis=2)
            strong = (difference > self.config.difference_threshold).astype(np.uint8)
            corrected = current - offset
            attenuation = np.sum(corrected * reference, axis=2) / np.maximum(
                np.sum(reference * reference, axis=2), 1.)
            chromatic_residual = np.sqrt(np.mean(
                (corrected - attenuation[:, :, None] * reference) ** 2, axis=2))
            shadow = (attenuation > .35) & (attenuation < 1.) & (chromatic_residual < 10.)
            strong[shadow] = 0
            # Hysteresis grows reliable foreground through weaker clothing.
            weak = (difference > self.config.difference_threshold * .6).astype(np.uint8)
            close_size = max(3, int(frame.shape[1] / 120) | 1)
            weak = cv2.morphologyEx(weak, cv2.MORPH_CLOSE, np.ones((close_size, close_size), np.uint8))
            weak = cv2.morphologyEx(weak, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
            _, weak_labels, weak_stats, _ = cv2.connectedComponentsWithStats(weak)
            seed_counts = np.bincount(weak_labels[strong != 0], minlength=int(weak_labels.max()) + 1)
            supported = seed_counts >= frame.shape[0] * frame.shape[1] * self.config.minimum_area_fraction
            # A few chromatic edge pixels cannot turn a cast shadow into a person.
            supported &= seed_counts >= weak_stats[:, cv2.CC_STAT_AREA] * .20
            supported[0] = False
            mask = supported[weak_labels].astype(np.uint8) * 255
            mask[~self.camera.room_mask(frame.shape, self.config)] = 0
            if self._camera_moved(frame):
                self._publish("reference_mismatch", now,
                              "The camera view has moved; check the camera, then recapture the reference",
                              tracks=self._mark_tracks_unobserved())
                return
            if np.count_nonzero(mask) / mask.size > .35 or np.max(np.abs(offset)) > 50:
                self._publish("uncertain", now, "Large scene or lighting change since the reference",
                              tracks=self._mark_tracks_unobserved())
                return
            count, labels, stats, _ = cv2.connectedComponentsWithStats(mask)
            candidates = []
            ambiguous = False
            for label in range(1, count):
                x, y, w, h, area = stats[label]
                fraction = area / mask.size
                if fraction < self.config.minimum_area_fraction:
                    continue
                if fraction > self.config.maximum_area_fraction:
                    ambiguous = True
                    continue
                region = labels[y:y + h, x:x + w] == label
                # Cut off by the frame edge: the core is biased, so the feet place it.
                cropped = x <= 1 or y <= 1 or x + w >= frame.shape[1] - 1 or y + h >= frame.shape[0] - 1
                located = locate_person(region, (int(x), int(y)), cropped, self.camera, rays, self.config)
                if located is None:
                    ambiguous = True
                    continue
                position = located["position"]
                if (abs(position["x"]) > self.config.room_width / 2 + self.config.room_margin
                        or abs(position["z"]) > self.config.room_depth / 2 + self.config.room_margin):
                    ambiguous = True
                    continue
                pixel = (float(x + w / 2), float(y + h / 2))
                candidates.append({**located, "pixel": pixel,
                                   "bbox": tuple(int(v) for v in (x, y, w, h)), "area": int(area)})
            self._update_tracks(candidates, ambiguous, now)


# ---------------------------------------------------------------------------
# Service
# ---------------------------------------------------------------------------

class PeopleTracking:
    """Background tracker fed by the room camera, while someone is watching."""

    def __init__(self, camera: vlc_camera.RoomCamera, reference_path: Path = REFERENCE_PATH):
        self.camera = camera
        self.available = cv2 is not None
        self.detector = PersonDetector(reference_path) if self.available else None
        self._watched_at = 0.0
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._last_frame_at: float | None = None
        self._capture_lock = threading.Lock()

    def start(self) -> None:
        if not self.available:
            logger.info("Camera people tracking disabled: %s", INSTALL_HINT)
            return
        self._thread = threading.Thread(target=self._run, daemon=True, name="vlc-people")
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=2)

    def watched(self) -> None:
        self._watched_at = time.monotonic()

    def _frame(self) -> np.ndarray:
        """The newest camera still, decoded (BGR)."""
        jpeg, captured = self.camera.snapshot_with_time()
        if captured == self._last_frame_at:
            raise _SameFrame
        self._last_frame_at = captured
        frame = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR)
        if frame is None:
            raise vlc_camera.CameraError("The camera frame could not be decoded.")
        return frame

    def _run(self) -> None:
        while not self._stop.wait(TRACK_INTERVAL_SECONDS):
            if time.monotonic() - self._watched_at > IDLE_AFTER_SECONDS:
                continue
            try:
                frame = self._frame()
            except _SameFrame:
                continue
            except vlc_camera.CameraError as exc:
                self.detector.unavailable(f"Camera unavailable: {exc}")
                continue
            try:
                self.detector.process(frame, source=self.camera.url)
            except Exception as exc:  # noqa: BLE001 -- report, keep the loop alive
                logger.warning("People tracking failed: %s", exc)
                self.detector.unavailable(f"Tracking failed: {exc}")

    def capture_reference(self) -> dict:
        """Save the current (empty) room as the camera reference."""
        if not self.available:
            raise ValueError(INSTALL_HINT)
        with self._capture_lock:
            jpeg, _ = self.camera.snapshot_with_time(fresh=True)
            frame = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR)
            if frame is None:
                raise vlc_camera.CameraError("The camera frame could not be decoded.")
            self.detector.save_reference(frame, self.camera.url)
        return self.status()

    def status(self) -> dict:
        if not self.available:
            return {"available": False, "status": "unavailable", "reason": INSTALL_HINT,
                    "count": None, "tracks": [], "reference": None}
        return {"available": True, "reference": self.detector.reference_info(),
                **self.detector.snapshot()}


class _SameFrame(Exception):
    """The camera has not produced a newer still yet."""


people = PeopleTracking(vlc_camera.camera)
