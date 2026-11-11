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
Deaf signers yet and live-camera accuracy is unmeasured. See [what works](#what-works-today).

## How it fits together

```
 camera ──▶ MediaPipe Holistic (in the page; video never leaves the device)
              │ landmark frames
              ▼
        SignRecognition ── finds where an utterance starts and ends
              │
              ├─ FingerspellRecognizer   in the page, no download, ASL alphabet
              └─ RemoteRecognizer ─────▶ OpenSLI server ─▶ sign recognition model ─▶ glosses
                                                         └▶ Claude: glosses ─▶ sentence (optional)
              ▼
        text in any field / `result` events

 text ──▶ SignSynthesis ─┬─ FingerspellSynthesizer   in the page, a generated hand
                         └─ RemoteSynthesizer ─────▶ OpenSLI server ─▶ sign lexicon ─▶ frames
              ▼
        SkeletonRenderer (canvas)
```

| Package | What it is |
|---|---|
| [`@opensli/core`](packages/core) | The data model, `SignRecognition` / `SignSynthesis`, utterance endpointing, the engine interfaces, and ASL fingerspelling in both directions. No dependencies; runs anywhere JavaScript does. |
| [`@opensli/web`](packages/web) | The browser: camera → landmarks, a canvas renderer, and the `<sli-input>` / `<sli-output>` elements. |
| [`server/`](server) | A Python server that puts recognition and synthesis models behind [one small HTTP API](docs/PROTOCOL.md). |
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

## Using it in code

```ts
import { FingerspellRecognizer, RemoteRecognizer, SignRecognition } from "@opensli/core";
import { HolisticCamera } from "@opensli/web";

const recognition = new SignRecognition({
  source: new HolisticCamera(),
  engine: new RemoteRecognizer(["ase"], { baseUrl: "https://sli.example", interpret: true }),
  lang: "ase",
  continuous: true,
});
recognition.on("result", ({ isFinal, transcript }) => {
  if (isFinal) console.log(transcript.text, transcript.tokens);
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
| Fingerspelling in | In the page. 22 of 26 letters read correctly on one signer's reference recordings, which the handshapes were also tuned on; H, M and N are confused with neighbours and J needs its movement. **Not yet tried on a live camera.** | — |
| Signs in | Server engine: isolated signs, 2,000 WLASL glosses. On the WLASL2000 test split (2,878 clips) sent through the server as a browser would: **56.2% top-1, 81.0% top-5**; 11% of clips are rejected as "no sign" by the default thresholds, and the model scores 63.0% when forced to answer. Research-licensed weights. | Server engine: continuous signing, about 3,000 glosses. Synthesized signing read back exactly in a round-trip check. |
| Sign out | Fingerspelling by a generated hand. No lexicon of ASL signs yet. | Server engine: 4,271-entry lexicon of recorded signs, joined; unknown words fingerspelled. |
| Glosses → sentence | Claude, on the server (`interpret`). Implemented; not exercised against the live API in this repository's checks. | same |

Sign output is drawn as a stick figure. An avatar is a renderer someone still has to write.

## Design choices worth knowing

- **Video stays on the device.** The camera frame is turned into landmarks in the page; only
  landmarks reach an engine, including a remote one.
- **Glosses are not text.** A recognizer returns labels of signs in signing order. Turning that
  into a sentence is translation between two languages, so it is a separate, optional step and
  the tokens are always returned alongside.
- **No model or recorded signing is in this repository.** The fingerspelling hand is generated
  from a table of joint angles, which is why it can be Apache-2.0 like the rest.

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
