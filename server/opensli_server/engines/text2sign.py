"""Korean Sign Language synthesis with a ksl-text2sign checkout and its lexicon.

ksl-text2sign looks each gloss up in a lexicon of recorded signs and joins them; words outside
the lexicon are fingerspelled. The lexicon is derived from AI Hub dataset 103 and may not be
redistributed (docs/ASSETS.md), so it stays wherever `dir` points."""
from __future__ import annotations

import sys
import threading

import numpy as np

from ..config import SynthesisConfig
from ..frames import N_POINTS, landmarks_to_frames


class NothingToSign(ValueError):
    pass


class KslText2Sign:
    def __init__(self, cfg: SynthesisConfig):
        if str(cfg.dir) not in sys.path:
            sys.path.insert(0, str(cfg.dir))
        try:
            import holistic
            from synthesize import Synthesizer
        except ImportError as e:
            raise RuntimeError(f"the ksl-text2sign engine could not import its package from {cfg.dir}: {e}") from e
        self._canvas = holistic.CANVAS
        lexicon = cfg.options.get("lexicon_dir") or str(cfg.dir / "lexicon")
        fingerspell = cfg.options.get("fingerspell_dir") or str(cfg.dir / "fingerspell")
        self._synth = Synthesizer(lexicon, fingerspell)
        self._face = cfg.face
        self._lock = threading.Lock()
        self.info = {"engine": "ksl-text2sign", "kinds": ["sign", "fingerspell"], "glosses": len(self._synth.lexicon.entries)}

    def synthesize(self, text: str | None, glosses: list[str] | None) -> dict:
        with self._lock:
            if glosses is None:
                if not text or not text.strip():
                    raise NothingToSign("no text to sign")
                glosses, _ = self._synth.ko2gloss.convert(text, keep_oov=True)
            if not glosses:
                raise NothingToSign(f"no signable words in {text!r}")
            spans: list = []
            try:
                clip, _dropped = self._synth.glosses_to_clip(glosses, spans)
            except ValueError as e:
                raise NothingToSign(str(e)) from e
            in_lexicon = [g in self._synth.lexicon for g in glosses]
        w, h = self._canvas
        data = clip.data[:, :N_POINTS].copy()
        # canvas pixels → normalized; z is already in canvas-width units
        data[..., 0] /= w
        data[..., 1] /= h
        conf = np.asarray(clip.conf[:, :N_POINTS])
        tokens = []
        for gloss, span, known in zip(glosses, spans, in_lexicon):
            if span is None:  # could be neither looked up nor spelled; it is in no frame
                continue
            tokens.append({
                "gloss": gloss, "kind": "sign" if known else "fingerspell", "confidence": 1.0,
                "startFrame": int(span[0]), "endFrame": int(span[1]),
            })
        return {
            "fps": float(clip.fps),
            "aspect": w / h,
            "frames": landmarks_to_frames(data, conf, clip.fps, self._face),
            "tokens": tokens,
        }
