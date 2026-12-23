import { describe, expect, it } from "vitest";
import {
  CompositeRecognizer,
  Endpointer,
  FingerspellRecognizer,
  FingerspellSynthesizer,
  RemoteRecognizer,
  SignRecognition,
  SignSynthesis,
  SignUtterance,
  fetchServerInfo,
  interpretGlosses,
  packFrame,
  type FrameSource,
  type RecognitionEngine,
  type SignFrame,
  type SignRecognitionResult,
  type Ticker,
} from "../src/index.js";

/** a body with shoulders 0.2 apart at y 0.4 and hips at y 0.8, in a square frame */
function body(): number[][] {
  const pose = Array.from({ length: 33 }, () => [0.5, 0.5, 0, 0]);
  pose[11] = [0.6, 0.4, 0, 1];
  pose[12] = [0.4, 0.4, 0, 1];
  pose[23] = [0.56, 0.8, 0, 1];
  pose[24] = [0.44, 0.8, 0, 1];
  return pose;
}
const hand = (x: number, y: number): number[][] => Array.from({ length: 21 }, (_, i) => [x + i * 0.001, y, 0]);

/** frames at 30 fps: `rest` with the hand lowered, `sign` with it waving in the signing space */
function script(parts: ["rest" | "sign" | "hold", number][]): SignFrame[] {
  const frames: SignFrame[] = [];
  let t = 0;
  for (const [kind, ms] of parts) {
    for (let k = 0; k < Math.round(ms / (1000 / 30)); k++, t += 1000 / 30) {
      const rightHand = kind === "rest" ? hand(0.4, 0.95) : kind === "hold" ? hand(0.45, 0.5) : hand(0.45 + 0.08 * Math.sin(t / 60), 0.5);
      frames.push({ t, pose: body(), rightHand });
    }
  }
  return frames;
}

class ScriptSource implements FrameSource {
  width = 720;
  height = 720;
  private listener: ((f: SignFrame) => void) | null = null;
  fail: (e: Error) => void = () => {};
  stopped = false;
  constructor(private frames: SignFrame[]) {}
  async start() {}
  stop() {
    this.stopped = true;
  }
  subscribe(l: (f: SignFrame) => void, onError: (e: Error) => void) {
    this.listener = l;
    this.fail = onError;
    return () => (this.listener = null);
  }
  play() {
    for (const f of this.frames) this.listener?.(f);
  }
}

