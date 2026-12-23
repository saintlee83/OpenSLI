import numpy as np
import pytest
from fastapi.testclient import TestClient

from opensli_server.app import create_app
from opensli_server.config import Config, load
from opensli_server.frames import (
    FACE_V2, LEFT_HAND, POSE, RIGHT_HAND, CaptureError, capture_to_landmarks, landmarks_to_frames, resample,
)
from opensli_server.interpret import InterpretationUnavailable, render_tokens


def frame(t, x=0.5, hands=True, face=False):
    f = {"t": t, "pose": [[x, 0.4, 0.0, 0.9]] * 33}
    if hands:
        f["rightHand"] = [[x, 0.5]] * 21
    if face:
        f["face"] = [[0.5, 0.2]] * 132
    return f


def capture(frames):
    return {"frames": frames, "width": 1280, "height": 720}


class FakeRecognizer:
    info = {"model": "fake", "kinds": ["sign"], "glosses": 2, "modes": ["word", "continuous"]}

    def __init__(self):
        self.seen = None

    def recognize(self, clip, mode, top_k):
        self.seen = (clip, mode, top_k)
        if mode == "word":
            raise ValueError("the shoulders were never visible")
        return [
            {"gloss": "store", "kind": "sign", "confidence": 0.9, "startMs": 0, "endMs": 500,
             "alternatives": [{"gloss": "shop", "confidence": 0.05}]},
            {"gloss": "go", "kind": "sign", "confidence": 0.8, "startMs": 600, "endMs": 900, "alternatives": []},
        ]


class FakeSynthesizer:
    info = {"engine": "fake", "kinds": ["sign"], "glosses": 1}

    def synthesize(self, text, glosses):
        if text == "???":
            raise ValueError("no signable words")
        words = glosses or text.split()
        return {"fps": 30.0, "aspect": 1.0, "frames": [{"t": 0.0}],
                "tokens": [{"gloss": w, "kind": "sign", "confidence": 1.0, "startFrame": 0, "endFrame": 1} for w in words]}


class FakeInterpreter:
    def __init__(self, fail=False):
        self.fail, self.calls = fail, []

    async def interpret(self, tokens, language, context=None):
        self.calls.append((tokens, language, context))
        if self.fail:
            raise InterpretationUnavailable("the language model is rate limited; try again shortly")
        return "I am going to the store."


def client(interpreter=None, recognizer=None):
    recognizer = recognizer or FakeRecognizer()
    app = create_app(Config(), {"ase": recognizer}, {"kvk": FakeSynthesizer()}, interpreter)
    return TestClient(app), recognizer


# --- frames ---------------------------------------------------------------------------------

def test_capture_places_each_part_in_the_holistic_layout():
    clip = capture_to_landmarks(capture([frame(0, face=True), frame(40, face=True)]))
    assert clip.data.shape == (2, 543, 3) and clip.fps == 30.0 and (clip.width, clip.height) == (1280, 720)
    assert clip.conf[0, POSE].min() == pytest.approx(0.9)
    assert clip.conf[0, RIGHT_HAND].min() == 1 and clip.conf[0, LEFT_HAND].max() == 0
    seen = np.nonzero(clip.conf[0, 33:501])[0]
    assert seen.tolist() == sorted(FACE_V2)


def test_capture_is_resampled_by_capture_time_not_frame_count():
    # 10 frames over 900 ms, unevenly spaced, moving at a constant speed in x
    ts = [0, 50, 200, 250, 400, 450, 600, 700, 850, 900]
    clip = capture_to_landmarks(capture([frame(t, x=t / 1000) for t in ts]))
    assert len(clip.data) == 28  # 0.9 s at 30 fps, both ends included
    x = clip.data[:, 0, 0]
    assert np.allclose(x, np.arange(28) / 30, atol=1e-4)


def test_a_point_seen_on_one_side_of_a_gap_is_not_interpolated():
    data = np.zeros((2, 543, 3), np.float32)
    conf = np.zeros((2, 543), np.float32)
    data[1, 0] = [1, 1, 0]
    conf[1, 0] = 1
    out, out_conf = resample(data, conf, np.array([0.0, 0.1]), 30.0)
    assert out_conf[:, 0].tolist() == [0, 0, 1, 1]
    assert out[:, 0, 0].tolist() == [0, 0, 1, 1]


@pytest.mark.parametrize("bad, where", [
    ({"frames": [], "width": 1, "height": 1}, "capture.frames"),
    ({"frames": [frame(0)], "width": 0, "height": 1}, "capture.width"),
    (capture([{"t": 0, "pose": [[0, 0]] * 5}]), "frames[0].pose"),
    (capture([{"t": 0, "rightHand": [[0, float("nan")]] * 21}]), "frames[0].rightHand"),
    (capture([frame(0), frame(0)]), "must increase"),
    (capture([frame(0), frame(5000)]), "frames per second"),
    (capture([{"t": i * 199} for i in range(700)]), "at most 120 s"),
    (capture([{"pose": []}]), "frames[0].t"),
])
def test_bad_captures_say_where(bad, where):
    with pytest.raises(CaptureError, match=where.replace("[", r"\[").replace("]", r"\]")):
        capture_to_landmarks(bad)


