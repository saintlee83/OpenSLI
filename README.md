<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/hero-still.svg">
    <img src="docs/assets/hero.svg" width="100%" alt="OpenSLI. A hand fingerspells the name in American Sign Language, and each letter lights up as it is spelled.">
  </picture>
</p>

<h1 align="center">Sign where you type.</h1>

<p align="center">
  OpenSLI, the Open Sign Language Interface, makes sign language a way to talk to computers and AI,<br>
  on the same footing as the keyboard and the microphone.
</p>
<p align="center">
  수어를 키보드나 음성처럼 컴퓨터·AI의 입출력 수단으로. 미국수어(ASL)와 한국수어(KSL)를 지원합니다.
</p>

<p align="center">
  <a href="#get-started"><b>Get started</b></a> ·
  <a href="apps/extension">Browser extension</a> ·
  <a href="#add-it-to-your-page">Add it to your page</a> ·
  <a href="#what-works-today">What works today</a> ·
  <a href="docs/ROADMAP.md">Roadmap</a>
</p>

> [!IMPORTANT]
> **OpenSLI is early (0.1).** It runs end to end, but no Deaf signer has reviewed it yet and no one
> has yet used it in front of a live camera. Please do not rely on it for anything that matters.

## What it does

- **Types what you sign.** Click a text field, sign, and lower your hands. What you signed is typed
  at the caret.
- **Signs back.** Give it text and it answers in sign, in a page or from the browser extension.
- **Lets you correct it with one tap.** Recognition is often nearly right, so every reading comes
  with the other things it could have been, and an undo.
- **Works out what you are doing.** Fingerspelling or whole signs: with a server connected, there is
  no mode to switch.
- **Keeps your video on your device.** The camera picture is turned into hand, body and face points
  in the page. Only those points are sent on, and only if you connect a server.
- **Takes any model.** Recognition and signing models plug in as engines. ASL fingerspelling is built
  in and needs no server, no account and no key.

The hand at the top is that built-in engine spelling "OpenSLI", not a recording, and the built-in
recognizer reads it back.

## Get started

### Try it in your browser

```bash
pnpm install
pnpm dev            # http://localhost:5180
```

Press **Start signing**, spell a word letter by letter, holding each one briefly, then lower your
hand. This is ASL fingerspelling, in and out, and needs no server.

### Use it on other sites

Build the [browser extension](apps/extension), then load it in Chrome from `chrome://extensions` →
**Load unpacked** → `apps/extension/dist`.

```bash
pnpm --filter @opensli/extension build
```

### Read whole signs, and Korean Sign Language

These need models, which do not ship with this repository.
[docs/ASSETS.md](docs/ASSETS.md) says which ones, and what their licences allow.

```bash
cd server
cp models.example.toml models.local.toml   # point it at your models
uv run opensli-server                      # http://127.0.0.1:8200, where the demo looks for it
```

## Add it to your page

```html
<textarea id="message"></textarea>
<sli-input for="message" lang="ase"></sli-input>   <!-- what you sign is typed into the field -->
<sli-output lang="ase" text="HELLO"></sli-output>   <!-- and this signs back -->

<script type="module">
  import { defineElements } from "@opensli/web";
  defineElements();
</script>
```

The packages are not on npm yet, so for now this means building from this repository.

<details>
<summary><b>The same from JavaScript</b>, in the shape of the Web Speech API</summary>

`SignRecognition` is to signing what `SpeechRecognition` is to speech, and `SignSynthesis` what
`speechSynthesis` is.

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

To write an engine, implement `RecognitionEngine` or `SynthesisEngine` from
[`engine.ts`](packages/core/src/engine.ts).

</details>

## What works today

| | American Sign Language (`ase`) | Korean Sign Language (`kvk`) |
|---|---|---|
| Fingerspelling in | In the page: 79% of single letters read, from signers it was calibrated on | — |
| Signs in | Server: isolated signs, 2,000 glosses. The right sign comes first in 56%, in the top five in 81% | Server: continuous signing, about 3,000 glosses. Not scored yet |
| Sign out | In the page: fingerspelling. Server: 2,000 recorded signs joined in English word order, other words fingerspelled | Server: 4,271 recorded signs joined, other words fingerspelled |
| Glosses → sentence | Claude, on the server, optional. Not yet run against the live API | same |
| Typing | At the caret of inputs, textareas and `contenteditable` editors, with other readings to pick from and an undo | same |

The numbers come from recordings; [docs/MEASUREMENTS.md](docs/MEASUREMENTS.md) says which, and
what they do not show. The ASL sign models and lexicon are licensed for research only and the
Korean ones for internal use ([docs/ASSETS.md](docs/ASSETS.md)). Sign output is drawn as a stick
figure; an avatar is a renderer someone still has to write.

## How it works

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

A recognizer returns *glosses*: labels of signs, in signing order. They are not a sentence. Making
one is translation between two languages, so it is a separate, optional step, and the glosses are
always returned with it.

| Package | What it is |
|---|---|
| [`@opensli/core`](packages/core) | The data model, `SignRecognition` / `SignSynthesis`, utterance endpointing, the engine interfaces, and ASL fingerspelling in both directions. No dependencies; runs anywhere JavaScript does. |
| [`@opensli/web`](packages/web) | The browser: camera → landmarks, a canvas renderer, typing into fields and editors, and the `<sli-input>` / `<sli-output>` elements. |
| [`@opensli/llm`](packages/llm) | Glosses → a sentence, and short answers, by a language model on the signer's own machine or a public one that needs no key. Not yet used by the elements or the extension. |
| [`server/`](server) | A Python server that puts recognition and synthesis models behind [one small HTTP API](docs/PROTOCOL.md). |
| [`apps/extension`](apps/extension) | A browser extension: sign into any text field on any site, and have selected text signed back. |
| [`apps/demo`](apps/demo) | A page to try the elements on, with or without a server. |

No model and no recorded signing is in this repository. The fingerspelling hand is generated from a
table of joint angles, which is why it can be Apache-2.0 like the rest.

## Documents

- [docs/PROTOCOL.md](docs/PROTOCOL.md) — the data model and the server API
- [docs/MEASUREMENTS.md](docs/MEASUREMENTS.md) — what was measured, on what, and what was not
- [docs/ASSETS.md](docs/ASSETS.md) — models and lexicons: sources, licences, what may be shared
- [docs/ROADMAP.md](docs/ROADMAP.md) — what is missing and what comes next
- [server/README.md](server/README.md) — running the engine server

## Licence and credits

[Apache-2.0](LICENSE). Models and lexicons have [their own terms](docs/ASSETS.md).

OpenSLI grew out of SignGPT (Digital Alchemist Labs). The endpointing rule, the landmark wire
format and the engine split follow what that project learned; the code here is written anew.
Recognition models are [ksl-sign2text](docs/ASSETS.md) checkpoints.
