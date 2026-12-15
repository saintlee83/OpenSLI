"""Build a lexicon for the `lexicon` synthesis engine from labelled pose clips of isolated signs.

  python scripts/build_lexicon.py MANIFEST.jsonl [MORE.jsonl …] --out DIR --language ase
      [--root OLD=NEW] [--source NAME] [--license TEXT | --license-file FILE]
      [--signers 5,12] [--server http://127.0.0.1:8200] [--only book,drink] [--jobs 8]

MANIFEST: one JSON object per line with `npz` (a pose file), `gloss` (a list with the one label)
and, when known, `signer` and `id`, as ksl-sign2text writes them. An npz holds `data`
(T, 543, 3) normalized Holistic landmarks, `conf` (T, 543) uint8 or float, `fps`, `width`,
`height`. `--root OLD=NEW` rewrites the start of each npz path (scripts/eval_words.py has the
same convention).

What it does, and why:

- Every clip is put on one body: mid-shoulder and shoulder width are the same in all of them,
  at 30 fps. That is what lets signs recorded from different people be joined.
- A clip is cut to the sign itself. A recording of one sign starts and ends with the hands at
  rest; joined as it is, the hands would drop between every two signs. The index records the
  `stroke`: from where the hands have arrived to where they start to leave, with long still
  holds at either end shortened.
- A hand the camera lost for a few frames inside a sign is interpolated. An arm that takes no
  part in the sign is replaced by the rest pose's arm, with a generated relaxed hand, and the
  hips by the rest pose's, so the figure does not twitch or change between signs.
- Frames repeated by a frame-rate conversion (an 8 or 15 fps recording stored at 25 or 30) are
  spread back out, since they play as a stutter.
- ONE clip is chosen per gloss: hands tracked through the sign, a large enough picture, real
  frames rather than repeated ones, a typical length, signed with the right hand, and from as
  few signers as possible. With
  `--server` (an OpenSLI server that recognizes this language) each choice is synthesized
  alone and read back, and the next candidate is tried when the recognizer does not read the
  gloss; the index says which entries passed.

The output is DIR/index.json, DIR/rest.npz and DIR/clips/*.npz in the format described in
opensli_server/engines/lexicon.py. Where the clips came from and under what terms is written
into the index. A lexicon carries its source's licence: one built from a research-only dataset
is research-only and must not be redistributed.
"""
from __future__ import annotations

import argparse
import collections
import datetime
import json
import re
import shutil
import sys
import urllib.error
import urllib.request
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from opensli_server.engines.lexicon import (  # noqa: E402
    FORMAT, L_ELBOW, L_SHOULDER, L_WRIST, NOSE, R_ELBOW, R_SHOULDER, R_WRIST, SIDES, Segment, join, normalize,
)
from opensli_server.fingerspelling import RELAXED, hand_landmarks  # noqa: E402
from opensli_server.frames import LEFT_HAND, N_POINTS, RIGHT_HAND, landmarks_to_frames, resample  # noqa: E402

FPS = 30.0
# the body every clip is put on, in a square frame: x, y in 0-1 like protocol frames
SHOULDER_WIDTH = 0.25
MID_SHOULDER = (0.5, 0.4)
CANVAS = 1024             # the frame's nominal size in pixels, for tools that want one

FACE = slice(33, 501)
HIPS = [23, 24]
TIPS = [4, 8, 12, 16, 20]
# conf values in the written clips: what was tracked, and what this script put there
SEEN, FILLED, PLACED = 1.0, 0.5, 0.25

# lengths below are in shoulder widths, speeds in shoulder widths per second
REST_Y = 0.9              # a wrist this far below the shoulder line is hanging at rest
MOVED = 0.3               # a hand that never gets this far from where it started takes no part
LEAVE = 0.12              # … and has left (or not yet reached) rest at this distance
SLOW = 1.0                # the rise from rest is over when the hands slow to this …
CLEAR = 0.6               # … this far from where they rested
PREP_MAX = 30             # frames searched for the end of the rise / the start of the return
STILL = (0.4, 0.8)        # wrist and fingertip speed under which a hand is holding still
HOLD = (4, 8)             # frames of still hold kept at the start / end of a stroke
STATIC = 12               # … and of a sign that is one held shape (a letter)
MIN_STROKE = 8
MAX_BODY_GAP = 0.2        # seconds the body may go untracked inside a clip

