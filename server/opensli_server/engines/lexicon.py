"""Sign output from a lexicon: text or glosses → recorded signs joined into one motion, with the
words the lexicon lacks fingerspelled by OpenSLI's generated hand.

Text is mapped to signs WORD FOR WORD. That is not translation into the signed language: the
signs come out in the order of the written words, with none of the sign language's own grammar
(its word order, its use of space, what the face does). It is the signed counterpart of reading
a sentence out one word at a time. A caller that has glosses in signing order passes `glosses`,
which are used as given.

A lexicon is a directory (scripts/build_lexicon.py builds one from labelled pose clips):

  index.json     {"format": "opensli-lexicon/1", "language": "ase", "fps": 30, "aspect": 1.0,
                  "rest": "rest.npz", "palm": 0.08,
                  "signs": {"thank you": {"clip": "clips/thank_you.npz", "stroke": [14, 43]}, …}}
  rest.npz       one frame: the pose a sentence starts from and returns to
  clips/*.npz    one sign each

A clip is `data` (T, 543, 3) and `conf` (T, 543) in the MediaPipe Holistic layout (33 body,
468 face, 21 left-hand, 21 right-hand points): x and y normalized to a frame of `aspect` with
the origin top-left, z in units of x. conf is 0 where a point is absent, 1 where it was tracked,
and on a hand 0.5 where it was interpolated across a tracking gap and 0.25 where it was not
seen at all and a relaxed hand was put on the wrist (an arm at rest). Every clip is at `fps`
and already normalized to ONE body: the shoulders are the same width and in the same place as
in the rest pose, which is what lets signs recorded from different people join. `stroke` is
the half-open frame range to join on, the sign without its rise from and return to rest
(default: the whole clip). `palm` is the wrist-to-middle-knuckle length of a hand held flat to
the camera, which sizes the generated hand (default: a quarter of the shoulder width). Other
keys (where a clip came from, its licence) are for people; the engine ignores them.

`rest_hands = false` in the engine's configuration leaves those put-there hands out, so an arm
at rest ends at the wrist, as it does in most camera recordings. A person watching wants the
hands; a recognizer trained on such recordings reads the output better without them.

Joining: the clip starts and ends in the rest pose; between two signs every point follows an
eased curve whose length depends on how far the hands have to travel, the arms leave a sign
with the velocity they had in it, and a hand turns from one orientation to the next instead of
melting through it.
"""
from __future__ import annotations

import functools
import json
import re
from dataclasses import dataclass

import numpy as np

from ..config import SynthesisConfig
from ..fingerspelling import DATA, Alphabet, ease, load_alphabet, spell
from ..frames import LEFT_HAND, N_POINTS, RIGHT_HAND, landmarks_to_frames

FORMAT = "opensli-lexicon/1"

# body points of the 33-point pose
NOSE, L_SHOULDER, R_SHOULDER, L_ELBOW, R_ELBOW, L_WRIST, R_WRIST = 0, 11, 12, 13, 14, 15, 16
ARMS = [L_ELBOW, R_ELBOW, L_WRIST, R_WRIST]
FACE = slice(33, 501)
# (hand, its wrist and elbow in the pose, the pose's own points on that hand)
SIDES = ((LEFT_HAND, L_WRIST, L_ELBOW, (17, 19, 21)), (RIGHT_HAND, R_WRIST, R_ELBOW, (18, 20, 22)))

REST_HOLD = (4, 6)        # frames of rest pose before the first sign and after the last
TRANSITION = (5, 16)      # frames between two signs: at least, at most
TRAVEL_FRAMES = 9.0       # … plus this many per shoulder width the hands travel
CARRY = 0.5               # how much of a sign's end velocity carries into the transition
CLIP_CACHE = 512          # clips kept in memory (about 130 kB each)
PLACED = 0.3              # a hand with conf under this was put there by the lexicon's builder, not tracked

# where the fingerspelling hand is held: the wrist relative to the dominant (right) shoulder, in
# shoulder widths (x toward the viewer's right, y down), and how far in front of the shoulder
SPELL_HOME = (-0.38, 0.2)
SPELL_REACH = 0.6


