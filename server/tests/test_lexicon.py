import json
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

from opensli_server.app import create_app
from opensli_server.config import Config, SynthesisConfig
from opensli_server.engines import load_synthesizer
from opensli_server.fingerspelling import hand_landmarks, load_alphabet, spell
from opensli_server.frames import LEFT_HAND, RIGHT_HAND

L_SHOULDER, R_SHOULDER, L_ELBOW, R_ELBOW, L_WRIST, R_WRIST = 11, 12, 13, 14, 15, 16
WIDTH = 0.25  # shoulder width of the toy body


def body(right_wrist=(0.34, 0.74), left_wrist=(0.66, 0.74)) -> tuple[np.ndarray, np.ndarray]:
    """One frame of a toy signer: shoulders, arms, a nose, a few face points and two hands whose
    fingers continue the forearm. The right arm is on the viewer's left, as in a camera picture."""
    data = np.zeros((543, 3), np.float32)
    conf = np.zeros(543, np.float32)
    data[0, :2] = (0.5, 0.26)
    data[[L_SHOULDER, R_SHOULDER], :2] = [(0.625, 0.4), (0.375, 0.4)]
    data[[L_ELBOW, R_ELBOW], :2] = [(0.66, 0.6), (0.34, 0.6)]
    data[[L_WRIST, R_WRIST], :2] = [left_wrist, right_wrist]
    data[[23, 24], :2] = [(0.58, 0.75), (0.42, 0.75)]
    conf[:25] = 1
    data[33:43, :2] = (0.5, 0.25)
    conf[33:501] = 1
    for hand, wrist, elbow in ((LEFT_HAND, L_WRIST, L_ELBOW), (RIGHT_HAND, R_WRIST, R_ELBOW)):
        along = data[wrist, :2] - data[elbow, :2]
        along /= np.linalg.norm(along)
        data[hand, :2] = data[wrist, :2] + np.outer(np.linspace(0, 0.12, 21), along)
        conf[hand] = 1
    return data, conf


def sign(start, end, frames=12) -> tuple[np.ndarray, np.ndarray]:
    """A toy sign: the right hand goes from `start` to `end` while the left hangs."""
    clip = [body(right_wrist=tuple(np.add(start, np.subtract(end, start) * k / (frames - 1)))) for k in range(frames)]
    return np.stack([d for d, _ in clip]), np.stack([c for _, c in clip])


@pytest.fixture(scope="module")
def lexicon(tmp_path_factory) -> Path:
    root = tmp_path_factory.mktemp("lexicon")
    (root / "clips").mkdir()
    signs = {
        "book": ((0.42, 0.5), (0.5, 0.5)), "thank you": ((0.5, 0.3), (0.45, 0.45)),
        "me": ((0.48, 0.45), (0.5, 0.45)), "a": ((0.3, 0.42), (0.3, 0.4)),
    }
    index = {"format": "opensli-lexicon/1", "language": "ase", "fps": 30, "aspect": 1.0, "rest": "rest.npz", "signs": {}}
    for i, (gloss, (start, end)) in enumerate(signs.items()):
        data, conf = sign(start, end)
        np.savez(root / "clips" / f"{i}.npz", data=data.astype(np.float16), conf=(conf * 255).astype(np.uint8))
        index["signs"][gloss] = {"clip": f"clips/{i}.npz", "stroke": [2, 10]}
    data, conf = body()
    np.savez(root / "rest.npz", data=data[None], conf=conf[None])
    (root / "index.json").write_text(json.dumps(index), encoding="utf-8")
    return root


@pytest.fixture(scope="module")
def engine(lexicon):
    return load_synthesizer(SynthesisConfig(language="ase", engine="lexicon", dir=lexicon))


def test_the_python_hand_is_the_typescript_hand():
    # data/ase_alphabet.json carries what packages/core's handLandmarks() gives for every letter and digit
    alphabet = load_alphabet("ase")
    assert len(alphabet.shapes) == 26 + 10
    for letter, shape in alphabet.shapes.items():
        assert np.abs(hand_landmarks(shape) - alphabet.expected[letter]).max() < 1e-5, letter
    # a doubled letter slides toward the signer's right, which is the viewer's left
    hand = spell(alphabet, ["N", "N"], 30.0)
    assert hand[-1, 0, 0] == pytest.approx(-alphabet.double_slide) and hand[0, 0, 0] == 0


def test_text_becomes_signs_word_for_word(engine):
    assert engine.info == {"engine": "lexicon", "kinds": ["sign", "fingerspell"], "glosses": 4}
    plan = engine.plan_text("Thank you, Anna! I read the books a lot.")
    assert plan == [
        ("sign", "thank you"),   # the longest run of words that is an entry
        ("spell", "anna"),       # not in the lexicon
        ("sign", "me"),          # "i" is signed like "me"
        ("spell", "read"),
        ("sign", "book"),        # "the" is not signed; "books" is "book"
        ("spell", "lot"),        # "a" the article is not signed either, though the letter A has a clip
    ]
    assert engine.plan_text("b") == [("spell", "b")] and engine.plan_text("booking") == [("sign", "book")]
    # a number is spelled digit by digit; the numbers of a time stay apart
    clip = engine.synthesize("book 15:30", None)
    assert [(t["gloss"], t["kind"]) for t in clip["tokens"]] == [("book", "sign"), ("15", "fingerspell"), ("30", "fingerspell")]
    # glosses are taken as given
    assert engine.plan_glosses(["THANK-YOU", "a", "Anna"]) == [("sign", "thank you"), ("sign", "a"), ("spell", "Anna")]


