"""Recognition with a ksl-sign2text checkpoint (Apache-2.0 code; see docs/ASSETS.md for weights).

The same model family reads Korean Sign Language and, in its jointly trained WLASL checkpoints,
American Sign Language. A joint checkpoint outputs glosses of both, so one checkpoint can back
two languages: `vocab_language` keeps the decoding to one of them."""
from __future__ import annotations

import csv
import sys
import threading

from ..config import RecognitionConfig
from ..frames import Landmarks


class Sign2TextRecognizer:
    def __init__(self, cfg: RecognitionConfig):
        if cfg.package_dir and str(cfg.package_dir) not in sys.path:
            sys.path.insert(0, str(cfg.package_dir))
        try:
            from ksl_sign2text.infer.recognizer import Options, Recognizer
            from ksl_sign2text.pose.clip import PoseClip
        except ImportError as e:
            raise RuntimeError(
                "the sign2text engine needs the ksl-sign2text package: install it, or set "
                "`package_dir` to its checkout in the model configuration"
            ) from e
        self._Options, self._PoseClip = Options, PoseClip
        self._lock = threading.Lock()  # one utterance at a time per model
        self._model = Recognizer(cfg.checkpoint, device=cfg.device, decoder=False, log=lambda *_: None)
        self._restrict = False
        glosses = list(self._model.glosses)
        if cfg.vocab_language or cfg.vocab_file:
            glosses = self._language_glosses(cfg) if cfg.vocab_language else self._listed_glosses(cfg)
            unknown = self._model.set_words(glosses)
            if unknown:
                raise RuntimeError(f"{cfg.checkpoint.name} cannot output {len(unknown)} of the listed glosses, e.g. {unknown[:5]}")
            self._restrict = True
        self._model.warmup()
        self._continuous = bool(self._model.info.get("continuous"))
        self._options = cfg.options
        self.glosses = glosses
        self.info = {
            "model": cfg.checkpoint.name,
            "kinds": ["sign"],
            "glosses": len(glosses),
            "modes": ["word", "continuous"],
            "device": str(self._model.device),
        }

    @staticmethod
    def _listed_glosses(cfg: RecognitionConfig) -> list[str]:
        import json

        glosses = json.loads(cfg.vocab_file.read_text(encoding="utf-8"))
        if not (isinstance(glosses, list) and glosses and all(isinstance(g, str) for g in glosses)):
            raise RuntimeError(f"{cfg.vocab_file}: expected a JSON list of glosses")
        return glosses

    @staticmethod
    def _language_glosses(cfg: RecognitionConfig) -> list[str]:
        path = cfg.checkpoint / "vocab.tsv"
        if not path.exists():
            raise RuntimeError(f"vocab_language is set but {path} is missing")
        with open(path, encoding="utf-8", newline="") as f:
            rows = list(csv.DictReader(f, delimiter="\t"))
        if not rows or "language" not in rows[0]:
            raise RuntimeError(f"{path} has no `language` column")
        glosses = [r["gloss"] for r in rows if r["language"] == cfg.vocab_language]
        if not glosses:
            raise RuntimeError(f"{path}: no gloss with language {cfg.vocab_language!r}")
        return glosses

    def recognize(self, clip: Landmarks, mode: str, top_k: int) -> list[dict]:
        if mode == "word":
            model_mode = "word"
        else:
            model_mode = "continuous" if self._continuous else "sentence"
        opts = self._Options(mode=model_mode, top_k=max(1, min(top_k, 20)), decoder=False,
                             restrict=self._restrict, **self._options)
        pose = self._PoseClip(clip.data, clip.conf, clip.fps, clip.width, clip.height)
        try:
            with self._lock:
                result = self._model.recognize(pose, opts)
        except ValueError as e:  # e.g. the shoulders were never visible
            raise UnreadableCapture(str(e)) from e
        tokens = []
        for word in result["words"]:
            segment = result["segments"][word["segment"]]
            tokens.append({
                "gloss": word["gloss"],
                "kind": "sign",
                "confidence": round(float(word["p"]), 4),
                "startMs": round(word["start"] * 1000),
                "endMs": round(word["end"] * 1000),
                "alternatives": [
                    {"gloss": c["gloss"], "confidence": round(float(c["p"]), 4)}
                    for c in segment["top"] if c["gloss"] != word["gloss"]
                ],
            })
        return tokens


class UnreadableCapture(ValueError):
    """The model could not read this capture at all (not: read it and found nothing)."""
