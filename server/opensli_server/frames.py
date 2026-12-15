"""OpenSLI captures (docs/PROTOCOL.md) as arrays in the MediaPipe Holistic layout.

A capture is frames of optional parts; models want one dense array at an even frame rate. This
module does that conversion and its inverse and knows nothing about any model.
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np

# the 543-point Holistic layout: body, face mesh, left hand, right hand
POSE = slice(0, 33)
FACE = slice(33, 501)
LEFT_HAND = slice(501, 522)
RIGHT_HAND = slice(522, 543)
N_POINTS = 543

# the 132 FaceMesh points of the "v2-132" face layout, in slot order (ksl-sign2text FACE_SETS["v2"])
FACE_V2 = (
    0, 1, 4, 6, 7, 10, 13, 14, 17, 21, 33, 37, 39, 40, 46, 52, 53, 54, 55, 58, 61, 63, 65, 66, 67, 70, 78, 80, 81, 82,
    84, 87, 88, 91, 93, 95, 103, 105, 107, 109, 127, 132, 133, 136, 144, 145, 146, 148, 149, 150, 152, 153, 154, 155,
    157, 158, 159, 160, 161, 162, 163, 168, 172, 173, 176, 178, 181, 185, 191, 234, 246, 249, 251, 263, 267, 269, 270,
    276, 282, 283, 284, 285, 288, 291, 293, 295, 296, 297, 300, 308, 310, 311, 312, 314, 317, 318, 321, 323, 324, 332,
    334, 336, 338, 356, 361, 362, 365, 373, 374, 375, 377, 378, 379, 380, 381, 382, 384, 385, 386, 387, 388, 389, 390,
    397, 398, 400, 402, 405, 409, 415, 454, 466,
)

MAX_FRAMES = 3600  # two minutes at 30 fps
MAX_SECONDS = 120.0  # bounds the resampled output too: sparse frames far apart would expand
FPS_RANGE = (5.0, 60.0)


class CaptureError(ValueError):
    """The capture is not what the protocol describes; the message says where."""


@dataclass
class Landmarks:
    data: np.ndarray  # float32 (T, 543, 3): x, y normalized to the frame, z
    conf: np.ndarray  # float32 (T, 543): 0 where a point was not seen
    fps: float
    width: int
    height: int


def _part(frame_index: int, name: str, value, count: int) -> np.ndarray:
    try:
        arr = np.asarray(value, np.float32)
    except (TypeError, ValueError) as e:
        raise CaptureError(f"frames[{frame_index}].{name}: not a list of points") from e
    if arr.ndim != 2 or arr.shape[0] != count or not 2 <= arr.shape[1] <= 4:
        raise CaptureError(f"frames[{frame_index}].{name}: expected {count} points of 2-4 numbers, got shape {arr.shape}")
    if not np.isfinite(arr).all():
        raise CaptureError(f"frames[{frame_index}].{name}: non-finite value")
    return arr


def capture_to_landmarks(capture: dict, fps: float = 30.0) -> Landmarks:
    """A capture → dense arrays resampled to `fps` by each frame's capture time."""
    frames = capture.get("frames")
    width, height = capture.get("width"), capture.get("height")
    if not isinstance(frames, list) or not frames:
        raise CaptureError("capture.frames: expected a non-empty list")
    if len(frames) > MAX_FRAMES:
        raise CaptureError(f"capture.frames: {len(frames)} frames, at most {MAX_FRAMES}")
    if not (isinstance(width, (int, float)) and isinstance(height, (int, float)) and width > 0 and height > 0):
        raise CaptureError("capture.width / capture.height: expected positive numbers")
    face_layout = capture.get("faceLayout") or "v2-132"
    if face_layout not in ("v2-132", "mesh468"):
        raise CaptureError(f"capture.faceLayout: unknown layout {face_layout!r}")

    n = len(frames)
    data = np.zeros((n, N_POINTS, 3), np.float32)
    conf = np.zeros((n, N_POINTS), np.float32)
    times = np.zeros(n, np.float64)
    face_index = FACE.start + np.asarray(FACE_V2) if face_layout == "v2-132" else np.arange(FACE.start, FACE.stop)
    for i, f in enumerate(frames):
        if not isinstance(f, dict):
            raise CaptureError(f"frames[{i}]: expected an object")
        t = f.get("t")
        if not isinstance(t, (int, float)) or not np.isfinite(t):
            raise CaptureError(f"frames[{i}].t: expected a time in milliseconds")
        times[i] = t
        if f.get("pose"):
            arr = _part(i, "pose", f["pose"], 33)
            data[i, POSE, : min(3, arr.shape[1])] = arr[:, :3]
            conf[i, POSE] = arr[:, 3] if arr.shape[1] > 3 else 1.0
        for name, part in (("leftHand", LEFT_HAND), ("rightHand", RIGHT_HAND)):
            if f.get(name):
                arr = _part(i, name, f[name], 21)
                data[i, part, : min(3, arr.shape[1])] = arr[:, :3]
                conf[i, part] = 1.0
        if f.get("face"):
            arr = _part(i, "face", f["face"], len(face_index))
            data[i, face_index, : min(3, arr.shape[1])] = arr[:, :3]
            conf[i, face_index] = 1.0

    times = (times - times[0]) / 1000.0
    if n == 1:
        return Landmarks(data, conf, fps, int(width), int(height))
    if np.any(np.diff(times) <= 0):
        raise CaptureError("frames[].t: capture times must increase")
    if times[-1] > MAX_SECONDS:
        raise CaptureError(f"frames[].t: {times[-1]:.0f} s of capture, at most {MAX_SECONDS:g} s")
    rate = (n - 1) / times[-1]
    if not FPS_RANGE[0] <= rate <= FPS_RANGE[1]:
        raise CaptureError(f"frames[].t: {rate:.1f} frames per second; expected {FPS_RANGE[0]:g}-{FPS_RANGE[1]:g}")
    data, conf = resample(data, conf, times, fps)
    return Landmarks(data, conf, fps, int(width), int(height))


