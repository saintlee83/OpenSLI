import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { SignToken } from "@opensli/core";
import { describe, expect, it } from "vitest";
import { type Attempt, type Catalog, type CatalogModel, createLlm, defaultCatalog, fromCatalog, INTERPRET_SYSTEM, parseCatalog } from "../src/index.js";

const tokens: SignToken[] = [
  { gloss: "store", kind: "sign", confidence: 0.91, alternatives: [{ gloss: "shop", confidence: 0.04 }] },
  { gloss: "JOHN", kind: "fingerspell", confidence: 0.8 },
  { gloss: "go", kind: "sign", confidence: 0.84 },
];

const catalog = (...models: CatalogModel[]): Catalog => ({
  version: 1,
  updated: "2026-12-23",
  providers: [
    {
      id: "p",
      baseUrl: "https://llm.example/v1",
      enabled: true,
      trainsOnInput: false,
      policy: { source: "https://llm.example/terms", checked: "2026-12-23" },
      models,
    },
  ],
});

const said = (content: string, headers: Record<string, string> = {}, finish_reason = "stop") =>
  Response.json({ choices: [{ message: { content }, finish_reason }] }, { headers });
const refused = (status: number, headers: Record<string, string> = {}) => new Response("the prompt was: store JOHN go", { status, headers });
/** never answers, until it is given up on */
const hang = (init: RequestInit) =>
  new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason as Error)));

/** An Llm over models `a` and `b` whose answers the test scripts, with a clock the test moves. */
function setup(answer: (model: string, init: RequestInit) => Response | Promise<Response>, options: Omit<CatalogModel, "id"> & { attemptTimeoutMs?: number; totalTimeoutMs?: number } = {}) {
  const { attemptTimeoutMs, totalTimeoutMs, ...model } = options;
  const asked: string[] = [];
  const bodies: { effort?: string; messages: { role: string; content: string }[] }[] = [];
  const log: Attempt[] = [];
  const clock = { t: 0 };
  const fake = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    asked.push(body.model);
    bodies.push(body);
    return answer(body.model, init);
  }) as unknown as typeof fetch;
  const providers = fromCatalog(parseCatalog(catalog({ id: "a", ...model }, { id: "b" })), { fetch: fake });
  const llm = createLlm({ providers, now: () => clock.t, onAttempt: (a) => log.push(a), attemptTimeoutMs, totalTimeoutMs });
  return { llm, asked, bodies, log, clock };
}

describe("interpret", () => {
  it("sends the server's prompt and returns the sentence", async () => {
    const python = readFileSync(fileURLToPath(new URL("../../../server/opensli_server/interpret.py", import.meta.url)), "utf8");
    expect(INTERPRET_SYSTEM).toBe(/SYSTEM = """\\\n([\s\S]*?)"""/.exec(python)![1]!.replace(/\\\n/g, ""));

    const { llm, bodies } = setup(() => said('"John is going to the store."'));
    const out = await llm.interpret(tokens, "ase", "a chat");
    expect(out).toMatchObject({ text: "John is going to the store.", interpreted: true });
    expect(bodies[0]!.messages.at(-1)!.content).toBe(
      "Signed language: American Sign Language\n\nTarget language: English\n\n" +
        "Where the input is going (context from the application):\na chat\n\nRecognized tokens, in signing order:\n" +
        "1. store — confidence 0.91; alternatives: shop 0.04\n2. JOHN (fingerspelled) — confidence 0.80\n3. go — confidence 0.84",
    );
  });

  it("returns the glosses, and why, when every model fails", async () => {
    const { llm, log } = setup((m) => {
      if (m === "a") return refused(500);
      throw new TypeError("fetch failed");
    });
    const out = await llm.interpret(tokens, "ase");
    expect(out).toMatchObject({ text: "store JOHN go", interpreted: false, interpretError: "no language model answered (p/a: 500, p/b: network)" });
    // what may be logged says nothing of what was signed
    expect(JSON.stringify([log, out.interpretError])).not.toMatch(/store|JOHN/);
  });

  it("does not pass off half a sentence, or none, as the answer", async () => {
    const { llm } = setup((m) => (m === "a" ? said("John is going to", {}, "length") : said("<think>hm</think> ")));
    expect(await llm.interpret(tokens, "ase")).toMatchObject({ text: "store JOHN go", interpreted: false });
  });
});

