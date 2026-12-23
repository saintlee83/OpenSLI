"""Glosses → a sentence in the written language.

A recognizer returns glosses in signing order ("STORE I GO"), which is not yet text a person or a
program can use as input. Turning it into a sentence is translation between two languages with
different grammars, and is done here by Claude."""
from __future__ import annotations

import asyncio

from .config import LLMConfig

LANGUAGES = {
    "ase": ("American Sign Language", "English"),
    "kvk": ("Korean Sign Language (한국수어)", "Korean"),
}

# Stable across requests, so it is the cached prefix; the per-request part goes in the user turn.
SYSTEM = """\
You turn the output of a sign language recognizer into the sentence the signer meant, so that it \
can be used as typed input to a computer.

The recognizer reads video of a signer and outputs glosses: one written-language label per sign, \
in the order signed. Glosses are not a translation. A signed language has its own grammar: \
topic-comment order, no articles or copula, time stated first, questions and negation often \
carried by the face rather than by a sign (and so missing from the glosses), pointing signs \
standing for pronouns. A token marked as fingerspelled is a word spelled letter by letter, \
usually a name or a term with no sign of its own; keep it as spelled.

The recognizer makes mistakes. Each token comes with its confidence and, when available, the \
alternatives it considered. When the top gloss makes no sense in context and an alternative \
does, prefer the alternative. Do not add content the glosses do not support: if the meaning is \
unclear, stay close to the glosses rather than guessing a fuller sentence.

Reply with the sentence only, in the target language, with normal capitalization and \
punctuation. No quotation marks, no explanation, no alternatives."""


# a page waits 30 s for the whole answer; past this it is better served by the glosses alone
TIMEOUT_S = 20.0


class InterpretationUnavailable(RuntimeError):
    pass


def render_tokens(tokens: list[dict]) -> str:
    lines = []
    for i, t in enumerate(tokens, 1):
        line = f"{i}. {t['gloss']}"
        if t.get("kind") == "fingerspell":
            line += " (fingerspelled)"
        if isinstance(t.get("confidence"), (int, float)):
            line += f" — confidence {t['confidence']:.2f}"
        alts = [f"{a['gloss']} {a['confidence']:.2f}" for a in (t.get("alternatives") or [])[:4]]
        if alts:
            line += f"; alternatives: {', '.join(alts)}"
        lines.append(line)
    return "\n".join(lines)


class Interpreter:
    def __init__(self, cfg: LLMConfig):
        try:
            import anthropic
        except ImportError as e:
            raise InterpretationUnavailable("install the `llm` extra (anthropic) to interpret glosses") from e
        self._anthropic = anthropic
        # credentials come from the environment (ANTHROPIC_API_KEY, or an `ant auth login` profile)
        self._client = anthropic.AsyncAnthropic()
        self._cfg = cfg

    async def interpret(self, tokens: list[dict], language: str, context: str | None = None) -> str:
        signed, written = LANGUAGES.get(language, (language, "English"))
        parts = [f"Signed language: {signed}", f"Target language: {written}"]
        if context:
            parts.append(f"Where the input is going (context from the application):\n{context}")
        parts.append(f"Recognized tokens, in signing order:\n{render_tokens(tokens)}")
        anthropic = self._anthropic
        try:
            # a safety classifier can decline a request; the server-side fallback re-runs it on
            # another model inside the same call instead of failing the signer's input
            response = await asyncio.wait_for(self._client.beta.messages.create(
                model=self._cfg.model,
                max_tokens=self._cfg.max_tokens,
                betas=["server-side-fallback-2026-07-01"],
                fallbacks="default",
                output_config={"effort": self._cfg.effort},
                system=[{"type": "text", "text": SYSTEM, "cache_control": {"type": "ephemeral"}}],
                messages=[{"role": "user", "content": "\n\n".join(parts)}],
            ), TIMEOUT_S)
        except asyncio.TimeoutError as e:
            raise InterpretationUnavailable("the language model took too long") from e
        except TypeError as e:
            # the SDK resolves credentials at the first request and raises TypeError when it finds none
            raise InterpretationUnavailable("the server has no Anthropic credentials (set ANTHROPIC_API_KEY)") from e
        except anthropic.AuthenticationError as e:
            raise InterpretationUnavailable("the server has no valid Anthropic credentials") from e
        except anthropic.RateLimitError as e:
            raise InterpretationUnavailable("the language model is rate limited; try again shortly") from e
        except anthropic.APIStatusError as e:
            raise InterpretationUnavailable(f"language model error {e.status_code}") from e
        except anthropic.APIConnectionError as e:
            raise InterpretationUnavailable("could not reach the language model") from e
        if response.stop_reason == "refusal":
            raise InterpretationUnavailable("the language model declined this input")
        if response.stop_reason == "max_tokens":
            raise InterpretationUnavailable("the language model's answer was cut off (llm.max_tokens)")
        text = "".join(b.text for b in response.content if b.type == "text").strip()
        if not text:
            raise InterpretationUnavailable("the language model returned no text")
        return text
