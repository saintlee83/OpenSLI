"""Which models this server runs. Models are never part of this repository: the configuration
file points at checkpoints and lexicons on the machine (docs/ASSETS.md says where they come from
and what their licences allow)."""
from __future__ import annotations

import os
import sys
from dataclasses import dataclass, field
from pathlib import Path

if sys.version_info >= (3, 11):
    import tomllib
else:  # pragma: no cover
    import tomli as tomllib


@dataclass
class RecognitionConfig:
    language: str
    engine: str
    checkpoint: Path
    # keep only the glosses whose `language` column in the checkpoint's vocab.tsv has this value
    # (a jointly trained checkpoint outputs several languages)
    vocab_language: str | None = None
    # … or only the glosses listed in this JSON file (a list of strings)
    vocab_file: Path | None = None
    device: str = "auto"
    # directory to put on sys.path for the engine's package, when it is not installed
    package_dir: Path | None = None
    options: dict = field(default_factory=dict)


@dataclass
class SynthesisConfig:
    language: str
    engine: str
    dir: Path
    face: str = "v2-132"  # or "none"
    options: dict = field(default_factory=dict)


@dataclass
class LLMConfig:
    model: str = "claude-opus-5-5"
    effort: str = "low"
    max_tokens: int = 2000


@dataclass
class Config:
    recognition: list[RecognitionConfig] = field(default_factory=list)
    synthesis: list[SynthesisConfig] = field(default_factory=list)
    llm: LLMConfig | None = None
    # browser origins besides this machine's pages and browser extensions, which are always allowed
    cors_origins: list[str] = field(default_factory=list)
    max_body_mb: float = 32.0


def load(path: str | os.PathLike | None = None) -> Config:
    """The configuration at `path`, else at $OPENSLI_CONFIG, else ./models.local.toml; relative
    paths in it are relative to the file. No ./models.local.toml means a server with no engines; a
    file that was named has to be there."""
    named = path or os.environ.get("OPENSLI_CONFIG")
    path = Path(named or "models.local.toml")
    if not path.exists():
        if named:
            raise FileNotFoundError(f"no configuration file at {path}")
        return Config()
    raw = tomllib.loads(path.read_text(encoding="utf-8"))
    base = path.resolve().parent

    def resolve(p: str | None) -> Path | None:
        return None if p is None else (base / Path(p).expanduser()).resolve()

    cfg = Config()
    known = {"language", "engine", "checkpoint", "vocab_language", "vocab_file", "device", "package_dir"}
    for r in raw.get("recognition", []):
        cfg.recognition.append(RecognitionConfig(
            language=r["language"], engine=r["engine"], checkpoint=resolve(r["checkpoint"]),
            vocab_language=r.get("vocab_language"), vocab_file=resolve(r.get("vocab_file")), device=r.get("device", "auto"),
            package_dir=resolve(r.get("package_dir")),
            options={k: v for k, v in r.items() if k not in known},
        ))
    known = {"language", "engine", "dir", "face"}
    for s in raw.get("synthesis", []):
        cfg.synthesis.append(SynthesisConfig(
            language=s["language"], engine=s["engine"], dir=resolve(s["dir"]), face=s.get("face", "v2-132"),
            options={k: v for k, v in s.items() if k not in known},
        ))
    if "llm" in raw:
        cfg.llm = LLMConfig(**raw["llm"])
    server = raw.get("server", {})
    cfg.cors_origins = server.get("cors_origins", cfg.cors_origins)
    cfg.max_body_mb = float(server.get("max_body_mb", cfg.max_body_mb))
    return cfg