def test_landmarks_round_trip_to_frames():
    clip = capture_to_landmarks(capture([frame(0, face=True), frame(40, hands=False)]))
    frames = landmarks_to_frames(clip.data, clip.conf, clip.fps)
    assert set(frames[0]) == {"t", "pose", "rightHand", "face"}
    assert "rightHand" not in frames[1] and "face" not in frames[1]
    assert frames[0]["pose"][0] == [0.5, 0.4, 0.0, 0.9] and len(frames[0]["face"]) == 132


# --- API ------------------------------------------------------------------------------------

def test_info_lists_what_is_configured():
    c, _ = client()
    info = c.get("/v1/info").json()
    assert info["protocol"] == "opensli/0.1"
    assert info["recognition"] == [{"language": "ase", **FakeRecognizer.info}]
    assert info["synthesis"][0]["language"] == "kvk" and info["interpretation"] is False


def test_recognize_returns_tokens_and_their_text():
    c, rec = client()
    r = c.post("/v1/recognize", json={"language": "ase", "capture": capture([frame(0), frame(33), frame(66)]), "top_k": 3})
    assert r.status_code == 200
    body = r.json()
    assert body["text"] == "store go" and [t["gloss"] for t in body["tokens"]] == ["store", "go"]
    assert "interpreted" not in body
    clip, mode, top_k = rec.seen
    assert mode == "continuous" and top_k == 3 and clip.fps == 30.0


def test_recognize_with_interpretation_replaces_the_text():
    interp = FakeInterpreter()
    c, _ = client(interp)
    r = c.post("/v1/recognize", json={"language": "ase", "interpret": True, "context": "a search box",
                                      "capture": capture([frame(0), frame(33)])}).json()
    assert r["text"] == "I am going to the store." and r["interpreted"] is True
    assert interp.calls[0][1:] == ("ase", "a search box")


def test_a_failed_interpretation_still_returns_the_reading():
    c, _ = client(FakeInterpreter(fail=True))
    r = c.post("/v1/recognize", json={"language": "ase", "interpret": True, "capture": capture([frame(0), frame(33)])})
    assert r.status_code == 200
    assert r.json()["text"] == "store go" and r.json()["interpreted"] is False and "rate limited" in r.json()["interpretError"]


@pytest.mark.parametrize("body, status, detail", [
    ({"language": "kvk", "capture": {}}, 404, "no recognition engine for 'kvk'"),
    ({"capture": {}}, 400, "language"),
    ({"language": "ase", "mode": "sentence", "capture": {}}, 400, "mode"),
    ({"language": "ase"}, 400, "capture"),
    ({"language": "ase", "capture": {"frames": [], "width": 1, "height": 1}}, 422, "capture.frames"),
    ({"language": "ase", "mode": "word", "capture": capture([frame(0)])}, 422, "shoulders"),
])
def test_recognize_errors(body, status, detail):
    c, _ = client()
    r = c.post("/v1/recognize", json=body)
    assert r.status_code == status and detail in r.json()["detail"]


def test_synthesize_text_or_glosses():
    c, _ = client()
    r = c.post("/v1/synthesize", json={"language": "kvk", "glosses": ["버스", "도착"]}).json()
    assert r["language"] == "kvk" and [t["gloss"] for t in r["tokens"]] == ["버스", "도착"] and r["fps"] == 30.0
    assert c.post("/v1/synthesize", json={"language": "kvk", "text": "???"}).status_code == 422
    assert c.post("/v1/synthesize", json={"language": "kvk"}).status_code == 400
    assert c.post("/v1/synthesize", json={"language": "ase", "text": "hi"}).status_code == 404
    assert c.post("/v1/synthesize", json={"language": "kvk", "text": "가" * 501}).status_code == 413
    assert c.post("/v1/synthesize", json={"language": "kvk", "glosses": ["가" * 501]}).status_code == 413


def test_body_cap_holds_without_content_length():
    app = create_app(Config(max_body_mb=0.001), {}, {"kvk": FakeSynthesizer()})
    chunks = (b'{"language": "kvk", "text": "' + b"x" * 512 + b'"}' for _ in range(4))  # chunked: no Content-Length
    assert TestClient(app).post("/v1/synthesize", content=chunks, headers={"content-type": "application/json"}).status_code == 413


def test_other_sites_cannot_use_the_engines():
    c, _ = client()
    ok = {"language": "kvk", "text": "버스"}
    # a page on this machine, or the extension, may; another site may not, even in a "simple" request
    assert c.post("/v1/synthesize", json=ok, headers={"origin": "http://localhost:5180"}).status_code == 200
    assert c.post("/v1/synthesize", json=ok, headers={"origin": "chrome-extension://" + "a" * 32}).status_code == 200
    assert c.post("/v1/synthesize", json=ok, headers={"origin": "https://evil.example"}).status_code == 403
    plain = {"content-type": "text/plain"}
    assert c.post("/v1/synthesize", content='{"language": "kvk", "text": "버스"}', headers=plain).status_code == 415
    # and the browser's preflight is refused for it
    pre = {"origin": "https://evil.example", "access-control-request-method": "POST", "access-control-request-headers": "content-type"}
    assert c.options("/v1/synthesize", headers=pre).status_code == 400
    listed = TestClient(create_app(Config(cors_origins=["https://evil.example"]), {}, {"kvk": FakeSynthesizer()}))
    assert listed.post("/v1/synthesize", json=ok, headers={"origin": "https://evil.example"}).status_code == 200


