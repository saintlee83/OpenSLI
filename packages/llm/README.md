# @opensli/llm

Turns glosses into a sentence, and answers short questions, with language models that need no API
key: a model on the signer's own machine first, then what public services give away. When none of
them answers, the glosses come back as they were signed.

```ts
import { createLlm, defaultCatalog, fromCatalog } from "@opensli/llm";

const llm = createLlm({ providers: fromCatalog(defaultCatalog) });

const { text, interpreted, interpretError } = await llm.interpret(transcript.tokens, "kvk", "a search box");
const answer = await llm.reply([{ role: "user", content: text }], "kvk");
```

- `interpret` does not reject because a model failed: `text` is then the glosses, `interpreted` is
  false and `interpretError` says why. `reply` has nothing to fall back on and rejects with
  `LlmUnavailable`. Both reject when their `AbortSignal` aborts.
- `providers` is the order of preference. A gateway of your own goes in the same list, with its
  headers given in code and never in a catalog:
  `[...fromCatalog(defaultCatalog), openAICompatible({ id: "gateway", baseUrl, models }, { headers })]`.
- `onAttempt` is for logging. It gets the provider, the model, the status and the time taken, and
  nothing of what was said.

The prompt is the server's ([interpret.py](../../server/opensli_server/interpret.py); a test
compares them), followed by three worked examples per language, which small models need.

## What a signer gets today

Measured on 2026-12-23 on one Mac (M1 Max, 64 GB) and one internet connection.

| Route | Cost | What happened |
|---|---|---|
| A model on this machine (`local`): `qwen3.5:9b` in Ollama | free, no limit; a download of 6.6 GB (7.6 GB on a Mac), 11 GB of memory | The default. Works offline. |
| OVHcloud AI Endpoints without an account (`ovh`) | free | **One answer per model per calendar year.** OVHcloud [documents](https://docs.ovhcloud.com/en/guides/public-cloud/ai-machine-learning/ai-endpoints-capabilities) 2 a minute per address and model; its answers carried `x-ratelimit-limit-year: 1`, and a second request was refused until 1 January 2027. |

So the local model is the only free route that can be used daily. The four OVHcloud models stay in the
list because they are asked only when the local one fails, and because the router reads the limit
from each answer: if the documented 2 a minute comes back, it is used without a change here.

With no local model and OVHcloud used up, the first request after a start took 3.2 s to come back
with the glosses, and later ones no time.

### Sentences

20 made-up readings ([glosses.json](scripts/glosses.json), 10 a language), judged by reading them
next to the meaning intended. They were written for this and not signed by anyone, and one Korean
example in the prompt has the same "could not" as one of the 20. Each model ran alone.

| Model | Median | p95 | Reading the results |
|---|---|---|---|
| [`qwen3.5:9b`](probe-results/2026-12-23T064027Z-local.md) | 0.37 s | 1.8 s | Meaning kept in 19; it missed that 시장 should have been its alternative 시간. |
| [`gemma4:e4b`](probe-results/2026-12-23T064123Z-local.md), thinking a little | 0.24 s | 0.9 s | No "not" lost; stiffer sentences, "have you seen the movie" wrong. 9.5 GB on a Mac. |
| [`gemma4:e2b`](probe-results/2026-12-23T064108Z-local.md) | 0.21 s | 0.7 s | Several garbled, one "not" added. |
| [`qwen3.5:4b`](probe-results/2026-12-23T064049Z-local.md) | 0.65 s | 1.7 s | "I don't need help" came out as "there is no help". |
| Apple's model in macOS 26 (tried outside this package) | about 1 s | | Usable English. In Korean "could not go to the hospital" became "went". |

The machine was short of memory during these runs, so the times are rough: `qwen3.5:9b` had a
median of 0.23 s in an earlier one. The first request also loads the model, which took 4.7 s for `qwen3.5:9b`.

[Eight OVHcloud models](probe-results/2026-12-23T063139Z-ovh.md) got one Korean reading each. Seven
answered in Korean, in 0.5 to 1.8 s; `Qwen3.8-27B` refused the request (400). Two more had answered
a plain Korean request before that. Each had its own allowance: using up one did not affect the next.

### Answers

Eight questions to `qwen3.5:9b` took 0.5 to 1.9 s. It said it could not know the weather or the time. It
also made up a daily dose of a painkiller, until the prompt told it not to give doses. Nobody has
checked its answers beyond that, so treat `reply` as unproven.

### Not measured

A slower or smaller computer, Windows, Linux, llama.cpp's own server, a gateway, OVHcloud from
another address or over time, real signing, and whether signers find the sentences right.

## Where the words go

A provider can be enabled only when its terms say that it does not train on input; the catalog is
refused otherwise.

- **`local`**: nowhere. [Ollama](https://docs.ollama.com/faq) does not see prompts sent to a model
  that runs on the machine. Its `:cloud` models do leave the machine; do not put one in the catalog.
- **`ovh`**: to data centres in the EU. The
  [terms](https://contract.eu.ovhapis.com/1.0/pdf/Conditions_particulieres_OVH_Stack-gb.pdf)
  (18 November 2026, appendix 10) say inputs and outputs are neither stored nor used for training.
  The time, model and **IP address** of each request are logged and kept for one to two years, which
  an application has to tell its users. The terms are written for customers; they do not say
  whether they cover someone without an account.

Other services that answer without a key, and why they are not in the catalog (read 2026-12-23):

| Service | `trainsOnInput` | Why |
|---|---|---|
| [Kilo](https://kilo.ai/docs/gateway/models-and-providers) | true | Its free models may go to providers that log prompts and improve their services with them. |
| [LLM7](https://llm7.io/privacy) | true | Makes datasets from conversations, for machine learning and for sale. |
| [uncloseai](https://uncloseai.com/privacy-policy.html) | unknown | A random part of requests is captured and reviewed by people; nothing said about training. |
| [AI Horde](https://aihorde.net/faq) | unknown | Runs on volunteers' machines; its FAQ says an owner could alter the software to read prompts, and to treat them as public. |

## The catalog

[catalog.json](src/catalog.json) lists the providers and models in order, with where each policy was
read and when. `parseCatalog` checks one from anywhere, so a newer one can be fetched:

```ts
const catalog = parseCatalog(await (await fetch(url)).json());
```

Nothing fetches one yet. Whoever controls that address decides where conversations are sent, so sign
the file or fix the allowed hosts before turning it on.

## Limits and failures

| What happens | What the router does |
|---|---|
| 429, or an answer that says nothing is left | leaves the model alone until the time given (`Retry-After`, `RateLimit-Reset`), or a minute |
| `rpm` requests in the last minute | skips the model |
| 5xx, no connection, no answer within 15 s | next model; this one rests 10 s |
| Other 4xx, such as a model that is not installed | next model; this one rests a minute |
| An empty or cut-off answer | next model |
| 20 s in all | gives up |

Limits are kept in memory, so after a restart each used-up model is asked, and refuses, once.

## Measuring again

```bash
pnpm --filter @opensli/llm probe --provider local --model qwen3.5:9b
pnpm --filter @opensli/llm probe --provider ovh --rounds 1     # uses up a year's allowance today
```

It sends at most `--max` requests (100), stops asking a model that refuses, and writes a table to
`probe-results/`. The options are at the top of [probe.ts](scripts/probe.ts).

## Credits

The idea of resting a model for as long as `Retry-After` says and moving to the next one follows
[freellmapi](https://github.com/tashfeenahmed/freellmapi) (MIT); no code was taken from it. The first
list of services came from [awesome-free-llm-apis](https://github.com/mnfst/awesome-free-llm-apis) (CC0).