describe("limits", () => {
  it("moves on after a 429 and comes back when Retry-After has passed", async () => {
    let limited = true;
    const { llm, asked, clock } = setup((m) => (m === "a" && limited ? refused(429, { "retry-after": "120" }) : said(m)));
    expect((await llm.interpret(tokens, "ase")).text).toBe("b");
    limited = false;
    clock.t = 119_000;
    expect((await llm.interpret(tokens, "ase")).text).toBe("b");
    clock.t = 120_000;
    expect((await llm.interpret(tokens, "ase")).text).toBe("a");
    expect(asked).toEqual(["a", "b", "b", "a"]);
  });

  it("does not spend a request to be told what the last answer said: nothing remaining", async () => {
    const { llm, asked } = setup((m) => said(m, m === "a" ? { "ratelimit-remaining": "0", "ratelimit-reset": "754965" } : {}));
    await llm.interpret(tokens, "ase");
    expect((await llm.interpret(tokens, "ase")).text).toBe("b");
    expect(asked).toEqual(["a", "b"]);
  });

  it("keeps to a model's requests a minute", async () => {
    const { llm, asked, clock } = setup((m) => said(m), { rpm: 2 });
    for (const t of [0, 10_000, 20_000, 61_000]) {
      clock.t = t;
      await llm.interpret(tokens, "ase");
    }
    expect(asked).toEqual(["a", "a", "b", "a"]);
  });
});

describe("time", () => {
  it("gives up on a model that hangs, and on the whole request", async () => {
    const one = setup((m, init) => (m === "a" ? hang(init) : said("b")), { attemptTimeoutMs: 20 });
    expect((await one.llm.interpret(tokens, "ase")).text).toBe("b");
    expect(one.log.map((a) => a.status)).toEqual(["timeout", 200]);

    const all = setup((_, init) => hang(init), { totalTimeoutMs: 20 });
    expect(await all.llm.interpret(tokens, "ase")).toMatchObject({ text: "store JOHN go", interpreted: false });
    expect(all.asked).toEqual(["a"]);
  });

  it("stops when the caller cancels, without trying the next model", async () => {
    const { llm, asked } = setup((_, init) => hang(init));
    const abort = new AbortController();
    const pending = llm.interpret(tokens, "ase", undefined, abort.signal);
    abort.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(asked).toEqual(["a"]);
  });
});

it("reply answers in the written language, and rejects when no model does", async () => {
  const { llm, bodies } = setup(() => said("네, 좋아요."), { params: { effort: "none" } });
  expect(await llm.reply([{ role: "user", content: "안녕하세요" }], "kvk")).toBe("네, 좋아요.");
  expect(bodies[0]!.effort).toBe("none");
  expect(bodies[0]!.messages[0]!.content).toContain("Reply in Korean");
  await expect(setup(() => refused(503)).llm.reply([{ role: "user", content: "hi" }], "ase")).rejects.toMatchObject({ name: "LlmUnavailable" });
});

describe("catalog", () => {
  const broken = (change: (p: Record<string, any>, c: Record<string, any>) => void) => {
    const c = structuredClone(catalog({ id: "a" })) as Record<string, any>;
    change(c.providers[0], c);
    return () => parseCatalog(c);
  };

  it("refuses what is malformed, unsafe or not known to be private", () => {
    expect(() => parseCatalog(null)).toThrow("the catalog must be an object");
    expect(broken((_, c) => (c.version = 2))).toThrow("version");
    expect(broken((p) => (p.models = []))).toThrow("providers[0].models");
    expect(broken((p) => p.models.push({ id: "a" }))).toThrow("repeated");
    expect(broken((p) => (p.models[0].rpm = "2"))).toThrow("rpm");
    expect(broken((p) => (p.policy.checked = "last week"))).toThrow("checked");
    expect(broken((p) => (p.baseUrl = "http://llm.example/v1"))).toThrow("https");
    expect(broken((p) => (p.baseUrl = "https://key@llm.example/v1"))).toThrow("credentials");
    for (const trains of [true, "unknown"]) expect(broken((p) => (p.trainsOnInput = trains))).toThrow("enabled must be false");
    expect(broken((p) => Object.assign(p, { trainsOnInput: "unknown", enabled: false }))).not.toThrow();
  });

  it("ships one whose enabled providers do not train on input, and leaves disabled ones out", () => {
    expect(fromCatalog(defaultCatalog).length).toBeGreaterThan(0);
    const off = catalog({ id: "a" });
    off.providers[0]!.enabled = false;
    expect(fromCatalog(off)).toEqual([]);
  });
});