class NothingToSign(ValueError):
    pass


@dataclass(frozen=True)
class Segment:
    """A stretch of signing to be joined: one sign, or one fingerspelled word."""
    data: np.ndarray            # (T, 543, 3) float32
    conf: np.ndarray            # (T, 543) float32
    token: dict                 # gloss, kind (, text)
    moving: bool = True         # False: the ends are held still, so no velocity carries over
    tail: int = 0               # frames at the end that belong to no token (a pause after a spelled word)


def _wrap(angle):
    return (angle + np.pi) % (2 * np.pi) - np.pi


def _turn(points: np.ndarray, angle) -> np.ndarray:
    """(…, 21, 3) hand points turned in the picture plane by `angle` (radians, per leading index)."""
    c, s = np.cos(angle)[..., None], np.sin(angle)[..., None]
    x, y = points[..., 0], points[..., 1]
    return np.stack([x * c - y * s, x * s + y * c, points[..., 2]], axis=-1)


def _heading(hand: np.ndarray, forearm: float) -> float:
    """Which way a hand points in the picture: wrist → middle knuckle. A hand pointing at the
    camera has no such direction, so it takes its forearm's."""
    d = hand[9, :2] - hand[0, :2]
    if np.hypot(*d) < 0.25 * np.linalg.norm(hand[9] - hand[0]) or not np.any(d):
        return forearm
    return float(np.arctan2(d[1], d[0]))


def transition(a: tuple, b: tuple, va: np.ndarray, vb: np.ndarray, n: int) -> tuple[np.ndarray, np.ndarray]:
    """`n` frames from frame `a` to frame `b` (each (data (543, 3), conf (543,)), neither included).

    Every point eases from where it is to where it has to be. The arms also keep `va` / arrive
    with `vb` (per-frame velocities of the four arm points, (4, 3)), so a sign that ends in
    motion is not stopped dead. A hand is moved with its wrist and turned from its old heading
    to its new one while its shape changes, because blending two hand poses point by point
    shrinks the hand to a knot halfway whenever the two point in different directions. A hand
    or face present on one side only is carried with its wrist or the nose, not dropped."""
    (da, ca), (db, cb) = a, b
    u = np.arange(1, n + 1, dtype=np.float32) / (n + 1)
    s = ease(u)
    data = da[None] + (db - da)[None] * s[:, None, None]
    conf = ca[None] + (cb - ca)[None] * s[:, None]

    # cubic Hermite on the arms; a tangent longer than the way to go would swing past the target
    chord = np.linalg.norm(db[ARMS] - da[ARMS], axis=1, keepdims=True)
    for v, h in ((va, u**3 - 2 * u**2 + u), (vb, u**3 - u**2)):
        m = v * (n + 1) * CARRY
        m = m * np.minimum(1.0, 1.5 * chord / np.maximum(np.linalg.norm(m, axis=1, keepdims=True), 1e-9))
        data[:, ARMS] += h[:, None, None] * m[None]

    if (ca[FACE].max() > 0) != (cb[FACE].max() > 0):
        have, c = (da, ca) if ca[FACE].max() > 0 else (db, cb)
        data[:, FACE] = have[None, FACE] - have[NOSE] + data[:, None, NOSE]
        conf[:, FACE] = c[FACE]

    for hand, wrist, elbow, on_hand in SIDES:
        in_a, in_b = ca[hand].max() > 0, cb[hand].max() > 0
        if not (in_a or in_b):
            continue
        fore_a = float(np.arctan2(*(da[wrist, :2] - da[elbow, :2])[::-1]))
        fore_b = float(np.arctan2(*(db[wrist, :2] - db[elbow, :2])[::-1]))
        sweep = _wrap(fore_b - fore_a)
        if in_a and in_b:
            ha, hb = da[hand], db[hand]
            head_a, head_b = _heading(ha, fore_a), _heading(hb, fore_b)
        elif in_a:  # the hand keeps its shape and its angle to the forearm
            ha, head_a = da[hand], _heading(da[hand], fore_a)
            hb, head_b = ha + np.append(db[wrist, :2] - ha[0, :2], 0), head_a + sweep
        else:
            hb, head_b = db[hand], _heading(db[hand], fore_b)
            ha, head_a = hb + np.append(da[wrist, :2] - hb[0, :2], 0), head_b - sweep
        turn = _wrap(head_b - head_a)
        # half a turn can go either way round: go the way the forearm goes
        if abs(turn) > 2 * np.pi / 3 and abs(sweep) > 0.35 and np.sign(turn) != np.sign(sweep):
            turn -= 2 * np.pi * np.sign(turn)
        shape_a = _turn((ha - ha[0])[None], np.array([-head_a]))[0]
        shape_b = _turn((hb - hb[0])[None], np.array([-head_b]))[0]
        shape = shape_a[None] + (shape_b - shape_a)[None] * s[:, None, None]
        # the hand's own wrist point sits a little off the body's: keep that offset, eased. Hand
        # depth is relative to the hand's wrist (as MediaPipe gives it), so only x and y move.
        root = ha[0] + (hb[0] - ha[0]) * s[:, None]
        off_a, off_b = ha[0, :2] - da[wrist, :2], hb[0, :2] - db[wrist, :2]
        root[:, :2] = data[:, wrist, :2] + off_a + (off_b - off_a) * s[:, None]
        data[:, hand] = _turn(shape, head_a + turn * s) + root[:, None]
        conf[:, hand] = 1.0
        for p in on_hand:  # the pose's knuckle points ride along with the wrist
            data[:, p] = data[:, wrist] + (da[p] - da[wrist])[None] + ((db[p] - db[wrist]) - (da[p] - da[wrist]))[None] * s[:, None]
    return data, conf


