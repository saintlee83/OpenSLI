# opensli-server

Puts sign recognition and synthesis models behind the [OpenSLI protocol](../docs/PROTOCOL.md).
The server itself is small (FastAPI + NumPy); the models are whatever you configure.

```bash
cp models.example.toml models.local.toml      # then edit the paths
uv run opensli-server                         # http://127.0.0.1:8200
curl localhost:8200/v1/info
```

`--config FILE` (or `$OPENSLI_CONFIG`) names another configuration; `--host` and `--port` bind
elsewhere. With no configuration the server starts with no engines and says so.

## Engines

| `engine` | Does | Needs |
|---|---|---|
| `sign2text` (recognition) | reads a ksl-sign2text checkpoint: KSL, or ASL with a WLASL checkpoint | the `ksl-sign2text` package (installed, or `package_dir`), PyTorch |
| `ksl-text2sign` (synthesis) | Korean text or glosses → signing from a lexicon | a `ksl-text2sign` checkout with its lexicon, `pose-format`, `kiwipiepy` |

The engines' own dependencies are not in this package's requirements: install the model
packages into the same environment. Where models come from and what their licences allow is in
[docs/ASSETS.md](../docs/ASSETS.md).

`[llm]` in the configuration turns on gloss → sentence interpretation with Claude
(`pip install 'opensli-server[llm]'`). Credentials are read from the environment
(`ANTHROPIC_API_KEY`). Without them the server still runs; `interpret` requests report why they
could not be served and recognition still returns its glosses.

## Adding an engine

Implement `recognize(clip, mode, top_k) -> tokens` or `synthesize(text, glosses) -> clip` (see
`opensli_server/engines/__init__.py`) and add a branch to `load_recognizer` / `load_synthesizer`.
`opensli_server/frames.py` converts between protocol frames and dense arrays.

## Tests

```bash
uv run --extra dev pytest        # uses fake engines; no models needed
```

## Operating notes

- One utterance is read at a time per model; requests queue.
- Captures are landmarks, not video, and are not written to disk or logged.
- There is no authentication. Bind to localhost or put it behind something that has it.
