# OpenSLI — Open Sign Language Interface

OpenSLI makes sign language an input and output method for computers and AI, on the same footing
as the keyboard and the microphone: a signer signs into a text field, and a program answers in sign.

> 수어를 키보드나 음성처럼 컴퓨터·AI의 1급 입출력 수단으로 만드는 레이어입니다. ASL(미국수어)을
> 먼저 지원하고 KSL(한국수어)을 함께 지원합니다.

```html
<textarea id="message"></textarea>
<sli-input for="message" lang="ase"></sli-input>   <!-- what you sign is typed into the field -->
<sli-output lang="ase" text="HELLO"></sli-output>   <!-- and this signs back -->
```

It is an interface layer, not a model. The API is shaped like the Web Speech API
(`SignRecognition` ↔ `SpeechRecognition`, `SignSynthesis` ↔ `speechSynthesis`), and the models
that read and produce signing plug in behind it as *engines*.

**Status: early (0.1).** The pieces below run end to end, but nothing here has been reviewed by
Deaf signers yet, and no person has yet used it in front of a live camera: the numbers below come
from recordings. See [what works](#what-works-today).

## How it fits together

```
 camera ──▶ MediaPipe Holistic (in the page; video never leaves the device)
              │ landmark frames
              ▼
        SignRecognition ── finds where an utterance starts and ends
              │
              ├─ FingerspellRecognizer   in the page, no download, ASL alphabet
              ├─ RemoteRecognizer ─────▶ OpenSLI server ─▶ sign recognition model ─▶ glosses
              │                                          └▶ Claude: glosses ─▶ sentence (optional)
              └─ CompositeRecognizer     both: a spelled utterance is read in the page, the rest by the server
              ▼
        text at the caret of any field, with other readings to pick from and an undo

 text ──▶ SignSynthesis ─┬─ FingerspellSynthesizer   in the page, a generated hand
                         └─ RemoteSynthesizer ─────▶ OpenSLI server ─▶ sign lexicon ─▶ frames
              ▼
        SkeletonRenderer (canvas)
```

| Package | What it is |
|---|---|
| [`@opensli/core`](packages/core) | The data model, `SignRecognition` / `SignSynthesis`, utterance endpointing, the engine interfaces, and ASL fingerspelling in both directions. No dependencies; runs anywhere JavaScript does. |
| [`@opensli/web`](packages/web) | The browser: camera → landmarks, a canvas renderer, typing into fields and editors, and the `<sli-input>` / `<sli-output>` elements. |
| [`@opensli/llm`](packages/llm) | Glosses → a sentence, and short answers, by a language model on the signer's own machine or a public one that needs no key. Not yet used by the elements or the extension. |
| [`server/`](server) | A Python server that puts recognition and synthesis models behind [one small HTTP API](docs/PROTOCOL.md). |
| [`apps/extension`](apps/extension) | A browser extension: sign into any text field on any site, and have selected text signed back. |
| [`apps/demo`](apps/demo) | A page that uses all of it. |

## Try it

```bash
pnpm install
pnpm dev            # http://localhost:5180 — ASL fingerspelling in and out, no server needed
```

Signs for whole words, and Korean Sign Language, need models, which do not ship with this
repository. With models on your machine ([which ones, and their licences](docs/ASSETS.md)):

```bash
cd server
cp models.example.toml models.local.toml   # point it at your checkpoints
uv run opensli-server                      # http://127.0.0.1:8200; the demo proxies /v1 to it
```

To use it on real sites, build the [browser extension](apps/extension) and load it into Chrome:

```bash
pnpm --filter @opensli/extension build     # then chrome://extensions → Load unpacked → apps/extension/dist
```

### Signing to type

Press **Start signing**, sign, and lower your hands: the utterance ends, and what was read is
typed at the caret. Under the camera are the other things the signing could have been — pick
one and the text in the field is replaced — and an **Undo**. Fingerspelling is read one word per
utterance: spell the word, letter by letter and held briefly, then lower your hand.

## Using it in code

```ts
import { CompositeRecognizer, FingerspellRecognizer, RemoteRecognizer, SignRecognition } from "@opensli/core";
import { HolisticCamera, insertText } from "@opensli/web";

const recognition = new SignRecognition({
  source: new HolisticCamera(),
  // signs by the server, spelled words in the page, without the signer saying which is coming
  engine: new CompositeRecognizer(new FingerspellRecognizer(), new RemoteRecognizer(["ase"], { baseUrl: "https://sli.example" })),
  lang: "ase",
  continuous: true,
});
recognition.on("result", ({ isFinal, transcript }) => {
  if (!isFinal) return;
  const typed = insertText(document.querySelector("textarea")!, transcript.text); // at the caret, as typing would
  // transcript.tokens[i].alternatives are the other readings: typed?.replace("shop"), or typed?.undo()
});
await recognition.start();
```

```ts
import { FingerspellSynthesizer, SignSynthesis, SignUtterance } from "@opensli/core";
import { SkeletonRenderer } from "@opensli/web";

const synthesis = new SignSynthesis({
  engine: new FingerspellSynthesizer(),
  renderer: new SkeletonRenderer(document.querySelector("canvas")!),
});
synthesis.speak(new SignUtterance("OPEN", { lang: "ase" }));
```

Writing an engine means implementing `RecognitionEngine` or `SynthesisEngine` from
[`engine.ts`](packages/core/src/engine.ts) — about three methods.

## What works today

| | American Sign Language (`ase`) | Korean Sign Language (`kvk`) |
|---|---|---|
| Fingerspelling in | In the page. On recordings of 12 signers forming single letters (150 clips, 21 letters; no C, L, X, Y, Z among them), played through the recognizer as a camera would deliver them, **79% of the letters are read** — but the handshapes were calibrated on those same signers; for a signer left out of the calibration the handshape matcher alone reads about 78% (57% before the calibration). A to F, H, I, K, R to W are read reliably; M, N, O, P and Q about half the time; J in 4 of 7 clips. Whole words have only been read back from the synthesizer's own spelling. **Not yet tried by a person on a live camera.** | — |
| Signs in | Server engine: isolated signs, 2,000 WLASL glosses. On the WLASL2000 test split (2,878 clips) sent through the server as a browser would: **56.2% top-1, 81.0% top-5**. Played through the whole client path (utterance detection, the auto engine, the server) on 40 other clips: the sign read was the right one in 55%, and the right one was **among the readings offered to pick from in 88%**. Research-licensed weights. | Server engine: continuous signing, about 3,000 glosses. Synthesized signing read back exactly in a round-trip check; 12 of 15 real webcam captures produce a reading (unlabelled, so not scored). |
| Sign out | Server engine: signs from a lexicon of recorded signs (2,000 glosses when built from WLASL — research use only), joined into one motion, with words it lacks fingerspelled, and numbers spelled digit by digit, by the generated hand on the same body; text is signed word for word, not in ASL grammar. Synthesized single signs sent back to the recognizer were read as the same sign in 96% of 200 once the resting hands the engine draws by default are left out (`rest_hands = false`), 67% with them — a check that joining does not damage the signs, not of how they look. A sentence takes under 0.1 s. Without a server, fingerspelling by a generated hand in the page. | Server engine: 4,271-entry lexicon of recorded signs, joined; unknown words fingerspelled. |
| Glosses → sentence | Claude, on the server (`interpret`). The request and what happens when it fails were checked with the SDK against a local stand-in for the API; not exercised against the live API. | same |
| Typing | At the caret of inputs, textareas and `contenteditable` editors, keeping the field's own undo; a reading can be swapped for another or taken out again. Checked in Chromium on plain fields, on ProseMirror (tiptap), Quill and Lexical editors, and through the extension. | same |

Sign output is drawn as a stick figure. An avatar is a renderer someone still has to write.

Real webcams are slower than one might assume: the 43 webcam captures this was checked against
run at 7 to 22 frames per second, and the hand tracker loses a moving hand for up to a second
and a half. Utterance detection is written for that.

## Design choices worth knowing

- **Video stays on the device.** The camera frame is turned into landmarks in the page; only
  landmarks reach an engine, including a remote one.
- **Glosses are not text.** A recognizer returns labels of signs in signing order. Turning that
  into a sentence is translation between two languages, so it is a separate, optional step and
  the tokens are always returned alongside.
- **Recognition offers, the signer decides.** A sign recognizer is right a little over half the
  time and nearly right most of the rest, so every reading comes with its runners-up and one tap
  swaps it. That is how an input method for an uncertain reading has to work.
- **No mode switch.** Whether an utterance is fingerspelled or signed is worked out from the
  signing, not asked of the signer.
- **No model or recorded signing is in this repository.** The fingerspelling hand is generated
  from a table of joint angles — measured on recordings, but only the angles are here — which
  is why it can be Apache-2.0 like the rest.

## Documents

- [docs/PROTOCOL.md](docs/PROTOCOL.md) — the data model and the server API
- [docs/ASSETS.md](docs/ASSETS.md) — models and lexicons: sources, licences, what may be shared
- [docs/ROADMAP.md](docs/ROADMAP.md) — what is missing and what comes next
- [server/README.md](server/README.md) — running the engine server

## Acknowledgements

OpenSLI grew out of SignGPT (Digital Alchemist Labs). The endpointing rule, the landmark wire
format and the engine split follow what that project learned; the code here is written anew.
Recognition models are [ksl-sign2text](docs/ASSETS.md) checkpoints.

Apache-2.0. See [LICENSE](LICENSE).