def transition_frames(a: tuple, b: tuple, unit: float) -> int:
    """How long a transition should take: longer the farther a wrist or fingertip has to go
    (`unit` is the shoulder width)."""
    (da, ca), (db, cb) = a, b
    points = [L_WRIST, R_WRIST]
    points += [hand.start + tip for hand in (LEFT_HAND, RIGHT_HAND) if ca[hand].max() > 0 and cb[hand].max() > 0 for tip in (8, 20)]
    travel = np.linalg.norm(db[points, :2] - da[points, :2], axis=1).max() / unit
    return int(np.clip(round(TRANSITION[0] + TRAVEL_FRAMES * travel), *TRANSITION))


def join(segments: list[Segment], rest: tuple, unit: float) -> tuple[np.ndarray, np.ndarray, list[tuple[int, int]]]:
    """rest → each segment in turn → rest, as one (data, conf) with each segment's
    [start, end) frame span."""
    still = np.zeros((len(ARMS), 3), np.float32)

    def velocity(seg: Segment, at_end: bool) -> np.ndarray:
        d = seg.data
        if not seg.moving or len(d) < 3:
            return still
        return (d[-1, ARMS] - d[-3, ARMS]) / 2 if at_end else (d[2, ARMS] - d[0, ARMS]) / 2

    rest_data, rest_conf = rest
    data = [np.repeat(rest_data[None], REST_HOLD[0], 0)]
    conf = [np.repeat(rest_conf[None], REST_HOLD[0], 0)]
    spans = []
    at = REST_HOLD[0]
    last, v_last = rest, still
    for seg in segments:
        first = (seg.data[0], seg.conf[0])
        d, c = transition(last, first, v_last, velocity(seg, False), transition_frames(last, first, unit))
        at += len(d)
        spans.append((at, at + len(seg.data) - seg.tail))
        at += len(seg.data)
        data += [d, seg.data]
        conf += [c, seg.conf]
        last, v_last = (seg.data[-1], seg.conf[-1]), velocity(seg, True)
    d, c = transition(last, rest, v_last, still, transition_frames(last, rest, unit))
    data += [d, np.repeat(rest_data[None], REST_HOLD[1], 0)]
    conf += [c, np.repeat(rest_conf[None], REST_HOLD[1], 0)]
    return np.concatenate(data), np.concatenate(conf), spans