# a clip is a good choice when …
GOOD = {"cover": 0.85, "gap": 6, "pixels": 110.0, "stroke": (8, 80), "face": 0.9, "cadence": 2}
# … and usable at all when
USABLE = {"cover": 0.5, "pixels": 50.0, "stroke": (6, 120), "face": 0.5}


VERDICTS = ("top1", "top5", "miss")   # how a clip read back, best first


class Unusable(ValueError):
    """This clip cannot become a lexicon entry; the message says why."""


@dataclass
class Prepared:
    data: np.ndarray          # (T, 543, 3) in shoulder widths from mid-shoulder
    conf: np.ndarray          # (T, 543)
    active: list[bool]        # per side (left, right): does this arm take part in the sign
    stroke: tuple[int, int]
    span: tuple[int, int]     # hands leaving rest → back at rest
    metrics: dict


def load(path: str) -> tuple[np.ndarray, np.ndarray, float, int, int]:
    with np.load(path) as z:
        data = z["data"].astype(np.float32)
        conf = z["conf"].astype(np.float32)
        if z["conf"].dtype == np.uint8:
            conf /= 255.0
        return data, conf, float(z["fps"]), int(z["width"]), int(z["height"])


def spread_repeats(data: np.ndarray, conf: np.ndarray, unit: float) -> int:
    """Undo repeated frames, in place; returns how many stored frames each real one covers.

    A recording made at 8 or 15 frames a second and stored at 25 or 30 moves in steps: one frame
    jumps, the next ones barely move. Played back, that stutters. Where the wrists move like
    that throughout the clip, every point is averaged over one step's length, which turns the
    staircase back into even motion (and costs nothing real: there was no finer motion in it)."""
    step = np.linalg.norm(np.diff(data[:, [L_WRIST, R_WRIST], :2], axis=0), axis=2).max(1) / unit
    if len(step) < 8:
        return 1
    pad = np.pad(step, 2, mode="edge")
    moving = np.max([pad[i:i + len(step)] for i in range(5)], axis=0) > SLOW / FPS
    beside = np.max([pad[i:i + len(step)] for i in range(1, 4)], axis=0)   # the largest of a step and its two neighbours
    # in real motion few frames move much less than their neighbours (only where it starts or stops)
    repeated = float((moving & (step < 0.4 * beside)).sum() / max(1, moving.sum())) if moving.sum() >= 6 else 0.0
    period = 1 + int(np.searchsorted((0.3, 0.58, 0.71), repeated))
    if period > 1:
        kernel = np.ones(period) if period % 2 else np.concatenate([[0.5], np.ones(period - 1), [0.5]])
        half = len(kernel) // 2
        seen = (conf > 0).astype(np.float32)
        total = np.zeros_like(data)
        weight = np.zeros_like(conf)
        index = np.arange(len(data))
        for k, w in zip(range(-half, half + 1), kernel):
            at = np.clip(index + k, 0, len(data) - 1)
            total += w * data[at] * seen[at, :, None]
            weight += w * seen[at]
        data[:] = np.where(seen[..., None] > 0, total / np.maximum(weight, 1e-9)[..., None], data)
    return period


def runs(mask: np.ndarray) -> list[tuple[int, int]]:
    """[start, end) of each run of True."""
    edges = np.flatnonzero(np.diff(np.concatenate([[False], mask, [False]]).astype(np.int8)))
    return list(zip(edges[::2].tolist(), edges[1::2].tolist()))


def forearm_angle(data: np.ndarray, wrist: int, elbow: int) -> np.ndarray:
    d = data[..., wrist, :2] - data[..., elbow, :2]
    return np.arctan2(d[..., 1], d[..., 0])


def turned(points: np.ndarray, angle: float) -> np.ndarray:
    c, s = np.cos(angle), np.sin(angle)
    return np.stack([points[..., 0] * c - points[..., 1] * s, points[..., 0] * s + points[..., 1] * c, points[..., 2]], axis=-1)


def relaxed_hand(right: bool, forearm: float, palm: float) -> np.ndarray:
    """A resting hand (21, 3) relative to its wrist, for a hand no camera saw: OpenSLI's
    generated hand, loosely curled, continuing the forearm, palm toward the body."""
    shape = RELAXED.copy()
    shape[20:23] = (0, -65, 0)                                  # palm turned in, thumb toward the viewer
    points = hand_landmarks(shape) * np.array((1.0, -1.0, -1.0)) * palm   # the frame: y down, z away from the camera
    if not right:
        points[:, 0] *= -1
    return turned(points, forearm + np.pi / 2)                  # the model's fingers point up (-y); make them follow the forearm


