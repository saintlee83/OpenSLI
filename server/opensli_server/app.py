"""The OpenSLI HTTP API (docs/PROTOCOL.md)."""
from __future__ import annotations

import asyncio
import collections
import contextlib
import json
import logging
import re

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware

from . import PROTOCOL
from .config import Config
from .engines import Recognizer, Synthesizer, load_recognizer, load_synthesizer
from .frames import CaptureError, capture_to_landmarks
from .interpret import InterpretationUnavailable, Interpreter

log = logging.getLogger("opensli")

MODES = ("word", "continuous")
# per engine: one being read, the rest waiting; each holds its expanded capture or clip in memory
MAX_ADMITTED = 4
# pages served from this machine, and browser extensions (the OpenSLI panel)
LOCAL_ORIGINS = r"^(https?://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?|chrome-extension://[a-p]{32}|moz-extension://[0-9a-f-]+)$"


def text_of(tokens: list[dict]) -> str:
    return " ".join(t.get("text") or t["gloss"] for t in tokens)


def create_app(
    config: Config,
    recognizers: dict[str, Recognizer] | None = None,
    synthesizers: dict[str, Synthesizer] | None = None,
    interpreter: Interpreter | None = None,
) -> FastAPI:
    """`recognizers` / `synthesizers` / `interpreter`: already-built engines by language (tests);
    by default they are loaded from `config`."""
    if recognizers is None:
        recognizers = {}
        for cfg in config.recognition:
            log.info("loading %s recognition: %s (%s)", cfg.language, cfg.checkpoint, cfg.engine)
            recognizers[cfg.language] = load_recognizer(cfg)
    if synthesizers is None:
        synthesizers = {}
        for cfg in config.synthesis:
            log.info("loading %s synthesis: %s (%s)", cfg.language, cfg.dir, cfg.engine)
            synthesizers[cfg.language] = load_synthesizer(cfg)
    if interpreter is None and config.llm is not None:
        try:
            interpreter = Interpreter(config.llm)
        except InterpretationUnavailable as e:
            log.warning("interpretation is off: %s", e)

    app = FastAPI(title="OpenSLI server", version=PROTOCOL)
    app.add_middleware(
        CORSMiddleware, allow_origins=config.cors_origins, allow_origin_regex=LOCAL_ORIGINS, allow_methods=["*"], allow_headers=["*"],
    )
    max_body = int(config.max_body_mb * 1024 * 1024)

    admitted: collections.Counter = collections.Counter()

    @contextlib.contextmanager
    def admit(engine: str):
        """Refuse work an engine could only queue: waiting requests still hold their arrays."""
        if admitted[engine] >= MAX_ADMITTED:
            raise HTTPException(503, "this engine is busy; try again shortly", headers={"Retry-After": "1"})
        admitted[engine] += 1
        try:
            yield
        finally:
            admitted[engine] -= 1

    def allowed(origin: str) -> bool:
        return "*" in config.cors_origins or origin in config.cors_origins or re.match(LOCAL_ORIGINS, origin) is not None

    async def body(request: Request) -> dict:
        # CORS only hides the answer from a page; these stop another site's page from using the
        # engines (and the paid language model) through the user's browser at all
        origin = request.headers.get("origin")
        if origin and not allowed(origin):
            raise HTTPException(403, f"origin {origin} is not allowed (server.cors_origins)")
        if request.headers.get("content-type", "").split(";")[0].strip().lower() != "application/json":
            # a JSON content type makes the browser ask first (preflight), which the check above answers
            raise HTTPException(415, "send the body as application/json")
        length = request.headers.get("content-length")
        if length and length.isdigit() and int(length) > max_body:
            raise HTTPException(413, f"request body over {config.max_body_mb:g} MB")
        # count while reading: a chunked request has no Content-Length to check up front
        raw = bytearray()
        async for chunk in request.stream():
            raw += chunk
            if len(raw) > max_body:
                raise HTTPException(413, f"request body over {config.max_body_mb:g} MB")
        try:
            data = json.loads(raw)
        except ValueError as e:
            raise HTTPException(400, "the body is not JSON") from e
        if not isinstance(data, dict):
            raise HTTPException(400, "the body must be a JSON object")
        return data

    def language_of(data: dict, engines: dict, what: str) -> str:
        language = data.get("language")
        if not isinstance(language, str):
            raise HTTPException(400, "language: expected an ISO 639-3 code such as \"ase\"")
        if language not in engines:
            have = ", ".join(sorted(engines)) or "none"
            raise HTTPException(404, f"no {what} engine for {language!r} on this server (configured: {have})")
        return language

    def checked_tokens(value) -> list[dict]:
        if not isinstance(value, list) or not value:
            raise HTTPException(400, "tokens: expected a non-empty list")
        for t in value:
            if not isinstance(t, dict) or not isinstance(t.get("gloss"), str) or not t["gloss"]:
                raise HTTPException(400, "tokens: each token needs a `gloss`")
            alternatives = t.get("alternatives") or []
            if not isinstance(alternatives, list) or not all(
                isinstance(a, dict) and isinstance(a.get("gloss"), str) and isinstance(a.get("confidence"), (int, float))
                for a in alternatives
            ):
                raise HTTPException(400, "tokens: each of `alternatives` needs a `gloss` and a `confidence`")
        return value

    async def interpreted(tokens: list[dict], language: str, context: str | None) -> str:
        if interpreter is None:
            raise HTTPException(503, "this server has no language model configured for interpretation")
        try:
            return await interpreter.interpret(tokens, language, context)
        except InterpretationUnavailable as e:
            raise HTTPException(503, str(e)) from e

    @app.get("/v1/info")
    async def info() -> dict:
        return {
            "protocol": PROTOCOL,
            "recognition": [{"language": lang, **r.info} for lang, r in recognizers.items()],
            "synthesis": [{"language": lang, **s.info} for lang, s in synthesizers.items()],
            "interpretation": interpreter is not None,
        }

    @app.post("/v1/recognize")
    async def recognize(request: Request) -> dict:
        data = await body(request)
        language = language_of(data, recognizers, "recognition")
        mode = data.get("mode", "continuous")
        if mode not in MODES:
            raise HTTPException(400, f"mode: one of {', '.join(MODES)}")
        top_k = data.get("top_k", 5)
        if not isinstance(top_k, int) or isinstance(top_k, bool):
            raise HTTPException(400, "top_k: expected an integer")
        capture = data.get("capture")
        if not isinstance(capture, dict):
            raise HTTPException(400, "capture: expected an object")
        with admit(f"recognition:{language}"):
            try:
                clip = capture_to_landmarks(capture)
            except CaptureError as e:
                raise HTTPException(422, str(e)) from e
            try:
                # models are synchronous and heavy: keep the event loop free
                tokens = await asyncio.to_thread(recognizers[language].recognize, clip, mode, top_k)
            except ValueError as e:
                raise HTTPException(422, f"could not read this capture: {e}") from e
            del clip  # not needed while the sentence is written
        result = {"language": language, "tokens": tokens, "text": text_of(tokens)}
        if data.get("interpret") and tokens:
            context = data.get("context") if isinstance(data.get("context"), str) else None
            try:
                result["text"] = await interpreted(tokens, language, context)
                result["interpreted"] = True
            except HTTPException as e:
                # the reading is still good without the sentence; say why it is missing
                result["interpreted"] = False
                result["interpretError"] = e.detail
        return result

    @app.post("/v1/synthesize")
    async def synthesize(request: Request) -> dict:
        data = await body(request)
        language = language_of(data, synthesizers, "synthesis")
        text, glosses = data.get("text"), data.get("glosses")
        if glosses is not None and not (isinstance(glosses, list) and glosses and all(isinstance(g, str) and g for g in glosses)):
            raise HTTPException(400, "glosses: expected a non-empty list of strings")
        if glosses is None and not (isinstance(text, str) and text.strip()):
            raise HTTPException(400, "give `text` or `glosses`")
        if isinstance(text, str) and len(text) > 500:
            raise HTTPException(413, "text: at most 500 characters")
        if glosses is not None and len(glosses) > 64:
            raise HTTPException(413, "glosses: at most 64")
        if glosses is not None and sum(map(len, glosses)) > 500:
            # an unknown gloss is spelled letter by letter, so its length is what costs
            raise HTTPException(413, "glosses: at most 500 characters in all")
        with admit(f"synthesis:{language}"):
            try:
                clip = await asyncio.to_thread(synthesizers[language].synthesize, text, glosses)
            except ValueError as e:
                raise HTTPException(422, str(e)) from e
        return {"language": language, **clip}

    @app.post("/v1/interpret")
    async def interpret(request: Request) -> dict:
        data = await body(request)
        language = data.get("language")
        if not isinstance(language, str):
            raise HTTPException(400, "language: expected an ISO 639-3 code such as \"ase\"")
        tokens = checked_tokens(data.get("tokens"))
        context = data.get("context") if isinstance(data.get("context"), str) else None
        return {"text": await interpreted(tokens, language, context)}

    return app