def elbow_for(shoulder: np.ndarray, wrist: np.ndarray, upper: float, fore: float, side: float) -> np.ndarray:
    """Two-bone IK in 3D: where the elbow is for a shoulder and a wrist `upper` and `fore` apart
    from it. Of the circle of possible elbows it picks the lowest, a little outward (`side`: -1
    for the signer's right arm, which is on the viewer's left) and behind the hand. z grows
    away from the camera."""
    to_wrist = wrist - shoulder
    reach = float(np.clip(np.linalg.norm(to_wrist), abs(upper - fore) * 1.05 + 1e-6, (upper + fore) * 0.98))
    axis = to_wrist / max(np.linalg.norm(to_wrist), 1e-9)
    along = (upper**2 - fore**2 + reach**2) / (2 * reach)
    radius = np.sqrt(max(upper**2 - along**2, 0.0))
    pole = np.array((0.3 * side, 1.0, 0.25))
    pole = pole - axis * np.dot(pole, axis)
    return shoulder + axis * along + pole / max(np.linalg.norm(pole), 1e-9) * radius


# --- text → what to sign ---------------------------------------------------------------------

_WORD = re.compile(r"[^\W_]+(?:'[^\W_]+)*")


def normalize(gloss: str) -> str:
    """The form glosses and words are compared in: case, punctuation and the hyphens and
    underscores of gloss notation do not matter ("THANK-YOU" is "thank you")."""
    return " ".join(_WORD.findall(gloss.replace("’", "'").casefold()))


def english_bases(word: str):
    """Candidate base forms of an inflected English word: plural, possessive, -ing, -ed. Only a
    candidate that is itself in the lexicon is used, so a wrong guess costs nothing."""
    if word.endswith("'s"):
        yield word[:-2]
    elif word.endswith("s'"):
        yield word[:-1]
        yield word[:-2]
    if word.endswith("ies"):
        yield word[:-3] + "y"
    if word.endswith("es"):
        yield word[:-2]
    if word.endswith("s") and not word.endswith("ss"):
        yield word[:-1]
    for suffix in ("ing", "ed"):
        if word.endswith(suffix) and len(word) > len(suffix) + 1:
            stem = word[: -len(suffix)]
            yield stem                       # walking → walk
            yield stem + "e"                 # making → make
            if len(stem) > 2 and stem[-1] == stem[-2]:
                yield stem[:-1]              # running → run
            if suffix == "ed" and stem.endswith("i"):
                yield stem[:-1] + "y"        # studied → study


INFLECTION = {"english": english_bases}


@functools.lru_cache(maxsize=None)
def load_words(language: str) -> dict:
    """What OpenSLI knows about writing → signs for `language` (data/<language>_words.json):
    written words the signed language has no sign for, and words that share another's sign."""
    path = DATA / f"{language}_words.json"
    raw = json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}
    return {"skip": frozenset(raw.get("skip", [])), "same": dict(raw.get("same", {})), "bases": INFLECTION.get(raw.get("inflection"))}