def fill_hand(data: np.ndarray, conf: np.ndarray, hand: slice, wrist: int, elbow: int) -> None:
    """Give an arm's hand to every frame it was not tracked in (in place), if it was tracked at
    all. Inside a sign the two neighbouring sightings are blended, relative to the wrist; before
    the first and after the last sighting the nearest one is carried, turning with the forearm."""
    seen = conf[:, hand].max(1) > 0
    if not seen.any() or seen.all():
        return
    at = np.flatnonzero(seen)
    offset = data[:, hand] - np.concatenate([data[:, wrist, :2], np.zeros((len(data), 1), np.float32)], axis=1)[:, None]
    angle = forearm_angle(data, wrist, elbow)
    for start, end in runs(~seen):
        if start == 0 or end == len(data):
            ref = at[0] if start == 0 else at[-1]
            for t in range(start, end):
                data[t, hand] = turned(offset[ref], angle[t] - angle[ref])
        else:
            w = (np.arange(start, end) - (start - 1)) / (end - start + 1)
            data[start:end, hand] = offset[start - 1] + (offset[end] - offset[start - 1]) * w[:, None, None]
        data[start:end, hand, :2] += data[start:end, None, wrist, :2]
        conf[start:end, hand] = FILLED


def speed(points: np.ndarray) -> np.ndarray:
    """Per-frame speed (per second) of (T, …, 2) points, by central difference."""
    d = np.gradient(points, axis=0) if len(points) > 1 else np.zeros_like(points)
    return np.linalg.norm(d, axis=-1) * FPS


def arrival(v: np.ndarray, away: np.ndarray, resting: bool) -> int:
    """How many frames at the start are the rise to the sign. `v` is the hands' speed and `away`
    their distance from where they rested, both from the moment they leave rest. The rise is
    over at the first frame the hands are clear of rest and no longer fast; a clip that opens
    with the hands already up has no rise. (Run on the reversed clip, this finds the return.)"""
    if not resting or len(v) < 3:
        return 0
    v, away = v[:PREP_MAX], away[:PREP_MAX]
    limit = min(2 * SLOW, max(SLOW, 0.3 * float(v.max())))
    arrived = np.flatnonzero((v < limit) & (away >= CLEAR))
    if len(arrived):
        return int(arrived[0])
    # never slow up there (the sign runs on from the rise), or signed low: cut where it is clear of rest
    clear = np.flatnonzero(away >= CLEAR)
    return int(clear[0]) if len(clear) else 0