def test_a_clip_is_one_continuous_motion_from_rest_to_rest(engine):
    clip = engine.synthesize("book Jazz thank you", None)
    frames, tokens = clip["frames"], clip["tokens"]
    assert clip["fps"] == 30 and clip["aspect"] == 1.0
    assert [(t["gloss"], t["kind"]) for t in tokens] == [("book", "sign"), ("JAZZ", "fingerspell"), ("thank you", "sign")]
    assert tokens[1]["text"] == "JAZZ" and tokens[0]["endFrame"] - tokens[0]["startFrame"] == 8   # the stroke
    spans = [(t["startFrame"], t["endFrame"]) for t in tokens]
    assert spans[0][0] > 0 and spans[-1][1] < len(frames)
    assert all(a < b for a, b in spans) and all(spans[i][1] < spans[i + 1][0] for i in range(2))
    assert [f["t"] for f in frames[:3]] == [0.0, 33.3, 66.7]

    rest, _ = body()
    for f in (frames[0], frames[-1]):
        assert np.allclose(np.asarray(f["pose"])[:, :2], rest[:33, :2], atol=1e-3)
    pose = np.stack([np.asarray(f["pose"])[:, :2] for f in frames])
    right = np.stack([np.asarray(f["rightHand"])[:, :2] for f in frames])   # both hands are in every frame
    assert all("leftHand" in f and "face" in f for f in frames)
    # nothing jumps: no wrist moves more than a fifth of a shoulder width between two frames …
    assert np.linalg.norm(np.diff(pose[:, [L_WRIST, R_WRIST]], axis=0), axis=-1).max() < 0.2 * WIDTH
    # … the hand stays on its arm and keeps its size through every transition …
    assert np.linalg.norm(right[:, 0] - pose[:, R_WRIST], axis=-1).max() < 1e-3
    start, end = spans[0]
    reach = np.linalg.norm(right[:, 20] - right[:, 0], axis=-1)
    assert reach[:start].min() > 0.9 * 0.12 and reach[:start].max() < 1.1 * 0.12
    # … and the spelling hand is the signer's right: on the viewer's left, beside the shoulder
    start, end = spans[1]
    assert right[start:end, 0, 0].max() < 0.375 and pose[start:end, R_WRIST, 1].max() < pose[start:end, R_ELBOW, 1].min()


def test_the_server_serves_it(engine):
    client = TestClient(create_app(Config(), {}, {"ase": engine}))
    r = client.post("/v1/synthesize", json={"language": "ase", "glosses": ["BOOK", "ME"]})
    assert r.status_code == 200 and r.json()["language"] == "ase"
    assert [t["gloss"] for t in r.json()["tokens"]] == ["book", "me"]
    # nothing in it can be signed or spelled with this alphabet
    r = client.post("/v1/synthesize", json={"language": "ase", "text": "안녕 + ?"})
    assert r.status_code == 422 and "can be signed" in r.json()["detail"]


def test_the_builder_cuts_a_recording_down_to_the_sign(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).parents[1] / "scripts"))
    import build_lexicon as build

    # a recording as a dataset has it: at rest, the right hand rises, signs (a slow sweep), returns
    rest, up_a, up_b = (0.34, 0.74), (0.42, 0.45), (0.52, 0.45)
    path = [rest] * 10 + [tuple(np.add(rest, np.subtract(up_a, rest) * k / 6)) for k in range(1, 7)]
    path += [tuple(np.add(up_a, np.subtract(up_b, up_a) * k / 20)) for k in range(1, 21)]
    path += [tuple(np.add(up_b, np.subtract(rest, up_b) * k / 6)) for k in range(1, 7)] + [rest] * 10
    frames = [body(right_wrist=p) for p in path]
    data = np.stack([d for d, _ in frames])
    conf = np.stack([c for _, c in frames])
    conf[:8, RIGHT_HAND] = conf[-8:, RIGHT_HAND] = 0     # a hand hanging at rest is usually not tracked
    conf[:, LEFT_HAND] = 0
    conf[22:24, RIGHT_HAND] = 0                          # … and is lost for a moment inside the sign
    data[..., 0] = (data[..., 0] - 0.5) * 0.5 + 0.6      # a wide picture with the signer off-centre
    np.savez(tmp_path / "clip.npz", data=data.astype(np.float16), conf=(conf * 255).astype(np.uint8),
             fps=np.float32(30), width=np.int32(1280), height=np.int32(640))

    p = build.prepare(str(tmp_path / "clip.npz"))
    assert p.active == [False, True] and p.metrics["hands"] == "right" and not p.metrics["left"]
    assert 14 <= p.stroke[0] <= 18 and 34 <= p.stroke[1] <= 38        # the sweep, without the rise and the return
    assert p.metrics["cover"] == pytest.approx(1 - 2 / (p.stroke[1] - p.stroke[0]), abs=0.01)
    assert (p.conf[22:24, RIGHT_HAND] == build.FILLED).all()          # the dropout is bridged
    # on the common body: shoulders one unit apart around the origin, whatever the picture was
    assert np.allclose(p.data[:, L_SHOULDER, :2], (0.5, 0), atol=1e-2) and np.allclose(p.data[:, R_SHOULDER, :2], (-0.5, 0), atol=1e-2)
