"""OpenSLI's parametric hand on the server: joint angles in, the 21 MediaPipe hand landmarks out.

This is a port of packages/core/src/fingerspelling/hand.ts and of the timing in synthesizer.ts,
so a word the server spells looks like the one the page spells. Neither the alphabet nor the
hand's proportions are written here a second time: data/ase_alphabet.json is exported from the
TypeScript sources by packages/core/test/alphabet-export.test.ts, together with the landmarks
the TypeScript hand gives for every letter, and tests/test_lexicon.py holds this port to them.

Model space is right-handed and describes a RIGHT hand seen by someone facing the signer:
x toward the viewer's right (the thumb side), y up along the fingers, z toward the viewer. One
unit is the palm length (wrist to middle knuckle). Nothing here is derived from recorded data.
"""
from __future__ import annotations

import functools
import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np

DATA = Path(__file__).parent / "data"

# the model hand (palm length = 1), exported with the alphabet: knuckle positions and bone lengths
# of the index, middle, ring and little finger, the thumb's, and the direction a curling thumb
# heads for (across the palm, slightly in front of it)
_HAND = json.loads((DATA / "ase_alphabet.json").read_text(encoding="utf-8"))["hand"]
FINGERS = tuple((np.array(f["base"]), np.array(f["bones"])) for f in _HAND["fingers"])
THUMB_BASE = np.array(_HAND["thumb"]["base"])
THUMB_BONES = tuple(_HAND["thumb"]["bones"])
THUMB_CURL = np.array(_HAND["thumb"]["curl"])
Z = np.array((0.0, 0.0, 1.0))

# a handshape is 23 angles in degrees: thumb (out, front, mcp, ip), then index, middle, ring and
# pinky (mcp, pip, dip, spread), then the hand's orientation (pitch, yaw, roll)
SHAPE_KEYS = ("thumb", "index", "middle", "ring", "pinky", "orientation")
N_ANGLES = 23

# a hand that is not signing: fingers loosely curled, thumb alongside. Used for a resting hand
# the camera did not see (a lexicon's rest pose, an arm hanging outside the picture).
RELAXED = np.array((30, 20, 15, 10, 18, 28, 18, 3, 22, 30, 20, 0, 26, 32, 22, -3, 30, 34, 24, -7, 0, 0, 0), np.float64)


def _unit(v: np.ndarray) -> np.ndarray:
    n = np.linalg.norm(v)
    return v / n if n > 1e-9 else np.zeros(3)


def _turn_toward(d: np.ndarray, target: np.ndarray, angle: float) -> np.ndarray:
    """`d` turned by `angle` toward `target` (both unit vectors)."""
    ortho = _unit(target - d * np.dot(target, d))
    return _unit(d * np.cos(angle) + ortho * np.sin(angle))


def rotate(points: np.ndarray, orientation) -> np.ndarray:
    """Roll · yaw · pitch from neutral, degrees: pitch tips the fingers toward the viewer, yaw
    turns the palm sideways, roll tilts the fingers toward the viewer's left."""
    pitch, yaw, roll = np.radians(np.asarray(orientation, np.float64))
    x, y, z = points[..., 0], points[..., 1], points[..., 2]
    y, z = y * np.cos(pitch) - z * np.sin(pitch), y * np.sin(pitch) + z * np.cos(pitch)
    x, z = x * np.cos(yaw) + z * np.sin(yaw), -x * np.sin(yaw) + z * np.cos(yaw)
    x, y = x * np.cos(roll) - y * np.sin(roll), x * np.sin(roll) + y * np.cos(roll)
    return np.stack([x, y, z], axis=-1)


def hand_landmarks(shape: np.ndarray) -> np.ndarray:
    """The 21 landmarks (21, 3) of a right hand in model space, in MediaPipe order (0 wrist,
    1-4 thumb, 5-8 index, 9-12 middle, 13-16 ring, 17-20 pinky), orientation applied."""
    shape = np.asarray(shape, np.float64)
    pts = np.zeros((21, 3))
    out, front, mcp, ip = np.radians(shape[0:4])
    d = np.array((np.sin(out) * np.cos(front), np.cos(out) * np.cos(front), np.sin(front)))
    pts[1] = THUMB_BASE
    pts[2] = pts[1] + d * THUMB_BONES[0]
    d = _turn_toward(d, THUMB_CURL, mcp)
    pts[3] = pts[2] + d * THUMB_BONES[1]
    d = _turn_toward(d, THUMB_CURL, ip)
    pts[4] = pts[3] + d * THUMB_BONES[2]
    for i, (base, bones) in enumerate(FINGERS):
        angles = np.radians(shape[4 + 4 * i: 8 + 4 * i])
        d0 = np.array((np.sin(angles[3]), np.cos(angles[3]), 0.0))
        # flexing turns the finger out of the palm plane (+z) and then back down toward the wrist
        flex = np.cumsum(angles[:3])[:, None]
        steps = (d0 * np.cos(flex) + Z * np.sin(flex)) * bones[:, None]
        pts[5 + 4 * i] = base
        pts[6 + 4 * i: 9 + 4 * i] = base + np.cumsum(steps, axis=0)
    return rotate(pts, shape[20:23])