def prepare(path: str) -> Prepared:
    """One recording → the clip on the common body with its stroke found, or Unusable."""
    data, conf, fps, width, height = load(path)
    if data.ndim != 3 or data.shape[1:] != (N_POINTS, 3):
        raise Unusable(f"data has shape {data.shape}")
    data *= np.array((width, height, width), np.float32)   # pixels: the same length along x and y
    body = conf[:, [L_SHOULDER, R_SHOULDER]].min(1) > 0
    if body.sum() < MIN_STROKE:
        raise Unusable("the body is not tracked")
    first, last = np.flatnonzero(body)[[0, -1]]
    data, conf, body = data[first:last + 1], conf[first:last + 1], body[first:last + 1]
    unit = float(np.median(np.linalg.norm(data[body, L_SHOULDER, :2] - data[body, R_SHOULDER, :2], axis=1)))
    if not unit > 10:
        raise Unusable("the shoulders are too close together to measure")
    times = np.arange(len(data)) / fps
    repeats = 1
    if body.all():
        repeats = spread_repeats(data, conf, unit)
    else:
        if max(e - s for s, e in runs(~body)) / fps > MAX_BODY_GAP:
            raise Unusable("the body is lost in the middle of the clip")
        data, conf, times = data[body], conf[body], times[body]
    data, conf = resample(data, conf, times, FPS)
    if len(data) < MIN_STROKE:
        raise Unusable("too short")
    seen_hands = [conf[:, hand].max(1) > 0 for hand, *_ in SIDES]
    face_seen = float((conf[:, FACE].max(1) > 0).mean())

    mid = np.median((data[:, L_SHOULDER, :2] + data[:, R_SHOULDER, :2]) / 2, axis=0)
    data[..., :2] -= mid
    data /= unit
    tilt = float(np.degrees(np.median(np.arctan2(*(data[:, L_SHOULDER, :2] - data[:, R_SHOULDER, :2]).T[::-1]))))

    # which arms take part, and when the hands are away from rest
    T = len(data)
    wrists = [data[:, wrist, :2].copy() for _, wrist, *_ in SIDES]
    active, leave, back, rest_start, rest_end = [], T, 0, True, True
    away_start, away_end = np.zeros(T, np.float32), np.zeros(T, np.float32)
    for w in wrists:
        low_start, low_end = bool(w[0, 1] > REST_Y), bool(w[-1, 1] > REST_Y)
        from_start, from_end = np.linalg.norm(w - w[0], axis=1), np.linalg.norm(w - w[-1], axis=1)
        takes_part = not (low_start and from_start.max() <= MOVED)
        active.append(takes_part)
        if not takes_part:
            continue
        away_start, away_end = np.maximum(away_start, from_start), np.maximum(away_end, from_end)
        rest_start, rest_end = rest_start and low_start, rest_end and low_end
        leave = min(leave, int(np.argmax(from_start > LEAVE)) if low_start else 0)
        back = max(back, T - int(np.argmax(from_end[::-1] > LEAVE)) if low_end else T)
    if not any(active):
        raise Unusable("the hands never leave rest")
    if back - leave < MIN_STROKE:
        raise Unusable("the hands are away from rest too briefly")

    for (hand, wrist, elbow, _), takes_part in zip(SIDES, active):
        if takes_part:
            fill_hand(data, conf, hand, wrist, elbow)
            if conf[:, hand].max() > 0:   # the arm ends where the hand begins: the hand's own wrist is the better one
                data[:, wrist, :2] = data[:, hand.start, :2]

    # the stroke: without the rise from rest and the return to it
    moving = np.stack([speed(w) for w, a in zip(wrists, active) if a]).max(0)
    if T > 2:
        moving[1:-1] = 0.25 * moving[:-2] + 0.5 * moving[1:-1] + 0.25 * moving[2:]
    start = leave + arrival(moving[leave:back], away_start[leave:back], rest_start)
    end = back - arrival(moving[leave:back][::-1], away_end[leave:back][::-1], rest_end)
    fingers = np.zeros(T, np.float32)
    for (hand, *_), seen, a in zip(SIDES, seen_hands, active):
        if a and seen.any():
            tips = data[:, hand][:, TIPS, :2] - data[:, hand.start, None, :2]
            fingers = np.maximum(fingers, speed(tips).mean(1))
    still = (moving < STILL[0]) & (fingers < STILL[1])
    arrived = (start, end)
    # a few frames of settling before the first hold, or of leaving after the last, are not the sign
    head, tail = np.flatnonzero(still[start:start + 5]), np.flatnonzero(still[max(start, end - 5):end])
    if len(head):
        start += int(head[0])
    if len(tail) and max(start, end - 5) + int(tail[-1]) + 1 > start:
        end = max(start, end - 5) + int(tail[-1]) + 1
    if still[start:end].all():          # one held shape (a letter, MY): its middle says it all
        keep = min(STATIC, end - start)
        start += (end - start - keep) // 2
        end = start + keep
    else:                               # a recording made to show one sign holds it longer than a signer would
        held = runs(still[start:end])
        if len(head):
            start += max(0, held[0][1] - HOLD[0])
        if len(tail):
            end -= max(0, (held[-1][1] - held[-1][0]) - HOLD[1])
    if end - start < MIN_STROKE:        # too little left: keep the arrival-to-departure range, or everything away from rest
        start, end = arrived if arrived[1] - arrived[0] >= MIN_STROKE else (leave, back)

    travel = [float(np.linalg.norm(np.diff(w[start:end], axis=0), axis=1).sum()) if a else 0.0 for w, a in zip(wrists, active)]
    weight = [t + 0.3 if a else 0.0 for t, a in zip(travel, active)]
    cover = sum(wt * float(seen[start:end].mean()) for wt, seen in zip(weight, seen_hands)) / sum(weight)
    gap = max((e - s for seen, a in zip(seen_hands, active) if a for s, e in runs(~seen[start:end])), default=0)
    palms = [
        np.linalg.norm(data[start:end, hand.start + 9, :2] - data[start:end, hand.start, :2], axis=1)[seen[start:end]]
        for (hand, *_), seen, a in zip(SIDES, seen_hands, active) if a
    ]
    palms = np.concatenate(palms)
    metrics = {
        "frames": end - start, "cover": round(cover, 3), "gap": int(gap), "pixels": round(unit, 1),
        "cadence": repeats, "rest": [rest_start, rest_end], "tilt": round(tilt, 1), "face": round(face_seen, 3),
        "left": bool(active[0] and (not active[1] or travel[0] > 1.5 * travel[1] + 0.2)),
        "hands": "both" if all(active) else "right" if active[1] else "left",
        "palm": round(float(np.percentile(palms, 90)), 4) if len(palms) else None,
        "source_fps": round(fps, 2), "source_size": [width, height],
    }
    return Prepared(data, conf, active, (int(start), int(end)), (int(leave), int(back)), metrics)


