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
  2. It is compared with a background that starts as the empty-room camera
     reference. A robust global colour offset absorbs small exposure
     changes; shadow-like darkening cannot seed a person, and two-threshold
     connectivity plus morphology keeps whole bodies together. The monitor
     screen is ignored (its picture changes by itself).
  3. The background keeps up with the room. Pixels with nobody on them
     drift slowly towards each new frame (lighting), and anything that
     differs from the background but has not moved for a while and is not
     a tracked person (a chair or cable moved since the reference, a mug
     left on the desk) is folded into it. A new track only starts from a
     silhouette that is moving, since nobody appears in the room without
     walking in; a tracked person who sits still keeps their track.
  4. Each person is placed on the floor. Near the camera, the ray through
     the silhouette's distance-weighted core is cut at an effective body
     height of 1.2 m. Further out, where the camera sees people from the
     side, the feet (the silhouette's end nearest the camera) take over,
     which also places someone whose head is cut off by the frame edge.
  5. The room is used by one person at a time (PersonConfig.single_person),
     so at most one track is kept: it follows the silhouette nearest to
     where the person was, and every other silhouette is taken for
     something moved in the room. If the followed silhouette stops dead
     while another moves (the person left the chair behind), the moving one
     takes over. A constant-velocity Kalman track is confirmed once it has
     moved over several stills and dropped after three frames of absence
     (or six seconds unseen, whatever else is going on). Each reports how long it
     has stayed within a small circle (stillSeconds), which the room page
     uses to sit someone who has settled by the desk in the chair.
  6. Each track's heading is the direction it walks. Standing still close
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
from dataclasses import dataclass, replace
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
# The camera's pose after it turned on its mount (realign()); overrides
# CameraCalibration's pose when present.
POSE_PATH = DATA_DIR / "camera-pose.json"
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

    The lens (focal length, centre, distortion) was fitted on 29 October
    2026 to a still of the empty room. The camera turned by about 70
    degrees when its ribbon was reseated on 19 November, so its pose was
    refitted on 20 November 2026, with the lens kept, against the room
    model: the north-east floor corner, the fire extinguisher, the traced
    bases of the east and north walls and the two concrete columns (their
    centre lines and the floor edge nearest the camera). The camera hangs
    2.30 m above the floor, 0.16 m east and 0.34 m south of the room
    centre, tilted 8.5 degrees from straight down. Refit if the camera is
    moved or re-aimed.

    The camera hangs from a fixed point but turns on its mount when it is
    knocked (6 degrees between 20 and 23 November, 3 more by 24 November).
    A turn about its own centre is measured from fixed features in two stills
    (measure_turn) and applied to this pose, saved in POSE_PATH
    (current_calibration), so it needs neither a refit nor an empty room.
    """
    name: str = "2026-11-20"
    width: int = 960
    height: int = 720
    focal: float = 354.31
    centre: tuple[float, float] = (506.10, 328.80)
    distortion: tuple[float, float, float, float] = (0.02118, 0.0, 0.0, 0.0)
    # Room to camera: Rodrigues rotation and translation.
    rotation: tuple[float, float, float] = (-1.60276, -0.61278, 0.42780)
    translation: tuple[float, float, float] = (-0.39489, 0.48506, 2.24967)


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

    def project(self, points) -> np.ndarray:
        """Pixel positions of room-frame points (N x 3)."""
        c = self.calibration
        intrinsic = np.array([[c.focal, 0, c.centre[0]], [0, c.focal, c.centre[1]], [0, 0, 1]])
        pixels, _ = cv2.fisheye.projectPoints(
            np.asarray(points, np.float64).reshape(-1, 1, 3), np.array(c.rotation, np.float64),
            np.array(c.translation, np.float64), intrinsic, np.array(c.distortion, np.float64))
        return pixels.reshape(-1, 2)

    def ignore_mask(self, shape, boxes) -> np.ndarray:
        """Pixels showing any of the room-frame boxes ((x0, x1), (y0, y1),
        (z0, z1)), slightly widened."""
        height, width = shape[:2]
        scale = width / self.calibration.width
        mask = np.zeros((height, width), np.uint8)
        for (x0, x1), (y0, y1), (z0, z1) in boxes:
            corners = np.array([[x, y, z] for x in (x0, x1) for y in (y0, y1) for z in (z0, z1)])
            hull = cv2.convexHull((self.project(corners) * scale).astype(np.float32)).astype(np.int32)
            cv2.fillConvexPoly(mask, hull, 1)
        grow = max(3, int(round(8 * scale)) | 1)
        return cv2.dilate(mask, np.ones((grow, grow), np.uint8)).astype(bool)


def _lens(c: CameraCalibration) -> list:
    return [c.focal, list(c.centre), list(c.distortion)]


def saved_poses(path: Path = POSE_PATH) -> list[CameraCalibration]:
    """Every pose saved by realignment, oldest first; a file made for another
    lens calibration (or the code's own pose since changed) is ignored."""
    base = CameraCalibration()
    try:
        saved = json.loads(path.read_text())
        if saved.get("lens") != _lens(base) or saved.get("base") != base.name:
            logger.warning("Ignoring %s: it was made for another calibration", path)
            return []
        return [replace(base, name=str(p["name"]), rotation=tuple(float(v) for v in p["rotation"]),
                        translation=tuple(float(v) for v in p["translation"])) for p in saved["poses"]]
    except FileNotFoundError:
        return []
    except (OSError, ValueError, KeyError, TypeError) as exc:
        logger.warning("Ignoring the saved camera pose %s: %s", path, exc)
        return []


def current_calibration(path: Path = POSE_PATH) -> CameraCalibration:
    """CameraCalibration, with the pose of the latest realignment if saved."""
    poses = saved_poses(path)
    return poses[-1] if poses else CameraCalibration()


def calibration_named(name: str, path: Path = POSE_PATH) -> CameraCalibration | None:
    """The pose a reference was captured with, by its name."""
    for calibration in [CameraCalibration(), *saved_poses(path)]:
        if calibration.name == name:
            return calibration
    return None


def save_pose(calibration: CameraCalibration, details: dict, path: Path = POSE_PATH) -> None:
    base = CameraCalibration()
    poses = [{"name": c.name, "rotation": list(c.rotation), "translation": list(c.translation)}
             for c in saved_poses(path)]
    poses.append({"name": calibration.name, "rotation": list(calibration.rotation),
                  "translation": list(calibration.translation), **details})
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps({"lens": _lens(base), "base": base.name, "poses": poses[-20:]}, indent=1) + "\n")
    tmp.replace(path)


class TurnError(ValueError):
    """The turn between two stills could not be measured reliably."""


# A turn is only trusted with this many fixed features agreeing to this angle.
TURN_MIN_INLIERS = 25
TURN_MAX_RESIDUAL_DEGREES = 0.5
# Smaller turns are noise.
TURN_MIN_DEGREES = 0.15


def _unit_rays(camera: "CameraModel", points: np.ndarray) -> np.ndarray:
    c = camera.calibration
    intrinsic = np.array([[c.focal, 0, c.centre[0]], [0, c.focal, c.centre[1]], [0, 0, 1]])
    normalised = cv2.fisheye.undistortPoints(points.reshape(-1, 1, 2).astype(np.float64), intrinsic,
                                             np.array(c.distortion, np.float64)).reshape(-1, 2)
    rays = np.column_stack([normalised, np.ones(len(normalised))])
    return rays / np.linalg.norm(rays, axis=1, keepdims=True)


def _kabsch(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    """The rotation R with b ~ R a, for rows of unit vectors."""
    u, _, vt = np.linalg.svd(a.T @ b)
    sign = np.sign(np.linalg.det(vt.T @ u.T))
    return vt.T @ np.diag([1., 1., sign]) @ u.T


def measure_turn(camera: "CameraModel", before: np.ndarray, after: np.ndarray, seed: int = 0) -> dict:
    """How the camera turned about its own centre between two stills of the
    same size: matched features (SIFT) become viewing rays through the lens
    model, and RANSAC keeps the rotation most of the fixed room agrees on
    (people and moved objects disagree). Raises TurnError if too few agree,
    e.g. when the camera moved rather than turned, or the room is dark."""
    if before.shape != after.shape:
        raise TurnError("The two stills differ in size")
    scale = before.shape[1] / camera.calibration.width
    sift = cv2.SIFT_create(4000)
    kp_a, des_a = sift.detectAndCompute(cv2.cvtColor(before, cv2.COLOR_BGR2GRAY), None)
    kp_b, des_b = sift.detectAndCompute(cv2.cvtColor(after, cv2.COLOR_BGR2GRAY), None)
    if des_a is None or des_b is None:
        raise TurnError("No features found; is the room lit?")
    pairs = cv2.BFMatcher().knnMatch(des_a, des_b, k=2)
    good = [p[0] for p in pairs if len(p) == 2 and p[0].distance < .75 * p[1].distance]
    if len(good) < TURN_MIN_INLIERS:
        raise TurnError(f"Only {len(good)} features matched between the stills")
    a = _unit_rays(camera, np.array([kp_a[m.queryIdx].pt for m in good]) / scale)
    b = _unit_rays(camera, np.array([kp_b[m.trainIdx].pt for m in good]) / scale)
    rng = np.random.default_rng(seed)
    threshold = math.radians(.4)
    best = None
    for _ in range(1500):
        pick = rng.choice(len(a), 3, replace=False)
        rotation = _kabsch(a[pick], b[pick])
        inliers = np.arccos(np.clip(np.sum(b * (a @ rotation.T), axis=1), -1, 1)) < threshold
        if best is None or inliers.sum() > best.sum():
            best = inliers
    rotation = _kabsch(a[best], b[best])
    residual = np.degrees(np.arccos(np.clip(np.sum(b[best] * (a[best] @ rotation.T), axis=1), -1, 1)))
    result = {"rotation": rotation, "matches": len(good), "inliers": int(best.sum()),
              "residual_degrees": round(float(np.median(residual)), 3),
              "turn_degrees": round(float(np.degrees(np.linalg.norm(cv2.Rodrigues(rotation)[0]))), 2)}
    if result["inliers"] < TURN_MIN_INLIERS or result["residual_degrees"] > TURN_MAX_RESIDUAL_DEGREES:
        raise TurnError(f"Only {result['inliers']} of {len(good)} matched features agree on a turn "
                        f"(median {result['residual_degrees']} degrees off): the camera may have "
                        "moved rather than turned, and its pose needs refitting")
    return result


def turned_calibration(calibration: CameraCalibration, rotation: np.ndarray, name: str) -> CameraCalibration:
    """The pose after the camera turned by `rotation` (camera frame, old to
    new) about its own centre, which stays put."""
    old, _ = cv2.Rodrigues(np.array(calibration.rotation, np.float64))
    new = rotation @ old
    translation = rotation @ np.array(calibration.translation, np.float64)
    return replace(calibration, name=name, rotation=tuple(float(v) for v in cv2.Rodrigues(new)[0].ravel()),
                   translation=tuple(float(v) for v in translation))


def turn_image(camera: "CameraModel", image: np.ndarray, rotation: np.ndarray,
               fill: np.ndarray | None = None) -> np.ndarray:
    """`image` as the camera would have seen it after turning by `rotation`;
    pixels it could not have seen come from `fill` (or stay black)."""
    height, width = image.shape[:2]
    c = camera.calibration
    scale = width / c.width
    intrinsic = np.array([[c.focal * scale, 0, c.centre[0] * scale], [0, c.focal * scale, c.centre[1] * scale], [0, 0, 1]])
    distortion = np.array(c.distortion, np.float64)
    grid = np.stack(np.meshgrid(np.arange(width, dtype=np.float64), np.arange(height, dtype=np.float64)), -1)
    normalised = cv2.fisheye.undistortPoints(grid.reshape(-1, 1, 2), intrinsic, distortion).reshape(-1, 2)
    rays = np.column_stack([normalised, np.ones(len(normalised))]) @ rotation  # new camera -> old camera
    ahead = rays[:, 2] > 1e-6
    source = np.full((len(rays), 2), -1.)
    if ahead.any():
        source[ahead] = cv2.fisheye.projectPoints(rays[ahead].reshape(-1, 1, 3), np.zeros(3), np.zeros(3),
                                                  intrinsic, distortion)[0].reshape(-1, 2)
    maps = source.reshape(height, width, 2).astype(np.float32)
    turned = cv2.remap(image, maps[..., 0], maps[..., 1], cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT)
    if fill is not None:
        outside = ((maps[..., 0] < 0) | (maps[..., 1] < 0) | (maps[..., 0] > width - 1) | (maps[..., 1] > height - 1))
        turned[outside] = fill[outside]
    return turned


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
    # The room is used by one person at a time: track at most one, and treat
    # every other silhouette as something moved in the room (it joins the
    # background once it settles). False tracks several people.
    single_person: bool = True
    # One person: if the tracked silhouette has been wholly still this long
    # while another is moving, the moving one is the person.
    switch_after_seconds: float = 8.0
    maximum_people: int = 10
    miss_confirmation_frames: int = 3
    stale_seconds: float = 3.0
    difference_threshold: float = 25.0
    minimum_area_fraction: float = 0.0015
    maximum_area_fraction: float = 0.16
    # Room-frame boxes whose pixels are never a person: the monitor's
    # screen, whose picture changes by itself (see frontend/src/vlcRoomDesk.ts;
    # placed from the camera on 20 November 2026).
    ignore_boxes: tuple = (((0.26, 0.40), (0.82, 1.22), (-0.60, 0.04)),)
    # A pixel has moved when it changes this much from the previous still.
    motion_threshold: float = 18.0
    # A new track needs this share of its silhouette to have moved within
    # the last motion_window seconds.
    motion_window: float = 2.0
    moving_fraction: float = 0.03
    # A track is confirmed once its silhouette has moved between stills this
    # many times (a person walking in), so an object that changes once (set
    # down, knocked) never becomes a person. Until then it is dropped after
    # unconfirmed_idle_seconds without moving.
    confirm_moves: int = 3
    unconfirmed_idle_seconds: float = 4.0
    # A track hidden in a merged silhouette is kept this long.
    merge_hold_seconds: float = 4.0
    # Whatever the frames say, a track not seen for this long ends.
    max_unseen_seconds: float = 6.0
    # Untracked foreground that has not moved for this long joins the background.
    absorb_after_seconds: float = 15.0
    # A track whose silhouette has not moved at all for this long is an
    # object it latched onto (a chair rolled back as someone stood up), not
    # a person: it joins the background and the track ends.
    parked_after_seconds: float = 120.0
    # Share of a silhouette that must be still for those two rules.
    still_fraction: float = 0.97
    # Background pixels with nobody on them follow each frame this much (lighting drift).
    background_rate: float = 0.02
    # A whole-scene change that stays still this long becomes the new background.
    rebaseline_after_seconds: float = 10.0
    # A track is still while it stays within this radius.
    still_radius: float = 0.25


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
        self.moves = int(candidate.get("movingNow", True))
        self.last_moved = now
        self.missed_frames = 0
        self.candidate = candidate
        self.observed = True
        self.history: deque = deque([(now, p["x"], p["z"])], maxlen=12)
        self.heading: np.ndarray | None = None
        self.heading_source: str | None = None
        self.heading_at: float | None = None
        # Where and since when the track has stayed within still_radius.
        self.still_at = np.array([p["x"], p["z"]])
        self.still_since = now

    def confirmed(self, moves_needed: int) -> bool:
        return self.hits >= 2 and self.moves >= moves_needed

    def predict(self, now):
        if now - self.last_seen > 1.0:
            # Unseen: assume it stopped where it was last seen, rather than
            # coasting on (out of the room, as phantoms used to).
            self.filter.statePost[2:] = 0
        dt = max(.001, min(now - self.updated, 3.))
        self.filter.transitionMatrix = np.array(
            [[1, 0, dt, 0], [0, 1, 0, dt], [0, 0, 1, 0], [0, 0, 0, 1]], np.float32)
        noise = np.array([[dt * dt / 2, 0], [0, dt * dt / 2], [dt, 0], [0, dt]], np.float32)
        self.filter.processNoiseCov = noise @ noise.T * 2.
        self.filter.predict()
        self.updated = now
        self.observed = False

    def correct(self, candidate, now, still_radius=0.25):
        p = candidate["position"]
        self.filter.correct(np.array([[p["x"]], [p["z"]]], np.float32))
        self.candidate = candidate
        self.last_seen = now
        self.hits += 1
        if candidate.get("movingNow", True):
            self.moves += 1
            self.last_moved = now
        self.missed_frames = 0
        self.observed = True
        state = self.filter.statePost[:2, 0]
        self.history.append((now, float(state[0]), float(state[1])))
        if np.linalg.norm(state - self.still_at) > still_radius:
            self.still_at, self.still_since = state.astype(np.float64).copy(), now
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
                "stillSeconds": round(self.last_seen - self.still_since, 1),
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
        self.camera = camera or CameraModel(current_calibration())
        self.path = Path(reference_path)
        self.pose_path = POSE_PATH
        self._lock = threading.RLock()
        self._tracks: list[_Track] = []
        self._next_id = 1
        self._last_frame: float | None = None
        self._reference = None
        self._background: np.ndarray | None = None
        self._previous: np.ndarray | None = None
        self._last_motion: np.ndarray | None = None
        self._scene_change_since: float | None = None
        self._ignore: np.ndarray | None = None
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
        result = [track.serialise() for track in self._tracks if track.confirmed(self.config.confirm_moves)]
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

    def _update_single(self, candidates, ambiguous, now, absorb):
        """One person in the room: follow one silhouette, the nearest to
        where they were; anything else is the room, not a person."""
        cfg = self.config
        moves = cfg.confirm_moves
        track = self._tracks[0] if self._tracks else None
        chosen = None
        if track is not None:
            track.predict(now)
            predicted = track.filter.statePost[:2, 0]
            gate = .6 + 2.5 * (now - track.last_seen)
            distances = [np.linalg.norm(predicted - [c["position"]["x"], c["position"]["z"]]) for c in candidates]
            near = [i for i, d in enumerate(distances) if d <= gate]
            if near:
                chosen = candidates[min(near, key=lambda i: distances[i])]
            others_moving = [c for c in candidates if c is not chosen and c["movingNow"]]
            if chosen is not None and chosen["stillFor"] >= cfg.parked_after_seconds:
                # Followed something that never moves: not a person.
                absorb.append(chosen["region"])
                track = chosen = None
            elif ((chosen is None or chosen["stillFor"] >= cfg.switch_after_seconds)
                  and others_moving and track.confirmed(moves)):
                # Latched onto the chair (say) while the person walked off.
                track = chosen = None
            elif chosen is not None:
                track.correct(chosen, now, cfg.still_radius)
            else:
                track.missed_frames += 1
            half_x = cfg.room_width / 2 + cfg.room_margin
            half_z = cfg.room_depth / 2 + cfg.room_margin
            if track is not None and (
                    track.missed_frames >= cfg.miss_confirmation_frames
                    or now - track.last_seen >= cfg.max_unseen_seconds
                    or (not track.confirmed(moves) and now - track.last_moved >= cfg.unconfirmed_idle_seconds)
                    or abs(track.filter.statePost[0, 0]) > half_x or abs(track.filter.statePost[1, 0]) > half_z):
                track = None
        if track is None:
            moving = [c for c in candidates if c is not chosen and c["moving"]]
            if moving:
                # Nobody appears without moving; the biggest moving silhouette is them.
                start = max(moving, key=lambda c: c["area"])
                track = _Track(f"person-{self._next_id}", start, now)
                self._next_id += 1
                chosen = start
        self._tracks = [track] if track is not None else []
        for candidate in candidates:
            if (candidate is not chosen and not candidate["moving"]
                    and candidate["stillFor"] >= cfg.absorb_after_seconds):
                absorb.append(candidate["region"])
        confirmed = track is not None and track.confirmed(moves)
        # Unplaceable foreground only leaves the count open while nobody is seen.
        if (track is not None and not confirmed) or (ambiguous and not (confirmed and track.observed)):
            self._publish("uncertain", now, "Foreground count is not resolved", tracks=self._confirmed_tracks())
        else:
            self._publish("live", now, None, count=int(confirmed), tracks=self._confirmed_tracks())

    def _update_tracks(self, candidates, ambiguous, now, absorb):
        """Associate candidates with tracks. Regions (slices, masks) of
        foreground that should join the background are appended to `absorb`."""
        if self.config.single_person:
            self._update_single(candidates, ambiguous, now, absorb)
            return
        if len(candidates) > self.config.maximum_people:
            absorb.extend(c["region"] for c in candidates
                          if not c["moving"] and c["stillFor"] >= self.config.absorb_after_seconds)
            self._publish("capacity_exceeded", now, "More foreground candidates than supported",
                          tracks=self._mark_tracks_unobserved())
            return
        # Merges: one silhouette over two or more tracks (people side by
        # side, or a person and the chair they pushed in). The silhouette
        # goes to the best-matching track as usual; the others are held,
        # not missed, for merge_hold_seconds in case they split again, and
        # are dropped after that.
        held = set()
        for candidate in candidates:
            contained = [t for t in self._tracks
                         if t.confirmed(self.config.confirm_moves) and _inside(t.candidate["pixel"], candidate["bbox"])]
            if len(contained) >= 2:
                held.update(id(t) for t in contained)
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
        parked = set()
        for row, column in assigned:
            if candidates[column]["stillFor"] >= self.config.parked_after_seconds:
                parked.add(row)
                absorb.append(candidates[column]["region"])
                continue
            self._tracks[row].correct(candidates[column], now, self.config.still_radius)
        assigned_tracks = {row for row, _ in assigned}
        used = {column for _, column in assigned}
        for column, candidate in enumerate(candidates):
            if column not in used:
                if not candidate["moving"]:
                    # Nobody appears without moving: something moved since
                    # the background, or a person's ghost. It joins the
                    # background once it has stayed still for a while.
                    if candidate["stillFor"] >= self.config.absorb_after_seconds:
                        absorb.append(candidate["region"])
                    continue
                if len(self._tracks) >= self.config.maximum_people:
                    ambiguous = True
                    continue
                self._tracks.append(_Track(f"person-{self._next_id}", candidate, now))
                self._next_id += 1
        for row, track in enumerate(self._tracks[:len(costs)]):
            if row not in assigned_tracks:
                # Ambiguous frames cannot prove absence, nor can a merge, for a while.
                if id(track) in held and now - track.last_seen < self.config.merge_hold_seconds:
                    ambiguous = True
                    track.missed_frames = 0
                else:
                    track.missed_frames = 0 if ambiguous else track.missed_frames + 1
        moves = self.config.confirm_moves
        half_x = self.config.room_width / 2 + self.config.room_margin
        half_z = self.config.room_depth / 2 + self.config.room_margin
        self._tracks = [t for row, t in enumerate(self._tracks)
                        if t.missed_frames < self.config.miss_confirmation_frames and row not in parked
                        and (t.confirmed(moves) or now - t.last_moved < self.config.unconfirmed_idle_seconds)
                        # However unsure the frames, a track unseen this long is gone,
                        and now - t.last_seen < self.config.max_unseen_seconds
                        # and nobody is outside the room.
                        and abs(t.filter.statePost[0, 0]) <= half_x and abs(t.filter.statePost[1, 0]) <= half_z]
        confirmed = [t for t in self._tracks if t.confirmed(moves)]
        ambiguous |= any(not t.confirmed(moves) or not t.observed for t in self._tracks)
        self._publish("uncertain" if ambiguous else "live", now,
                      "Foreground count is not resolved" if ambiguous else None,
                      count=None if ambiguous else len(confirmed), tracks=self._confirmed_tracks())

    # -- reference ------------------------------------------------------------

    def save_reference(self, frame: np.ndarray, source: str, extra: dict | None = None) -> dict:
        metadata = {"calibration": self.camera.calibration.name, "frameSpace": FRAME_SPACE,
                    "source": source, "captured": time.time(), **(extra or {})}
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
            return {"captured": self._metadata.get("captured"), "source": self._metadata.get("source"),
                    "calibration": self._metadata.get("calibration"),
                    "turned": self._metadata.get("turned")}

    def _turn_from_reference(self, frame: np.ndarray) -> tuple[dict, CameraCalibration]:
        """How the camera turned since the reference, and the pose it was taken with."""
        if not self._load_reference():
            raise ValueError("There is no camera reference yet: capture one with nobody in the room.")
        if frame.shape != self._reference.shape:
            raise ValueError("The camera's frame size changed: capture a new reference with nobody in the room.")
        base = calibration_named(self._metadata.get("calibration", ""), self.pose_path)
        if base is None:
            raise ValueError("The reference was taken with a camera pose that is no longer known: "
                             "capture a new reference with nobody in the room.")
        return measure_turn(CameraModel(base), self._reference, frame), base

    def _use_pose(self, calibration: CameraCalibration, turn: dict, based_on: str) -> None:
        save_pose(calibration, {"based_on": based_on, "turn_degrees": turn["turn_degrees"],
                                "inliers": turn["inliers"], "residual_degrees": turn["residual_degrees"],
                                "saved": time.strftime("%Y-%m-%dT%H:%M:%S%z")}, self.pose_path)
        self.camera = CameraModel(calibration)
        self._ignore = None
        logger.info("Camera pose %s: turned %.2f degrees from %s", calibration.name, turn["turn_degrees"], based_on)

    def realign(self, frame: np.ndarray, source: str) -> dict:
        """After the camera turned on its mount: measure the turn against the
        reference, update the pose, and turn the reference to match, so
        tracking resumes without an empty room. Pixels the reference never
        saw are taken from this frame."""
        with self._lock:
            turn, base = self._turn_from_reference(frame)
            summary = {k: turn[k] for k in ("turn_degrees", "inliers", "matches", "residual_degrees")}
            if turn["turn_degrees"] < TURN_MIN_DEGREES and base.name == self.camera.calibration.name:
                return {"turned": False, **summary}
            calibration = turned_calibration(base, turn["rotation"], time.strftime("%Y-%m-%dT%H:%M:%S"))
            turned = turn_image(CameraModel(base), self._reference, turn["rotation"], fill=frame)
            self._use_pose(calibration, turn, base.name)
            self.save_reference(turned, source, {"turned": turn["turn_degrees"]})
            return {"turned": True, "pose": calibration.name, **summary}

    def save_checked_reference(self, frame: np.ndarray, source: str) -> dict:
        """Save a new empty-room reference, first updating the pose if the
        camera turned since the last one (a reference alone cannot tell)."""
        with self._lock:
            note = None
            try:
                turn, base = self._turn_from_reference(frame)
                if turn["turn_degrees"] >= TURN_MIN_DEGREES or base.name != self.camera.calibration.name:
                    self._use_pose(turned_calibration(base, turn["rotation"], time.strftime("%Y-%m-%dT%H:%M:%S")),
                                   turn, base.name)
                    note = f"The camera had turned {turn['turn_degrees']} degrees since the last reference; its pose was updated."
            except TurnError as exc:
                note = f"Could not check whether the camera turned: {exc}"
            except ValueError:
                pass  # no earlier reference to compare with
            metadata = self.save_reference(frame, source)
        return {**metadata, "note": note}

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
            self._background = cv2.GaussianBlur(reference, (5, 5), 0).astype(np.float32)
            self._previous = self._last_motion = None
            self._scene_change_since = None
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
                              "Camera source, frame size or pose changed; press Re-align camera or recapture the reference",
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
            # After a pause (nobody watching) the previous still says nothing about motion.
            resumed = self._last_frame is None or now - self._last_frame > 5.
            self._last_frame = now
            current = cv2.GaussianBlur(frame, (5, 5), 0).astype(np.float32)
            reference = self._background
            if self._ignore is None or self._ignore.shape != frame.shape[:2]:
                self._ignore = self.camera.ignore_mask(frame.shape, self.config.ignore_boxes)
            # When each pixel last moved between consecutive stills.
            if resumed or self._previous is None or self._last_motion is None:
                # Unknown: count as just still, so nothing seen first starts
                # a track until it moves, nor joins the background at once.
                self._last_motion = np.full(frame.shape[:2], now - self.config.motion_window - .01, np.float64)
            else:
                step = cv2.subtract(current, self._previous)
                # Less any global exposure step, largest change over the channels.
                step = cv2.absdiff(step, tuple(float(v) for v in np.median(step[::8, ::8], axis=(0, 1))) + (0.,))
                b, g, r = cv2.split(step)
                self._last_motion[cv2.max(cv2.max(b, g), r) > self.config.motion_threshold] = now
            self._previous = current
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
            mask[self._ignore] = 0
            if self._camera_moved(frame):
                self._publish("reference_mismatch", now,
                              "The camera view has moved; press Re-align camera (or recapture the reference with nobody in the room)",
                              tracks=self._mark_tracks_unobserved())
                return
            if np.count_nonzero(mask) / mask.size > .35 or np.max(np.abs(offset)) > 50:
                # Lights switched or the scene rearranged: once it has stayed
                # still for a while, it is the new background.
                if self._scene_change_since is None:
                    self._scene_change_since = now
                quiet = now - self._last_motion
                if (now - self._scene_change_since >= self.config.rebaseline_after_seconds
                        and np.mean(quiet < self.config.rebaseline_after_seconds / 2) < .01):
                    self._background = current.copy()
                    self._scene_change_since = None
                    self._tracks.clear()
                self._publish("uncertain", now, "Large scene or lighting change since the reference",
                              tracks=self._mark_tracks_unobserved())
                return
            self._scene_change_since = None
            quiet = now - self._last_motion
            count, labels, stats, _ = cv2.connectedComponentsWithStats(mask)
            candidates = []
            ambiguous = False
            absorb = []
            for label in range(1, count):
                x, y, w, h, area = stats[label]
                fraction = area / mask.size
                if fraction < self.config.minimum_area_fraction:
                    continue
                window = (slice(y, y + h), slice(x, x + w))
                region = labels[window] == label
                region_quiet = quiet[window][region]
                moving = np.mean(region_quiet < self.config.motion_window) >= self.config.moving_fraction
                moving_now = np.mean(region_quiet <= 0) >= self.config.moving_fraction
                # How long all but a sliver of the silhouette has been still.
                still_for = float(np.quantile(region_quiet, 1 - self.config.still_fraction))
                settled = not moving and still_for >= self.config.absorb_after_seconds
                located = None
                if fraction <= self.config.maximum_area_fraction:
                    # Cut off by the frame edge: the core is biased, so the feet place it.
                    cropped = x <= 1 or y <= 1 or x + w >= frame.shape[1] - 1 or y + h >= frame.shape[0] - 1
                    located = locate_person(region, (int(x), int(y)), cropped, self.camera, rays, self.config)
                if located is not None:
                    position = located["position"]
                    if (abs(position["x"]) > self.config.room_width / 2 + self.config.room_margin
                            or abs(position["z"]) > self.config.room_depth / 2 + self.config.room_margin):
                        located = None
                if located is None:
                    # Not placeable as one person (too big, or outside the
                    # room): it leaves the count unresolved until it settles
                    # into the background.
                    if settled:
                        absorb.append((window, region))
                    else:
                        ambiguous = True
                    continue
                pixel = (float(x + w / 2), float(y + h / 2))
                candidates.append({**located, "pixel": pixel,
                                   "bbox": tuple(int(v) for v in (x, y, w, h)), "area": int(area),
                                   "moving": bool(moving), "movingNow": bool(moving_now), "stillFor": still_for,
                                   "region": (window, region)})
            self._update_tracks(candidates, ambiguous, now, absorb)
            # Keep up with the room: fold settled objects into the
            # background, and let pixels with nobody on them follow slowly.
            grow = np.ones((close_size * 2 + 1, close_size * 2 + 1), np.uint8)
            settled = np.zeros(mask.shape, np.uint8)
            for window, region in absorb:
                settled[window][region] = 1
            if settled.any():
                np.copyto(self._background, current, where=cv2.dilate(settled, grow).astype(bool)[..., None])
            busy = cv2.dilate(cv2.bitwise_or(weak, mask), grow)
            cv2.accumulateWeighted(current, self._background, self.config.background_rate,
                                   mask=(busy == 0).astype(np.uint8))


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
            result = self.detector.save_checked_reference(frame, self.camera.url)
        return {**self.status(), "note": result.get("note")}

    def realign(self) -> dict:
        """The camera turned on its mount: update its pose and the reference."""
        if not self.available:
            raise ValueError(INSTALL_HINT)
        with self._capture_lock:
            jpeg, _ = self.camera.snapshot_with_time(fresh=True)
            frame = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR)
            if frame is None:
                raise vlc_camera.CameraError("The camera frame could not be decoded.")
            result = self.detector.realign(frame, self.camera.url)
        return {**self.status(), "realign": result}

    def status(self) -> dict:
        if not self.available:
            return {"available": False, "status": "unavailable", "reason": INSTALL_HINT,
                    "count": None, "tracks": [], "reference": None}
        return {"available": True, "reference": self.detector.reference_info(),
                "pose": self.detector.camera.calibration.name,
                **self.detector.snapshot()}


class _SameFrame(Exception):
    """The camera has not produced a newer still yet."""


people = PeopleTracking(vlc_camera.camera)