@dataclass(frozen=True)
class Alphabet:
    shapes: dict[str, np.ndarray]     # letter → 23 angles
    motion: dict[str, np.ndarray]     # traced letters (J, Z) → path (k, 2) of the hand, palm lengths
    turn: dict[str, np.ndarray]       # … and how far the hand turns over the stroke (pitch, yaw, roll)
    expected: dict[str, np.ndarray]   # letter → the landmarks the TypeScript hand gives, for the parity test
    hold_ms: float
    transition_ms: float
    trace_ms: float
    word_gap_ms: float
    double_slide: float

    def spellable(self, word: str) -> list[str]:
        """The letters and digits of `word` this alphabet has, uppercased; everything else is dropped."""
        return [ch for ch in word.upper() if ch in self.shapes]


@functools.lru_cache(maxsize=None)
def load_alphabet(language: str) -> Alphabet | None:
    """The manual alphabet exported for `language`, or None when OpenSLI has none for it."""
    path = DATA / f"{language}_alphabet.json"
    if not path.is_file():
        return None
    raw = json.loads(path.read_text(encoding="utf-8"))
    shapes = {k: np.concatenate([np.asarray(v[key], np.float64) for key in SHAPE_KEYS]) for k, v in raw["letters"].items()}
    t = raw["timing"]
    return Alphabet(
        shapes=shapes,
        motion={k: np.asarray(v, np.float64) for k, v in raw["motion"].items()},
        turn={k: np.asarray(v, np.float64) for k, v in raw.get("turn", {}).items()},
        expected={k: np.asarray(v["landmarks"], np.float64) for k, v in raw["letters"].items()},
        hold_ms=t["holdMs"], transition_ms=t["transitionMs"], trace_ms=t["traceMs"],
        word_gap_ms=t["wordGapMs"], double_slide=t["doubleSlide"],
    )


def ease(t):
    return t * t * (3 - 2 * t)


def _along(path: np.ndarray, t: float) -> np.ndarray:
    x = t * (len(path) - 1)
    i = min(int(x), len(path) - 2)
    return path[i] + (path[i + 1] - path[i]) * (x - i)


def spell(alphabet: Alphabet, letters: list[str], fps: float) -> np.ndarray:
    """A word as frames (T, 21, 3) of the model hand, in palm lengths around where the hand is
    held. Same rhythm as the page's synthesizer: each letter is held, the hand changes to the
    next joint angle by joint angle, J and Z are shown and then traced (J with the hand turning
    over), and a doubled letter is shown by sliding the hand toward the signer's dominant side
    (the viewer's left, -x) instead of forming it again."""
    steps = lambda ms: max(1, round(ms * fps / 1000.0))  # noqa: E731
    frames: list[np.ndarray] = []

    def push(shape: np.ndarray, offset: np.ndarray) -> None:
        pts = hand_landmarks(shape)
        pts[:, :2] += offset
        frames.append(pts)

    prev: tuple[np.ndarray, np.ndarray] | None = None
    slide = 0.0
    for i, letter in enumerate(letters):
        shape = alphabet.shapes[letter]
        slide = slide - alphabet.double_slide if i > 0 and letters[i - 1] == letter else 0.0
        offset = np.array((slide, 0.0))
        if prev is not None:
            n = steps(alphabet.transition_ms)
            for k in range(1, n + 1):
                f = ease(k / (n + 1))
                push(prev[0] + (shape - prev[0]) * f, prev[1] + (offset - prev[1]) * f)
        path = alphabet.motion.get(letter)
        if path is not None:
            n = steps(alphabet.trace_ms)
            turn = alphabet.turn.get(letter)
            for _ in range(steps(alphabet.hold_ms * 0.5)):   # show the handshape before it moves
                push(shape, offset)
            for k in range(n + 1):
                f = ease(k / n)
                end = offset + _along(path, f)
                last = shape.copy()
                if turn is not None:
                    last[20:23] += turn * f
                push(last, end)
            prev = (last, end)   # the next letter is reached from the turned-over hand
        else:
            held = hand_landmarks(shape)
            held[:, :2] += offset
            frames.extend(held.copy() for _ in range(steps(alphabet.hold_ms)))
            prev = (shape, offset)
    return np.stack(frames)
