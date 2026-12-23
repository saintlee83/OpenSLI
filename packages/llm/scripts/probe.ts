/**
 * Ask real models to turn the 20 example readings in glosses.json into sentences, through the same
 * code an application uses, and write down what came back: sentences side by side, how long they
 * took, and where the limits are.
 *
 *   pnpm --filter @opensli/llm probe --provider ovh --rounds 1
 *   pnpm --filter @opensli/llm probe --provider local --model gemma4:e4b --model qwen3.5:4b
 *
 * --provider  a provider of the catalog (default local)      --base-url  ask it somewhere else
 * --model     instead of the catalog's models; repeatable    --rounds    how many of the 20 to ask (default 20)
 * --max       most requests to send in all (default 100)     --out       where to write the result
 * --params    fields for the request body as JSON, instead of the catalog's
 *
 * One reading goes to every model before the next one does, so a limit counted per address shows as
 * all models being refused together, and one counted per model as each being refused by itself. A
 * model that refuses, or says it has nothing left for more than two minutes, is not asked again.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { type Attempt, createLlm, defaultCatalog, openAICompatible } from "@opensli/llm";
import type { SignToken } from "@opensli/core";
import glosses from "./glosses.json" with { type: "json" };

const { values: args } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== "--"),
  options: {
    provider: { type: "string", default: "local" },
    "base-url": { type: "string" },
    model: { type: "string", multiple: true },
    rounds: { type: "string", default: "20" },
    max: { type: "string", default: "100" },
    params: { type: "string" },
    out: { type: "string", default: new URL("../probe-results", import.meta.url).pathname },
  },
});
const entry = defaultCatalog.providers.find((p) => p.id === args.provider);
if (!entry) throw new Error(`no provider "${args.provider}" in the catalog`);
const first = entry.models[0]!;
const models = (args.model?.map((id) => entry.models.find((m) => m.id === id) ?? { ...first, id }) ?? entry.models).map((m) =>
  args.params ? { ...m, params: JSON.parse(args.params) as Record<string, unknown> } : m,
);

const WAIT_AT_MOST = 120_000;
const started = Date.now();
const runs = models.map((model) => ({
  model,
  llm: createLlm({
    providers: [openAICompatible({ id: entry.id, baseUrl: args["base-url"] ?? entry.baseUrl, models: [model] })],
    totalTimeoutMs: 60_000,
    attemptTimeoutMs: 60_000,
  }),
  attempts: [] as (Attempt & { atMs: number })[],
  texts: [] as (string | undefined)[],
  nextAt: 0,
  closed: "",
}));

let sent = 0;
const examples = [...(glosses as { language: string; meaning: string; tokens: SignToken[] }[])]
  // Korean first: it is the harder one, and a model may have a single answer to give
  .sort((a, b) => (a.language === b.language ? 0 : a.language === "kvk" ? -1 : 1))
  .slice(0, Number(args.rounds));
for (const [i, example] of examples.entries()) {
  for (const run of runs) {
    if (run.closed) continue;
    if (sent >= Number(args.max)) {
      run.closed = `stopped at --max ${args.max}`;
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, run.nextAt - Date.now())));
    const atMs = Date.now() - started;
    const out = await run.llm.interpret(example.tokens, example.language);
    sent++;
    const attempt = out.attempts[0]!;
    run.attempts.push({ ...attempt, atMs });
    if (out.interpreted) run.texts[i] = out.text;
    const rest = Math.max(attempt.retryAfterMs ?? 0, run.model.rpm ? 60_000 / run.model.rpm : 0);
    run.nextAt = Date.now() + rest;
    if (attempt.status !== 200 && attempt.status !== "invalid") run.closed = `${attempt.status} on request ${run.attempts.length}`;
    else if (rest > WAIT_AT_MOST) run.closed = `nothing left after request ${run.attempts.length}`;
    if (run.closed && rest > WAIT_AT_MOST) run.closed += `, more in ${(rest / 86_400_000).toFixed(1)} days`;
    console.error(`${run.model.id} #${run.attempts.length} ${attempt.status} ${attempt.ms} ms ${run.closed}`);
  }
}

const cell = (s: string | undefined) => (s ?? "").replace(/\s*\n\s*/g, " / ").replaceAll("|", "\\|");
const row = (cells: (string | undefined)[]) => `| ${cells.map(cell).join(" | ")} |`;
const table = (head: string[], rows: (string | undefined)[][]) => [row(head), row(head.map(() => "---")), ...rows.map(row)].join("\n");
const date = new Date(started).toISOString();
const report = `# ${entry.id}, ${date}

${sent} requests in ${Math.round((Date.now() - started) / 1000)} s to ${new URL(args["base-url"] ?? entry.baseUrl).host}. Written by \`scripts/probe.ts\`.
Extra request fields: ${models.map((m) => `${m.id} ${JSON.stringify(m.params ?? {})}`).join(", ")}.
The first request to a local model includes loading it, and is left out of its times when there are others.

${table(
  ["Model", "Answered", "Korean", "Median", "p95", "Stopped"],
  runs.map(({ model, attempts, texts, closed }) => {
    const ok = attempts.filter((a) => a.status === 200).map((a) => a.ms);
    const ms = (ok.length > 1 && entry.id === "local" ? ok.slice(1) : ok).sort((a, b) => a - b);
    const at = (q: number) => (ms.length ? `${ms[Math.ceil(q * ms.length) - 1]} ms` : "");
    const korean = examples.map((e, i) => (e.language === "kvk" ? texts[i] : undefined)).filter((t) => t !== undefined);
    return [
      model.id,
      `${ok.length} of ${attempts.length}`,
      korean.length ? `${korean.filter((t) => /[가-힣]/.test(t)).length} of ${korean.length}` : "not asked",
      `${at(0.5)} (n=${ms.length})`,
      ms.length >= 19 ? at(0.95) : "too few",
      closed || "no",
    ];
  }),
)}

${table(
  ["Signed", "Meant", ...runs.map((r) => r.model.id)],
  examples.map((e, i) => [e.tokens.map((t) => t.gloss).join(" "), e.meaning, ...runs.map((r) => r.texts[i])]),
)}
`;
mkdirSync(args.out, { recursive: true });
const file = `${args.out}/${date.slice(0, 19).replaceAll(":", "")}Z-${entry.id}.md`;
writeFileSync(file, report);
console.log(report, `\n${file}`);