def measure(job: tuple[int, str]) -> tuple[int, dict]:
    """Stage one, in a worker: everything about a candidate except its arrays."""
    i, path = job
    try:
        p = prepare(path)
    except Unusable as e:
        return i, {"error": str(e)}
    except Exception as e:  # a truncated or foreign file must not stop the build
        return i, {"error": f"{type(e).__name__}: {e}"}
    out = dict(p.metrics)
    if all(p.metrics["rest"]) and p.span[0] > 0:
        # the signer at rest before the sign, for the shared rest pose
        out["rest_body"] = p.data[0, :33].astype(np.float16)
        if p.conf[0, FACE].max() > 0:
            out["rest_face"] = p.data[0, FACE].astype(np.float16)
    return i, out


def score(m: dict, typical: float) -> float:
    """Higher is a better clip to stand for its gloss."""
    length = min(1.0, abs(np.log2(m["frames"] / typical)))
    return (
        2.0 * m["cover"] + min(1.0, m["pixels"] / 220.0) - 0.5 * (m["cadence"] - 1)
        + 0.125 * sum(m["rest"]) - 0.5 * length - 1.5 * m["left"] - min(0.5, 0.05 * max(0, m["gap"] - 3))
        - 0.5 * (abs(m["tilt"]) > 8)
    )


def passes(m: dict, bar: dict) -> bool:
    return (
        m["cover"] >= bar["cover"] and m["pixels"] >= bar["pixels"] and m["face"] >= bar["face"]
        and bar["stroke"][0] <= m["frames"] <= bar["stroke"][1] and m["gap"] <= bar.get("gap", 10**6)
        and m["cadence"] <= bar.get("cadence", 10**6)
    )


def rank_signers(candidates: dict[str, list[dict]], forced: list[str]) -> list[str]:
    """Signers in order of preference: those named on the command line, then whoever adds the
    most not-yet-covered glosses with good clips (weighted by how good), so that the lexicon
    comes from few people and the figure keeps one build."""
    best: dict[str, dict[str, float]] = collections.defaultdict(dict)
    for gloss, rows in candidates.items():
        for r in rows:
            if r["good"]:
                best[r["signer"]][gloss] = max(best[r["signer"]].get(gloss, 0.0), r["score"])
    order = [s for s in forced if s in best]
    covered = {g for s in order for g in best[s]}
    while True:
        gain = {s: sum(v for g, v in gs.items() if g not in covered) for s, gs in best.items() if s not in order}
        if not gain or max(gain.values()) <= 0:
            return order
        s = max(gain, key=gain.get)
        order.append(s)
        covered |= set(best[s])


def canonical(data: np.ndarray) -> np.ndarray:
    """Shoulder widths from mid-shoulder → the lexicon's frame."""
    out = data * SHOULDER_WIDTH
    out[..., 0] += MID_SHOULDER[0]
    out[..., 1] += MID_SHOULDER[1]
    return out


