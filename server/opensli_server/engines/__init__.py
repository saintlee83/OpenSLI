"""Engine adapters: each wraps one model family behind the same two small interfaces."""
from __future__ import annotations

from typing import Protocol

from ..config import RecognitionConfig, SynthesisConfig
from ..frames import Landmarks


class Recognizer(Protocol):
    info: dict  # {"model", "kinds", "glosses", "modes"}

    def recognize(self, clip: Landmarks, mode: str, top_k: int) -> list[dict]:
        """Tokens (docs/PROTOCOL.md) read from one utterance."""


class Synthesizer(Protocol):
    info: dict  # {"engine", "kinds", "glosses"}

    def synthesize(self, text: str | None, glosses: list[str] | None) -> dict:
        """A clip (docs/PROTOCOL.md) without its `language`."""


class UnknownEngine(ValueError):
    pass


def load_recognizer(cfg: RecognitionConfig) -> Recognizer:
    if cfg.engine == "sign2text":
        from .sign2text import Sign2TextRecognizer

        return Sign2TextRecognizer(cfg)
    raise UnknownEngine(f"recognition engine {cfg.engine!r} (known: sign2text)")


def load_synthesizer(cfg: SynthesisConfig) -> Synthesizer:
    if cfg.engine == "ksl-text2sign":
        from .text2sign import KslText2Sign

        return KslText2Sign(cfg)
    if cfg.engine == "lexicon":
        from .lexicon import LexiconSynthesizer

        return LexiconSynthesizer(cfg)
    raise UnknownEngine(f"synthesis engine {cfg.engine!r} (known: lexicon, ksl-text2sign)")