class LexiconSynthesizer:
    def __init__(self, cfg: SynthesisConfig):
        index_path = cfg.dir / "index.json"
        if not index_path.is_file():
            raise RuntimeError(f"the lexicon engine found no index.json in {cfg.dir} (scripts/build_lexicon.py builds a lexicon)")
        index = json.loads(index_path.read_text(encoding="utf-8"))
        if index.get("format") != FORMAT:
            raise RuntimeError(f"{index_path}: format {index.get('format')!r}, this engine reads {FORMAT!r}")
        if index.get("language", cfg.language) != cfg.language:
            raise RuntimeError(f"{index_path} is a lexicon of {index['language']!r} but is configured for {cfg.language!r}")
        self._dir = cfg.dir
        self._face = cfg.face
        self._rest_hands = bool(cfg.options.get("rest_hands", True))
        self._fps = float(index.get("fps", 30))
        self._aspect = float(index.get("aspect", 1.0))
        self._signs: dict[str, dict] = index["signs"]
        self._keys = {normalize(gloss): gloss for gloss in self._signs}
        self._longest = max((len(k.split()) for k in self._keys), default=1)
        self._clip = functools.lru_cache(maxsize=CLIP_CACHE)(self._read_clip)

        rest_data, rest_conf = self._read(index.get("rest", "rest.npz"))
        self._rest = (rest_data[0].astype(np.float32), rest_conf[0].astype(np.float32))
        pose = self._rest[0]
        self._unit = float(np.linalg.norm(pose[L_SHOULDER, :2] - pose[R_SHOULDER, :2]))
        if not self._unit > 0:
            raise RuntimeError(f"{cfg.dir}: the rest pose has no shoulders")
        self._palm = float(index.get("palm") or 0.25 * self._unit)
        self._upper = float(np.linalg.norm(pose[R_ELBOW, :2] - pose[R_SHOULDER, :2])) or 0.75 * self._unit
        self._fore = float(np.linalg.norm(pose[R_WRIST, :2] - pose[R_ELBOW, :2])) or 0.65 * self._unit

        self._alphabet: Alphabet | None = load_alphabet(cfg.language)
        self._words = load_words(cfg.language)
        kinds = ["sign"] + (["fingerspell"] if self._alphabet else [])
        self.info = {"engine": "lexicon", "kinds": kinds, "glosses": len(self._signs)}

    # --- the lexicon -------------------------------------------------------------------------

    def _read(self, name: str) -> tuple[np.ndarray, np.ndarray]:
        path = (self._dir / name).resolve()
        if self._dir.resolve() not in path.parents:
            raise RuntimeError(f"lexicon entry {name!r} points outside {self._dir}")
        with np.load(path) as z:
            data, conf = z["data"], z["conf"]
        if data.ndim != 3 or data.shape[1:] != (N_POINTS, 3) or conf.shape != data.shape[:2]:
            raise RuntimeError(f"{path}: expected data (T, {N_POINTS}, 3) and conf (T, {N_POINTS}), got {data.shape} and {conf.shape}")
        conf = conf.astype(np.float32) / 255.0 if conf.dtype == np.uint8 else conf.astype(np.float32)
        if not self._rest_hands:
            for hand in (LEFT_HAND, RIGHT_HAND):
                conf[:, hand] = np.where(conf[:, hand] < PLACED, 0.0, conf[:, hand])
        return data, conf

    def _read_clip(self, gloss: str) -> tuple[np.ndarray, np.ndarray]:
        """A sign's stroke. Cached and shared between requests, so the arrays are read-only."""
        entry = self._signs[gloss]
        data, conf = self._read(entry["clip"])
        start, end = entry.get("stroke") or (0, len(data))
        data, conf = data[start:end].astype(np.float32), conf[start:end]
        if not len(data):
            raise RuntimeError(f"lexicon entry {gloss!r}: its stroke {entry.get('stroke')} is empty")
        data.flags.writeable = conf.flags.writeable = False
        return data, conf

    def __contains__(self, gloss: str) -> bool:
        return normalize(gloss) in self._keys

    # --- writing → signs ---------------------------------------------------------------------

    def plan_text(self, text: str) -> list[tuple[str, str]]:
        """Text → [("sign", gloss) | ("spell", word)], word for word (see the module docstring).

        The longest run of words that is a lexicon entry wins ("thank you", "ice cream"). A
        word the lexicon lacks is tried without its inflection (books → book, wanted → want)
        and otherwise spelled, a number digit by digit. Single letters are always spelled by the
        generated hand, and the written language's own grammar words (`skip` in
        data/<language>_words.json) are left out, since spelling out "is" and "the" is not
        what a signer does."""
        words = normalize(text).split()
        skip, same, bases = self._words["skip"], self._words["same"], self._words["bases"]
        plan: list[tuple[str, str]] = []
        i = 0
        while i < len(words):
            for n in range(min(self._longest, len(words) - i), 1, -1):
                phrase = " ".join(words[i:i + n])
                if phrase in self._keys:
                    plan.append(("sign", self._keys[phrase]))
                    i += n
                    break
            else:
                word = words[i]
                i += 1
                target = same.get(word)
                if target in self._keys:
                    plan.append(("sign", self._keys[target]))
                elif word in skip:
                    continue
                elif len(word) == 1:
                    plan.append(("spell", word))
                elif word in self._keys:
                    plan.append(("sign", self._keys[word]))
                else:
                    base = next((b for b in (bases(word) if bases else ()) if len(b) > 1 and b in self._keys), None)
                    plan.append(("sign", self._keys[base]) if base else ("spell", word))
        return plan

    def plan_glosses(self, glosses: list[str]) -> list[tuple[str, str]]:
        """Glosses are taken as given, in the order given: looked up, else spelled."""
        return [("sign", self._keys[key]) if (key := normalize(g)) in self._keys else ("spell", g) for g in glosses]

    # --- signs → frames ----------------------------------------------------------------------

    def _spelled(self, letters: list[str], pause: bool) -> Segment:
        """A fingerspelled word on the lexicon's body: the generated hand held beside the chin
        on the signer's right, the right arm bent to reach it, everything else at rest.
        `pause`: hold the last letter a moment longer, because another spelled word follows."""
        alphabet = self._alphabet
        hand = spell(alphabet, letters, self._fps)
        tail = max(1, round(alphabet.word_gap_ms * self._fps / 1000)) if pause else 0
        if tail:
            hand = np.concatenate([hand, np.repeat(hand[-1:], tail, 0)])
        rest_data, rest_conf = self._rest
        data = np.repeat(rest_data[None], len(hand), 0)
        conf = np.repeat(rest_conf[None], len(hand), 0)
        shoulder = np.array((*rest_data[R_SHOULDER, :2], 0.0))
        home = shoulder + np.array((SPELL_HOME[0], SPELL_HOME[1], -SPELL_REACH)) * self._unit
        # model space (x right, y up, z toward the viewer) → the frame (y down, z away from the camera)
        points = home + hand * np.array((1.0, -1.0, -1.0)) * self._palm
        for t, wrist in enumerate(points[:, 0]):
            data[t, R_ELBOW] = elbow_for(shoulder, wrist, self._upper, self._fore, side=-1.0)
        data[:, R_WRIST] = points[:, 0]
        data[:, [18, 20, 22]] = points[:, [17, 5, 2]]
        data[:, RIGHT_HAND] = points
        data[:, RIGHT_HAND, 2] -= points[:, :1, 2]  # hand depth is relative to its wrist, as MediaPipe gives it
        conf[:, [R_ELBOW, R_WRIST, 18, 20, 22]] = 1.0
        conf[:, RIGHT_HAND] = 1.0
        word = "".join(letters)
        return Segment(data, conf, {"gloss": word, "text": word, "kind": "fingerspell"}, moving=False, tail=tail)

    def synthesize(self, text: str | None, glosses: list[str] | None) -> dict:
        if glosses is not None:
            plan = self.plan_glosses(glosses)
        elif text and text.strip():
            plan = self.plan_text(text)
        else:
            raise NothingToSign("no text to sign")
        # what cannot be spelled either (a symbol, another script) is in no frame and gets no token
        items: list[tuple[str, object]] = []
        for kind, value in plan:
            if kind == "sign":
                items.append((kind, value))
            elif self._alphabet and (letters := self._alphabet.spellable(value)):
                items.append((kind, letters))
        if not items:
            raise NothingToSign(f"nothing in {(glosses if glosses is not None else text)!r} can be signed or spelled")

        segments = []
        for i, (kind, value) in enumerate(items):
            if kind == "sign":
                data, conf = self._clip(value)
                segments.append(Segment(data, conf, {"gloss": value, "kind": "sign"}))
            else:
                segments.append(self._spelled(value, pause=i + 1 < len(items) and items[i + 1][0] == "spell"))
        data, conf, spans = join(segments, self._rest, self._unit)
        tokens = [
            {**seg.token, "confidence": 1.0, "startFrame": start, "endFrame": end}
            for seg, (start, end) in zip(segments, spans)
        ]
        return {
            "fps": self._fps,
            "aspect": self._aspect,
            "frames": landmarks_to_frames(data, conf, self._fps, self._face),
            "tokens": tokens,
        }