def build_rest(measured: list[dict], palm: float) -> tuple[np.ndarray, np.ndarray]:
    """The pose every sentence starts from and returns to, in shoulder widths: the median of the
    signers standing at rest before their sign, made symmetric, with generated relaxed hands."""
    def samples(key: str) -> np.ndarray:
        # prefer good clips, but only among those that have this sample
        have = [m for m in measured if key in m]
        return np.stack([m[key] for m in [m for m in have if passes(m, GOOD)] or have]).astype(np.float32)

    bodies, faces = samples("rest_body"), samples("rest_face")
    data = np.zeros((N_POINTS, 3), np.float32)
    conf = np.zeros(N_POINTS, np.float32)
    data[:33] = np.median(bodies, axis=0)
    data[FACE] = np.median(faces, axis=0)
    for left, right in ((L_SHOULDER, R_SHOULDER), (L_ELBOW, R_ELBOW), (L_WRIST, R_WRIST), (HIPS[0], HIPS[1])):
        half = (data[left, 0] - data[right, 0]) / 2
        y, z = data[[left, right], 1].mean(), data[[left, right], 2].mean()
        data[left], data[right] = (half, y, z), (-half, y, z)
    conf[:25] = SEEN       # the legs stay out: signing happens above the hips
    conf[FACE] = SEEN
    place_resting(data[None], conf[None], data, palm, [False, False])
    return data, conf


def place_resting(data: np.ndarray, conf: np.ndarray, rest: np.ndarray, palm: float, active: list[bool]) -> None:
    """In place: an arm that takes no part hangs as in the rest pose (from wherever the shoulder
    is in each frame), with a relaxed hand; a signing arm whose hand was never tracked gets the
    relaxed hand too, so no arm ends in nothing."""
    for (hand, wrist, elbow, on_hand), shoulder, takes_part in zip(SIDES, (L_SHOULDER, R_SHOULDER), active):
        right = hand is RIGHT_HAND
        if not takes_part:
            for p in (elbow, wrist):
                data[:, p] = data[:, shoulder] + (rest[p] - rest[shoulder])
        elif conf[:, hand].max() > 0:
            continue
        angle = forearm_angle(data, wrist, elbow)
        for t in range(len(data)):
            data[t, hand] = relaxed_hand(right, float(angle[t]), palm)
        data[:, hand, :2] += data[:, None, wrist, :2]
        conf[:, hand] = PLACED
        data[:, on_hand] = data[:, [hand.start + 17, hand.start + 5, hand.start + 2]]
        data[:, on_hand, 2] = data[:, None, wrist, 2]


def finish(p: Prepared, rest: np.ndarray, palm: float) -> tuple[np.ndarray, np.ndarray]:
    """A prepared clip → what is written: resting arms and hips from the rest pose, a face in
    every frame, every drawn body point visible, in the lexicon's frame."""
    data, conf = p.data.copy(), p.conf.copy()
    place_resting(data, conf, rest, palm, p.active)
    face = conf[:, FACE].max(1) > 0
    if not face.all():   # carried with the nose from the nearest frame that has one
        at = np.flatnonzero(face)
        for t in np.flatnonzero(~face):
            ref = at[np.argmin(np.abs(at - t))]
            data[t, FACE] = data[ref, FACE] - data[ref, NOSE] + data[t, NOSE]
            conf[t, FACE] = FILLED
    data[:, HIPS] = rest[HIPS]
    conf[:, :25] = np.where(conf[:, :25] > 0, SEEN, 0.0)   # an arm guessed outside the picture is still drawn
    conf[:, HIPS] = SEEN
    conf[:, 25:33] = 0.0
    data[conf == 0] = 0.0
    return canonical(data), conf


def write_clip(path: Path, data: np.ndarray, conf: np.ndarray) -> None:
    np.savez_compressed(
        path, data=data.astype(np.float16), conf=np.round(conf * 255).astype(np.uint8),
        fps=np.float32(FPS), width=np.int32(CANVAS), height=np.int32(CANVAS),
    )


