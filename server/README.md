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
| `lexicon` (synthesis) | text or glosses → recorded signs joined into one motion; what the lexicon lacks is fingerspelled (ASL) | a lexicon directory ([below](#the-lexicon-engine)); nothing beyond NumPy |
| `ksl-text2sign` (synthesis) | Korean text or glosses → signing from a lexicon | a `ksl-text2sign` checkout with its lexicon, `pose-format`, `kiwipiepy` |

The engines' own dependencies are not in this package's requirements: install the model
packages into the same environment. Where models come from and what their licences allow is in
[docs/ASSETS.md](../docs/ASSETS.md).

`[llm]` in the configuration turns on gloss → sentence interpretation with Claude
(`pip install 'opensli-server[llm]'`). Credentials are read from the environment
(`ANTHROPIC_API_KEY`). Without them the server still runs; `interpret` requests report why they
could not be served and recognition still returns its glosses; so does one the language model has
not answered within 20 seconds.

## The lexicon engine

```toml
[[synthesis]]
language = "ase"
engine = "lexicon"
dir = "../../models/ase-wlasl-lexicon"
```

It looks each word up in a lexicon of recorded signs, joins the signs into one motion (from a
rest pose and back; between two signs the hands travel on an eased curve whose length depends on
the distance) and returns 30 fps frames with a token per sign.

- **`text` is mapped word for word. That is not ASL.** The signs come out in English word order
  with none of ASL's own grammar. The longest run of words that is an entry wins ("thank you",
  "ice cream"); an inflected word falls back to its base form when that is an entry (books →
  book, wanted → want); `a`, `the`, forms of `be` and auxiliary `do` are left out;
  `opensli_server/data/ase_words.json` holds these lists. `glosses` are used exactly as given.
- **What the lexicon lacks is fingerspelled**, for `ase`, by the same generated hand the page
  uses: `opensli_server/fingerspelling.py` is a port of `packages/core/src/fingerspelling`, and
  `data/ase_alphabet.json` is exported from the TypeScript table (run
  `UPDATE_ALPHABET=1 pnpm exec vitest run packages/core/test/alphabet-export.test.ts` after
  changing it; the test fails while the export is stale). The hand is put on the lexicon's
  body, held beside the right shoulder, sized from the hands in the lexicon. Numbers are spelled
  digit by digit (one to ten have signs in the WLASL lexicon), not with ASL's own number signs;
  symbols such as % and $ are left out. Single letters in text are always spelled this way; a
  letter given as a gloss uses its clip if there is one.
  For a language without an exported alphabet, unknown words are left out.
- `rest_hands = false` leaves out the relaxed hands the builder puts on arms at rest, so an arm
  at rest ends at the wrist as it does in most camera recordings. People watching want the
  hands. A recognizer trained on such recordings may not: the WLASL checkpoints read the
  default output markedly worse than the same clips without those hands.

### Lexicon format

```
DIR/index.json     {"format": "opensli-lexicon/1", "language": "ase", "fps": 30, "aspect": 1.0,
                    "rest": "rest.npz", "palm": 0.08,
                    "signs": {"thank you": {"clip": "clips/thank_you.npz", "stroke": [14, 43]}, …}}
DIR/rest.npz       one frame: the pose a sentence starts from and returns to
DIR/clips/*.npz    one sign each
```

An `.npz` holds `data` (T, 543, 3) and `conf` (T, 543) in the MediaPipe Holistic layout (33 body,
468 face, 21 left-hand, 21 right-hand points): x, y normalized to a frame of `aspect`, origin
top-left; conf 0 = absent, 1 = tracked, on hands 0.5 = interpolated, 0.25 = put there (a relaxed
hand on a resting arm). Every clip is at `fps` and on the same body as the rest pose: shoulders
the same width, in the same place. `stroke` is the frame range to join on (the sign without its
rise from and return to rest; default: the whole clip), `palm` the length of a palm held flat
to the camera. Anything else in the index (source, licence, which signer) is for people.

### Building a lexicon

`scripts/build_lexicon.py` builds one from labelled pose clips of isolated signs: a manifest as
ksl-sign2text writes it (one JSON object per line with `npz`, `gloss`, and if known `signer`
and `id`; the same input as `scripts/eval_words.py`).

```bash
python scripts/build_lexicon.py manifest.train.jsonl manifest.dev.jsonl manifest.test.jsonl \
    --root /data/tta/wlasl=$HOME/models/wlasl/data \
    --out $HOME/models/ase-wlasl-lexicon --language ase \
    --source "WLASL2000" --license-file WLASL-TERMS.txt \
    --server http://127.0.0.1:8200        # optional: read every choice back, prefer clips that read
```

For each gloss it picks one clip (hands tracked through the sign, a large enough picture, real
rather than repeated frames, a typical length, right-handed, from as few signers as possible),
puts it on the common body, cuts it to the sign, bridges short tracking dropouts of a hand,
replaces an arm that takes no part by the rest pose's, and writes where the clip came from and
under what terms into the index. The docstring says why for each step. With `--server` the index
also records whether the recognizer read each entry back.

A lexicon carries its source's licence. **One built from WLASL is research-only and must not be
redistributed** (C-UDA: "academic and computational use only"); it never belongs in this
repository. See [docs/ASSETS.md](../docs/ASSETS.md).

## Adding an engine

Implement `recognize(clip, mode, top_k) -> tokens` or `synthesize(text, glosses) -> clip` (see
`opensli_server/engines/__init__.py`) and add a branch to `load_recognizer` / `load_synthesizer`.
`opensli_server/frames.py` converts between protocol frames and dense arrays.

## Tests

```bash
uv run --extra dev pytest        # uses fake engines; no models needed
```

## Operating notes

- One utterance is read at a time per model; up to three more wait, and further requests get 503
  with `Retry-After` until one finishes.
- Captures are landmarks, not video, and are not written to disk or logged.
- There is no authentication. Bind to localhost or put it behind something that has it. The
  extension sends its **Access token** setting as `Authorization: Bearer …`, and so do
  `<sli-input>` and `<sli-output>` with `headers` set. What is in front has to let `OPTIONS`
  requests through without it: browsers ask those before the real request and send no token.
- Browsers may call it only from pages on this machine, from browser extensions, and from the
  sites in `[server] cors_origins`; other sites' pages get 403, and a body that is not
  `application/json` gets 415, so a page cannot reach the engines without the browser asking first.