def test_a_configuration_that_was_named_has_to_be_there(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("OPENSLI_CONFIG", raising=False)
    assert load() == Config()  # nothing named, nothing there: a server with no engines
    with pytest.raises(FileNotFoundError, match="typo.toml"):
        load("typo.toml")
    monkeypatch.setenv("OPENSLI_CONFIG", "typo.toml")
    with pytest.raises(FileNotFoundError, match="typo.toml"):
        load()


def test_interpret_needs_a_language_model():
    c, _ = client()
    r = c.post("/v1/interpret", json={"language": "ase", "tokens": [{"gloss": "go"}]})
    assert r.status_code == 503
    c, _ = client(FakeInterpreter())
    assert c.post("/v1/interpret", json={"language": "ase", "tokens": [{"gloss": "go"}]}).json() == {"text": "I am going to the store."}
    assert c.post("/v1/interpret", json={"language": "ase", "tokens": []}).status_code == 400
    for alternatives in ([{"gloss": "shop"}], [{"confidence": 0.1}], ["shop"], "shop"):
        r = c.post("/v1/interpret", json={"language": "ase", "tokens": [{"gloss": "store", "alternatives": alternatives}]})
        assert r.status_code == 400 and "alternatives" in r.json()["detail"]


def test_tokens_are_rendered_for_the_model_with_confidence_and_alternatives():
    text = render_tokens([
        {"gloss": "store", "kind": "sign", "confidence": 0.9, "alternatives": [{"gloss": "shop", "confidence": 0.05}]},
        {"gloss": "ANNA", "kind": "fingerspell", "confidence": 1},
    ])
    assert text == "1. store — confidence 0.90; alternatives: shop 0.05\n2. ANNA (fingerspelled) — confidence 1.00"


def test_a_language_model_that_takes_too_long_is_given_up_on(monkeypatch):
    import asyncio
    import sys
    from types import SimpleNamespace

    from opensli_server import interpret
    from opensli_server.config import LLMConfig

    async def never(**_):
        await asyncio.sleep(60)

    client = SimpleNamespace(beta=SimpleNamespace(messages=SimpleNamespace(create=never)))
    monkeypatch.setitem(sys.modules, "anthropic", SimpleNamespace(AsyncAnthropic=lambda: client))
    monkeypatch.setattr(interpret, "TIMEOUT_S", 0.01)
    with pytest.raises(InterpretationUnavailable, match="too long"):
        asyncio.run(interpret.Interpreter(LLMConfig()).interpret([{"gloss": "go"}], "ase"))


def test_half_a_sentence_is_not_typed(monkeypatch):
    import asyncio
    import sys
    from types import SimpleNamespace

    from opensli_server import interpret
    from opensli_server.config import LLMConfig

    async def cut(**_):
        return SimpleNamespace(stop_reason="max_tokens", content=[SimpleNamespace(type="text", text="I am going to the")])

    client = SimpleNamespace(beta=SimpleNamespace(messages=SimpleNamespace(create=cut)))
    errors = {n: type(n, (Exception,), {}) for n in ("AuthenticationError", "RateLimitError", "APIStatusError", "APIConnectionError")}
    monkeypatch.setitem(sys.modules, "anthropic", SimpleNamespace(AsyncAnthropic=lambda: client, **errors))
    with pytest.raises(InterpretationUnavailable, match="cut off"):
        asyncio.run(interpret.Interpreter(LLMConfig()).interpret([{"gloss": "go"}], "ase"))


def test_a_busy_engine_refuses_more_than_it_will_queue():
    import asyncio
    import threading

    import httpx

    release = threading.Event()

    class Slow(FakeRecognizer):
        def recognize(self, clip, mode, top_k):
            release.wait(5)
            return super().recognize(clip, mode, top_k)

    app = create_app(Config(), {"ase": Slow()}, {})
    req = {"language": "ase", "capture": capture([frame(0), frame(40)])}

    async def run():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
            calls = [asyncio.create_task(c.post("/v1/recognize", json=req)) for _ in range(5)]
            await asyncio.sleep(0.3)  # four are admitted and waiting on the model; the fifth is refused
            done = [t for t in calls if t.done()]
            release.set()
            codes = [(await t).status_code for t in calls]
            # once they finish, the engine takes work again
            return [(await t).status_code for t in done], sorted(codes), (await c.post("/v1/recognize", json=req)).status_code

    refused, codes, after = asyncio.run(run())
    assert refused == [503] and codes == [200, 200, 200, 200, 503] and after == 200