def reads_back(server: str, language: str, gloss: str, data: np.ndarray, conf: np.ndarray, stroke: tuple[int, int],
               rest: tuple[np.ndarray, np.ndarray]) -> str:
    """Synthesize this one sign as the engine would and ask the recognizer: "top1", "top5" or "miss".
    Only tracked hands are sent (the engine's `rest_hands = false`): the question is whether the
    clip is a good one, and recognizers trained on camera recordings stumble over a hand at rest."""
    def tracked(c: np.ndarray) -> np.ndarray:
        c = c.copy()
        c[..., LEFT_HAND.start:] = np.where(c[..., LEFT_HAND.start:] > PLACED, c[..., LEFT_HAND.start:], 0.0)
        return c

    segment = Segment(data[stroke[0]:stroke[1]], tracked(conf[stroke[0]:stroke[1]]), {"gloss": gloss, "kind": "sign"})
    d, c, _ = join([segment], (rest[0], tracked(rest[1])), SHOULDER_WIDTH)
    capture = {"frames": landmarks_to_frames(d, c, FPS), "width": CANVAS, "height": CANVAS}
    body = json.dumps({"language": language, "mode": "word", "top_k": 5, "capture": capture}).encode()
    req = urllib.request.Request(server.rstrip("/") + "/v1/recognize", data=body, headers={"content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=120) as r:
        tokens = json.load(r)["tokens"]
    if not tokens:
        return "miss"
    want = normalize(gloss)
    if normalize(tokens[0]["gloss"]) == want:
        return "top1"
    return "top5" if any(normalize(a["gloss"]) == want for a in tokens[0].get("alternatives", [])[:4]) else "miss"


def slug(gloss: str, taken: set[str]) -> str:
    base = re.sub(r"[^\w]+", "_", normalize(gloss)).strip("_") or "sign"
    name, n = base, 1
    while name in taken:
        n += 1
        name = f"{base}_{n}"
    taken.add(name)
    return name


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("manifests", nargs="+")
    ap.add_argument("--out", required=True, help="the lexicon directory to write (replaced if it exists)")
    ap.add_argument("--language", required=True, help="ISO 639-3 code of the signed language, e.g. ase")
    ap.add_argument("--root", help="OLD=NEW: rewrite the start of each npz path")
    ap.add_argument("--source", default="", help="name of the dataset the clips come from, for the index")
    ap.add_argument("--license", default="", help="the terms the clips are under, for the index")
    ap.add_argument("--license-file", help="… or a file with them")
    ap.add_argument("--signers", default="", help="comma-separated signer ids to prefer, best first (default: chosen automatically)")
    ap.add_argument("--server", help="an OpenSLI server recognizing this language: read every choice back and prefer clips it reads")
    ap.add_argument("--tries", type=int, default=4, help="candidates per gloss to read back before settling (with --server)")
    ap.add_argument("--only", help="comma-separated glosses to build (default: all)")
    ap.add_argument("--jobs", type=int, default=8)
    args = ap.parse_args()

    old, new = args.root.split("=", 1) if args.root else ("", "")
    only = {normalize(g) for g in args.only.split(",")} if args.only else None
    rows = []
    for manifest in args.manifests:
        for line in open(manifest, encoding="utf-8"):
            if not line.strip():
                continue
            row = json.loads(line)
            gloss = row.get("gloss")
            if not (isinstance(gloss, list) and len(gloss) == 1) or row.get("angle", "F") != "F":
                continue   # not one sign seen from the front
            if only is not None and normalize(gloss[0]) not in only:
                continue
            path = row["npz"]
            rows.append({
                "gloss": gloss[0], "signer": str(row.get("signer", "?")), "id": str(row.get("id", Path(path).stem)),
                "npz": new + path[len(old):] if old and path.startswith(old) else path,
            })
    if not rows:
        sys.exit("no usable rows in the manifest(s)")
    glosses = sorted({r["gloss"] for r in rows})
    print(f"{len(rows)} clips of {len(glosses)} glosses by {len({r['signer'] for r in rows})} signers", file=sys.stderr)

    # 1. measure every candidate
    with ProcessPoolExecutor(args.jobs) as pool:
        for i, m in pool.map(measure, [(i, r["npz"]) for i, r in enumerate(rows)], chunksize=32):
            rows[i].update(m)
    failed = collections.Counter(r["error"] for r in rows if "error" in r)
    measured = [r for r in rows if "error" not in r]
    if not all(any(k in r for r in measured) for k in ("rest_body", "rest_face")):
        sys.exit("no clip shows its signer at rest before the sign, so there is no rest pose to build")
    # a palm is its full length only when the hand is flat to the camera: take the long end of what was seen
    palm = float(np.percentile([r["palm"] for r in measured if r["palm"] and passes(r, GOOD)] or [0.3], 75))

    # 2. rank the candidates of each gloss
    candidates: dict[str, list[dict]] = collections.defaultdict(list)
    for r in measured:
        if passes(r, USABLE):
            candidates[r["gloss"]].append(r)
    for gloss, rs in candidates.items():
        typical = float(np.median([r["frames"] for r in rs]))
        for r in rs:
            r["score"] = score(r, typical)
            r["good"] = passes(r, GOOD) and not r["left"]
    signers = rank_signers(candidates, [s for s in args.signers.split(",") if s])
    place = {s: i for i, s in enumerate(signers)}
    for rs in candidates.values():
        rs.sort(key=lambda r: (not r["good"], place.get(r["signer"], len(place)) if r["good"] else 0, -r["score"]))

    # 3. the rest pose, then choose (reading back when there is a server) and write
    rest_data, rest_conf = build_rest(measured, palm)
    rest_frame = (canonical(rest_data), rest_conf)
    out = Path(args.out)
    work = out.with_name(out.name + ".building")
    if work.exists():
        shutil.rmtree(work)
    (work / "clips").mkdir(parents=True)
    write_clip(work / "rest.npz", rest_frame[0][None], rest_frame[1][None])

    def choose(gloss: str) -> tuple[str, dict | None, tuple | None, list[str]]:
        """The clip for a gloss: the first candidate, or with a server the first one that reads
        back (failing that, the first of those that came closest). Also every verdict, in order."""
        tried: list[tuple[str, dict, tuple]] = []
        for r in candidates.get(gloss, [])[: max(1, args.tries) if args.server else 1]:
            p = prepare(r["npz"])
            clip = finish(p, rest_data, palm)
            if not args.server:
                return gloss, r, (p, clip), []
            tried.append((reads_back(args.server, args.language, gloss, *clip, p.stroke, rest_frame), r, (p, clip)))
            if tried[-1][0] == "top1":
                break
        if not tried:
            return gloss, None, None, []
        _, r, made = min(tried, key=lambda t: VERDICTS.index(t[0]))
        return gloss, r, made, [t[0] for t in tried]

    signs: dict[str, dict] = {}
    dropped: dict[str, str] = {}
    taken: set[str] = set()
    verdicts: collections.Counter = collections.Counter()
    first_choice: collections.Counter = collections.Counter()
    # reading back waits on the server, and the server reads one utterance at a time anyway
    with ThreadPoolExecutor(4 if args.server else 1) as pool:
        for n, (gloss, r, made, tried) in enumerate(pool.map(choose, glosses), 1):
            if n % 200 == 0:
                print(f"{n}/{len(glosses)}", file=sys.stderr)
            if r is None:
                reasons = collections.Counter(x.get("error", "hands tracked too little, or too small or short") for x in rows if x["gloss"] == gloss)
                dropped[gloss] = reasons.most_common(1)[0][0]
                continue
            p, (data, conf) = made
            name = f"clips/{slug(gloss, taken)}.npz"
            write_clip(work / name, data[p.span[0]:p.span[1]], conf[p.span[0]:p.span[1]])
            signs[gloss] = {
                "clip": name, "stroke": [p.stroke[0] - p.span[0], p.stroke[1] - p.span[0]],
                "source": r["id"], "signer": r["signer"], "hands": r["hands"], "tracked": r["cover"],
            }
            if tried:
                signs[gloss]["readback"] = min(tried, key=VERDICTS.index)
                verdicts[signs[gloss]["readback"]] += 1
                first_choice[tried[0]] += 1

    licence = Path(args.license_file).read_text(encoding="utf-8").strip() if args.license_file else args.license
    by_signer = collections.Counter(e["signer"] for e in signs.values())
    index = {
        "format": FORMAT,
        "language": args.language,
        "fps": FPS,
        "aspect": 1.0,
        "rest": "rest.npz",
        "palm": round(palm * SHOULDER_WIDTH, 5),
        "body": {"shoulder_width": SHOULDER_WIDTH, "mid_shoulder": list(MID_SHOULDER)},
        "source": args.source,
        "license": licence,
        "built": {
            "by": "opensli-server scripts/build_lexicon.py",
            "on": datetime.date.today().isoformat(),
            "manifests": [Path(m).name for m in args.manifests],
            "clips_considered": len(rows),
            "signers": dict(by_signer.most_common()),
            "readback": dict(verdicts) if args.server else None,
            "readback_first_choice": dict(first_choice) if args.server else None,
            "dropped": dropped,
        },
        "signs": signs,
    }
    (work / "index.json").write_text(json.dumps(index, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    if out.exists():
        shutil.rmtree(out)
    work.rename(out)

    print(json.dumps({
        "glosses": len(signs), "dropped": len(dropped), "signers": dict(by_signer.most_common(8)),
        "unreadable_clips": dict(failed.most_common(5)), "readback": dict(verdicts) or None,
        "readback_first_choice": dict(first_choice) or None, "out": str(out),
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