/** an engine that reports how many frames it was given */
function countingEngine(): RecognitionEngine & { utterances: number[] } {
  const utterances: number[] = [];
  return {
    utterances,
    info: { id: "test", languages: ["ase"], kinds: ["sign"], latency: "utterance", needs: ["pose", "hands"] },
    open: (o) => {
      let n = 0;
      return {
        push: () => void n++,
        finish: async () => {
          utterances.push(n);
          return { language: o.language, tokens: [{ gloss: `SIGN${utterances.length}`, kind: "sign", confidence: 1 }], text: `SIGN${utterances.length}` };
        },
        cancel: () => {},
      };
    },
  };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("Endpointer", () => {
  it("starts on movement in the signing space and ends soon after the hands drop out of it", () => {
    const ep = new Endpointer({}, 1);
    const events = script([["rest", 500], ["sign", 1500], ["rest", 2000]]).map((f) => [f.t, ep.feed(f)] as const).filter(([, e]) => e);
    expect(events.map(([, e]) => e)).toEqual(["start", "end"]);
    expect(events[0]![0]).toBeGreaterThan(490);
    expect(events[0]![0]).toBeLessThan(800);
    // the hands are seen resting below the signing space from ~2000 ms: 800 ms of that ends it
    expect(events[1]![0]).toBeGreaterThan(2700);
    expect(events[1]![0]).toBeLessThan(3000);
  });

  it("waits the full time when the hands stop inside the signing space, or are merely lost by the tracker", () => {
    const held = new Endpointer({}, 1);
    const ends = script([["rest", 500], ["sign", 1500], ["hold", 2500]]).map((f) => [f.t, held.feed(f)] as const).filter(([, e]) => e === "end");
    // 500 ms to become a candidate + 1000 ms hold after the last movement at ~2000 ms
    expect(ends[0]![0]).toBeGreaterThan(3400);
    expect(ends[0]![0]).toBeLessThan(3700);
    const lost = new Endpointer({}, 1);
    const frames = script([["rest", 300], ["sign", 1200], ["hold", 1000], ["sign", 600]]).map((f, i) =>
      i >= 45 && i < 75 ? { t: f.t, pose: f.pose } : f, // no hand detected for a second, in the middle of the picture
    );
    expect(frames.map((f) => lost.feed(f)).filter(Boolean)).toEqual(["start"]);
  });

  it("works from a hand alone when no body is in view", () => {
    const ep = new Endpointer({}, 1);
    const frames = script([["hold", 400], ["sign", 900], ["hold", 2200]]).map((f) => ({ t: f.t, rightHand: f.rightHand }));
    const events = frames.map((f) => [f.t, ep.feed(f)] as const).filter(([, e]) => e);
    expect(events.map(([, e]) => e)).toEqual(["start", "end"]);
    expect(events[0]![0]).toBeGreaterThan(390);
  });

  it("does not end while waiting to begin, and a short pause does not end the utterance", () => {
    const ep = new Endpointer({}, 1);
    const events = script([["rest", 4000], ["sign", 800], ["hold", 900], ["sign", 800]]).map((f) => ep.feed(f)).filter(Boolean);
    expect(events).toEqual(["start"]);
  });

  it("treats a raised, still hand as signing when asked (fingerspelling)", () => {
    const frames = script([["rest", 300], ["sign", 300], ["hold", 3000]]);
    expect(frames.map((f) => new Endpointer({}, 1).classify(f)).at(-1)).not.toBe("active");
    const ep = new Endpointer({ raisedHandIsSigning: true }, 1);
    expect(frames.map((f) => ep.feed(f)).filter(Boolean)).toEqual(["start"]);
  });
});

describe("SignRecognition", () => {
  it("delivers one final result per utterance and ends when not continuous", async () => {
    const source = new ScriptSource(script([["rest", 600], ["sign", 1200], ["rest", 2500], ["sign", 1000], ["rest", 2500]]));
    const engine = countingEngine();
    const rec = new SignRecognition({ source, engine, lang: "ase" });
    const log: string[] = [];
    rec.on("start", () => log.push("start"));
    rec.on("signstart", () => log.push("signstart"));
    rec.on("signend", () => log.push("signend"));
    rec.on("result", (r) => log.push(`result:${r.transcript.text}:${r.isFinal}`));
    rec.on("end", () => log.push("end"));
    await rec.start();
    source.play();
    await settle();
    expect(log).toEqual(["start", "signstart", "signend", "result:SIGN1:true", "end"]);
    expect(source.stopped).toBe(true);
    expect(rec.listening).toBe(false);
    // pre-roll: the engine also got frames from just before the first movement
    expect(engine.utterances[0]).toBeGreaterThan(Math.round((1200 + 800) / (1000 / 30)));
  });

  it("keeps listening in continuous mode until stopped", async () => {
    const source = new ScriptSource(script([["rest", 600], ["sign", 1200], ["rest", 2500], ["sign", 1000], ["rest", 2500]]));
    const rec = new SignRecognition({ source, engine: countingEngine(), lang: "ase", continuous: true });
    const results: SignRecognitionResult[] = [];
    let ended = false;
    rec.on("result", (r) => results.push(r));
    rec.on("end", () => (ended = true));
    await rec.start();
    source.play();
    await settle();
    expect(results.map((r) => r.transcript.text)).toEqual(["SIGN1", "SIGN2"]);
    expect(ended).toBe(false);
    rec.stop();
    await settle();
    expect(ended).toBe(true);
  });

  it("ends with the error when the camera goes away, and can be started again", async () => {
    const source = new ScriptSource(script([["rest", 600], ["sign", 1200]]));
    const engine = countingEngine();
    const rec = new SignRecognition({ source, engine, lang: "ase", continuous: true });
    const log: string[] = [];
    rec.on("error", (e) => log.push(e.message));
    rec.on("end", () => log.push("end"));
    await rec.start();
    source.play();
    source.fail(new Error("unplugged"));
    await settle();
    expect(log).toEqual(["unplugged", "end"]);
    expect([rec.listening, source.stopped, engine.utterances.length]).toEqual([false, true, 0]);
    await rec.start();
    expect(rec.listening).toBe(true);
  });

  it("streams fingerspelled letters as interim results", async () => {
    const clip = await new FingerspellSynthesizer().synthesize({ language: "ase", text: "OK" });
    // put the synthetic hand on a body, then lower it so the utterance ends
    const last = clip.frames.at(-1)!.t;
    const frames: SignFrame[] = [
      ...clip.frames.map((f) => ({ ...f, pose: body() })),
      ...script([["rest", 2500]]).map((f) => ({ ...f, t: last + 33 + f.t })),
    ];
    const source = new ScriptSource(frames);
    const rec = new SignRecognition({ source, engine: new FingerspellRecognizer(), lang: "ase" });
    const seen: string[] = [];
    rec.on("result", (r) => seen.push(`${r.transcript.text}${r.isFinal ? "." : ""}`));
    await rec.start();
    source.play();
    await settle();
    expect(seen).toEqual(["O", "OK", "OK."]);
  });

  it("does not deliver a reading that outlived an abort into the next run", async () => {
    let release: (() => void) | null = null;
    const slow: RecognitionEngine = {
      info: { id: "slow", languages: ["ase"], kinds: ["sign"], latency: "utterance", needs: ["hands"] },
      open: (o) => ({
        push: () => {},
        finish: () => new Promise((resolve) => (release = () => resolve({ language: o.language, tokens: [{ gloss: "LATE", kind: "sign", confidence: 1 }], text: "LATE" }))),
        cancel: () => {},
      }),
    };
    const source = new ScriptSource(script([["rest", 300], ["sign", 900], ["rest", 1500]]));
    const rec = new SignRecognition({ source, engine: slow, lang: "ase", continuous: true });
    const seen: string[] = [];
    rec.on("result", (r) => seen.push(r.transcript.text));
    await rec.start();
    source.play();
    rec.abort();
    await rec.start();
    release!();
    await settle();
    expect(seen).toEqual([]);
    expect(rec.listening).toBe(true);
  });

  it("delivers utterances in the order they were signed when a later one is read first", async () => {
    const releases: (() => void)[] = [];
    let n = 0;
    const engine: RecognitionEngine = {
      info: { id: "uneven", languages: ["ase"], kinds: ["sign"], latency: "utterance", needs: ["hands"] },
      open: (o) => {
        const gloss = `SIGN${++n}`;
        const result = { language: o.language, tokens: [{ gloss, kind: "sign" as const, confidence: 1 }], text: gloss };
        return { push: () => {}, finish: () => (n === 1 ? new Promise((r) => releases.push(() => r(result))) : Promise.resolve(result)), cancel: () => {} };
      },
    };
    const source = new ScriptSource(script([["rest", 600], ["sign", 1200], ["rest", 2500], ["sign", 1000], ["rest", 2500]]));
    const rec = new SignRecognition({ source, engine, lang: "ase", continuous: true });
    const seen: string[] = [];
    rec.on("result", (r) => seen.push(r.transcript.text));
    await rec.start();
    source.play();
    await settle();
    expect(seen).toEqual([]);
    releases[0]!();
    await settle();
    expect(seen).toEqual(["SIGN1", "SIGN2"]);
  });
});

describe("CompositeRecognizer", () => {
  const withBody = (frames: SignFrame[]) => frames.map((f) => ({ ...f, pose: body() }));

  it("reads a spelled utterance in the page and never asks the sign engine", async () => {
    const clip = await new FingerspellSynthesizer().synthesize({ language: "ase", text: "ANNA" });
    const last = clip.frames.at(-1)!.t;
    const frames = [...withBody(clip.frames), ...script([["rest", 1500]]).map((f) => ({ ...f, t: last + 33 + f.t }))];
    const signs = countingEngine();
    const source = new ScriptSource(frames);
    const rec = new SignRecognition({ source, engine: new CompositeRecognizer(new FingerspellRecognizer(), signs), lang: "ase" });
    const seen: string[] = [];
    rec.on("result", (r) => seen.push(`${r.transcript.text}${r.isFinal ? "." : ""}`));
    await rec.start();
    source.play();
    await settle();
    expect(seen.at(-1)).toBe("ANNA.");
    expect(seen.slice(0, -1).every((s) => "ANNA".startsWith(s))).toBe(true);
    expect(signs.utterances).toEqual([]);
  });

  it("hands an utterance that is not spelling to the sign engine", async () => {
    const signs = countingEngine();
    const source = new ScriptSource(script([["rest", 400], ["sign", 1400], ["rest", 1500]]));
    const rec = new SignRecognition({ source, engine: new CompositeRecognizer(new FingerspellRecognizer(), signs), lang: "ase" });
    const seen: string[] = [];
    rec.on("result", (r) => seen.push(`${r.transcript.text}${r.isFinal ? "." : ""}`));
    await rec.start();
    source.play();
    await settle();
    expect(seen).toEqual(["SIGN1."]);
    expect(signs.utterances).toHaveLength(1);
  });
});

describe("SignSynthesis", () => {
  it("plays queued utterances in order and reports token boundaries", async () => {
    let tick: ((now: number) => void) | null = null;
    const ticker: Ticker = { start: (fn) => ((tick = fn), () => (tick = null)) };
    const rendered: number[] = [];
    const synthesis = new SignSynthesis({
      engine: new FingerspellSynthesizer(),
      renderer: { render: (f) => rendered.push(f.t) },
      ticker,
    });
    const log: string[] = [];
    for (const text of ["HI YOU", "OK"]) {
      const u = new SignUtterance(text, { lang: "ase" });
      u.onstart = () => log.push(`start:${text}`);
      u.onboundary = (t) => log.push(`word:${t.gloss}`);
      u.onend = () => log.push(`end:${text}`);
      synthesis.speak(u);
    }
    expect(synthesis.pending).toBe(true);
    let now = 0;
    for (let i = 0; i < 400; i++) {
      await settle();
      tick?.((now += 33));
    }
    expect(log).toEqual(["start:HI YOU", "word:HI", "word:YOU", "end:HI YOU", "start:OK", "word:OK", "end:OK"]);
    expect(rendered.length).toBeGreaterThan(60);
    expect(synthesis.speaking).toBe(false);
  });
});

describe("a server that does not answer", () => {
  const silent: typeof fetch = (_url, init) => new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));

  it("is given up on, and the utterance after it is still delivered", async () => {
    let calls = 0;
    const second = { language: "ase", tokens: [{ gloss: "SECOND", kind: "sign", confidence: 1 }], text: "SECOND" };
    const engine = new RemoteRecognizer(["ase"], {
      timeoutMs: 20,
      fetch: (url, init) => (calls++ === 0 ? silent(url, init) : Promise.resolve(Response.json(second))),
    });
    const source = new ScriptSource(script([["rest", 600], ["sign", 1200], ["rest", 2500], ["sign", 1000], ["rest", 2500]]));
    const rec = new SignRecognition({ source, engine, lang: "ase", continuous: true });
    const log: string[] = [];
    rec.on("error", (e) => log.push(e.name));
    rec.on("result", (r) => log.push(r.transcript.text));
    await rec.start();
    source.play();
    await new Promise((r) => setTimeout(r, 60));
    expect(log).toEqual(["TimeoutError", "SECOND"]);
  });

  it("is told apart from one that cannot be reached and from a request its caller cancelled", async () => {
    await expect(fetchServerInfo({ fetch: silent, timeoutMs: 5 })).rejects.toMatchObject({ name: "TimeoutError" });
    await expect(fetchServerInfo({ fetch: () => Promise.reject(new TypeError("Failed to fetch")) })).rejects.toMatchObject({ name: "NetworkError" });
    const cancel = new AbortController();
    const asked = interpretGlosses([], "ase", { fetch: silent, signal: cancel.signal });
    cancel.abort();
    await expect(asked).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("wire format", () => {
  it("rounds coordinates and cuts a full face mesh to the 132 points models read", () => {
    const face = Array.from({ length: 468 }, (_, i) => [i / 1000, 0.123456, 0.5]);
    const packed = packFrame({ t: 12.7, pose: [[0.123456, 0.2, 0.3, 0.987654]], rightHand: [[0.5, 0.25, 0.1]], face });
    expect(packed.t).toBe(13);
    expect(packed.pose).toEqual([[0.1235, 0.2, 0.3, 0.9877]]);
    expect(packed.rightHand).toEqual([[0.5, 0.25]]);
    expect(packed.face).toHaveLength(132);
    expect(packed.face![2]).toEqual([0.004, 0.1235]);
    expect(packed.leftHand).toBeUndefined();
  });
});
