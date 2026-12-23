// @vitest-environment happy-dom
import type { FrameSource, RecognitionEngine, SignFrame, Transcript } from "@opensli/core";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { SliInputElement, defineElements } from "../src/index.js";

/** a camera whose signer waves a hand for a moment and then holds it still, which ends the utterance */
class FakeCamera implements FrameSource {
  width = 640;
  height = 480;
  on = false;
  private t = 0;
  private listeners = new Set<(f: SignFrame) => void>();
  async start() {
    this.on = true;
  }
  stop() {
    this.on = false;
  }
  subscribe(l: (f: SignFrame) => void) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  sign() {
    for (let i = 0; i < 90; i++, this.t += 33) {
      const x = i < 20 ? 0.3 + (i % 2) * 0.2 : 0.5;
      const rightHand = Array.from({ length: 21 }, (_, k) => [x + k * 0.005, 0.5 - k * 0.01, 0]);
      for (const l of [...this.listeners]) l({ t: this.t, rightHand });
    }
  }
}

const settle = () => new Promise((r) => setTimeout(r, 0));
const reading = (gloss: string, more: Partial<Transcript> = {}): Transcript => ({
  language: "ase",
  tokens: [{ gloss, kind: "sign", confidence: 0.5, alternatives: [{ gloss: "shop", confidence: 0.4 }] }],
  text: gloss,
  ...more,
});

function make(finish: () => Promise<Transcript>, continuous = true) {
  const el = document.createElement("sli-input") as SliInputElement;
  const camera = new FakeCamera();
  const engine: RecognitionEngine = {
    info: { id: "fake", languages: ["ase"], kinds: ["sign"], latency: "utterance", needs: ["hands"] },
    open: () => ({ push: () => {}, finish, cancel: () => {} }),
  };
  el.source = camera;
  el.engine = engine;
  el.toggleAttribute("continuous", continuous);
  document.body.append(el);
  const button = el.shadowRoot!.querySelector<HTMLButtonElement>(".toggle")!;
  const status = el.shadowRoot!.querySelector(".status .text")!;
  return { el, camera, button, status };
}

describe("<sli-input>", () => {
  beforeAll(() => {
    // happy-dom has no canvas; the overlay is not what is tested here
    HTMLCanvasElement.prototype.getContext = (() => null) as never;
    defineElements();
  });

  it("keeps the controls of a camera that is on when one reading of a continuous session fails", async () => {
    const { el, camera, button, status } = make(() => Promise.reject(new Error("the server is busy")));
    await el.start();
    camera.sign();
    await settle();
    expect([status.textContent, button.textContent, camera.on]).toEqual(["the server is busy", "Stop", true]);
    button.click();
    expect([status.textContent, button.textContent, camera.on]).toEqual(["the server is busy", "Start signing", false]);
  });

  it("speaks the language of the page", async () => {
    document.documentElement.lang = "ko";
    const { el, camera, button, status } = make(() => Promise.reject(Object.assign(new Error("late"), { name: "TimeoutError" })));
    expect(button.textContent).toBe("수어 시작");
    await el.start();
    camera.sign();
    await settle();
    expect([status.textContent, button.textContent]).toEqual(["서버가 제때 응답하지 않았습니다.", "중지"]);
    document.documentElement.lang = "";
    el.remove();
  });

  it("tells the server where the text is going, as it is when the sentence is written", async () => {
    const asked: { context?: string }[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      asked.push(JSON.parse(init.body as string));
      return Response.json(reading("store", { interpreted: true }));
    });
    const { el, camera } = make(async () => reading("unused"));
    el.engine = null;
    el.setAttribute("engine", "remote");
    el.setAttribute("interpret", "");
    await el.start();
    el.setAttribute("context", "a search box");
    camera.sign();
    await settle();
    await el.choose(0, "shop");
    el.removeAttribute("interpret");
    await settle();
    await el.start();
    camera.sign();
    await settle();
    vi.unstubAllGlobals();
    expect(asked.map((a) => a.context)).toEqual(["a search box", "a search box", undefined]);
    el.remove();
  });

  it("asks for a corrected sentence in the language that was signed, not the one chosen since", async () => {
    const asked: { language: string }[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      asked.push(JSON.parse(init.body as string));
      return Response.json({ text: "I go to the shop." });
    });
    const { el, camera } = make(async () => reading("store", { text: "I go to the store.", interpreted: true }));
    await el.start();
    camera.sign();
    await settle();
    el.setAttribute("lang", "kvk");
    await el.choose(0, "shop");
    vi.unstubAllGlobals();
    expect(asked.map((a) => a.language)).toEqual(["ase"]);
  });

  it("lets a second press give up on a reading that does not come", async () => {
    const { el, camera, button, status } = make(() => new Promise(() => {}));
    await el.start();
    camera.sign();
    button.click();
    await settle();
    expect([status.textContent, button.textContent, camera.on]).toEqual(["Reading…", "Stop", false]);
    button.click();
    expect([status.textContent, button.textContent, el.listening]).toEqual(["Camera off", "Start signing", false]);
  });

  it("shows the camera as off after a failed reading that was the only one", async () => {
    const { el, camera, button, status } = make(() => Promise.reject(new Error("the server is busy")), false);
    await el.start();
    camera.sign();
    await settle();
    expect([status.textContent, button.textContent, camera.on, el.listening]).toEqual(["the server is busy", "Start signing", false, false]);
  });
});