def resample(data: np.ndarray, conf: np.ndarray, times: np.ndarray, fps: float) -> tuple[np.ndarray, np.ndarray]:
    """Frames captured at `times` (seconds, increasing) → an even `fps` grid.

    Cameras deliver frames unevenly, and a model trained on an even rate reads uneven motion as
    different motion. A point seen in both neighbouring frames is interpolated; a point seen in
    only one takes the nearer frame's value, so nothing is invented across a gap."""
    grid = np.arange(int(np.floor(times[-1] * fps)) + 1) / fps
    lo = np.clip(np.searchsorted(times, grid, side="right") - 1, 0, len(times) - 2)
    hi = lo + 1
    w = ((grid - times[lo]) / (times[hi] - times[lo])).clip(0.0, 1.0).astype(np.float32)
    both = (conf[lo] > 0) & (conf[hi] > 0)
    nearer = np.where(w[:, None] < 0.5, lo[:, None], hi[:, None])
    cols = np.arange(conf.shape[1])[None]
    mixed = data[lo] * (1 - w)[:, None, None] + data[hi] * w[:, None, None]
    out = np.where(both[..., None], mixed, data[nearer, cols])
    out_conf = np.where(both, conf[lo] * (1 - w)[:, None] + conf[hi] * w[:, None], conf[nearer, cols])
    return out.astype(np.float32), out_conf.astype(np.float32)


def _points(arr: np.ndarray, dims: int) -> list:
    return np.round(arr[:, :dims].astype(np.float64), 4).tolist()


def landmarks_to_frames(data: np.ndarray, conf: np.ndarray, fps: float, face: str = "v2-132") -> list[dict]:
    """Dense arrays (x, y already normalized) → protocol frames. A part with no point seen is left out."""
    frames = []
    face_index = FACE.start + np.asarray(FACE_V2)
    for i in range(len(data)):
        frame: dict = {"t": round(i * 1000.0 / fps, 1)}
        if conf[i, POSE].max() > 0:
            frame["pose"] = np.round(
                np.concatenate([data[i, POSE], conf[i, POSE, None]], axis=1).astype(np.float64), 4
            ).tolist()
        if conf[i, LEFT_HAND].max() > 0:
            frame["leftHand"] = _points(data[i, LEFT_HAND], 3)
        if conf[i, RIGHT_HAND].max() > 0:
            frame["rightHand"] = _points(data[i, RIGHT_HAND], 3)
        if face != "none" and conf[i, face_index].max() > 0:
            frame["face"] = _points(data[i, face_index], 2)
        frames.append(frame)
    return frames
