import {
  FingerspellRecognizer,
  FingerspellSynthesizer,
  RemoteRecognizer,
  RemoteSynthesizer,
  SignRecognition,
  SignSynthesis,
  SignUtterance,
  type ClipToken,
  type RecognitionEngine,
  type SignLanguage,
  type SignRecognitionResult,
  type SynthesisEngine,
} from "@opensli/core";
import { HolisticCamera, type HolisticCameraOptions } from "./camera.js";
import { insertText, type TextTarget } from "./insert.js";
import { SkeletonRenderer } from "./render.js";

const INPUT_CSS = `
:host { display: inline-block; width: 320px; font: 14px/1.4 system-ui, sans-serif;
  --sli-accent: #2563eb; --sli-surface: #0f172a; --sli-on-surface: #f8fafc; --sli-border: #cbd5e1; --sli-muted: #64748b; }
.frame { position: relative; aspect-ratio: 4 / 3; background: var(--sli-surface); border-radius: 12px; overflow: hidden; }
video, canvas { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; transform: scaleX(-1); }
.idle { position: absolute; inset: 0; display: grid; place-items: center; color: var(--sli-on-surface); opacity: .7; text-align: center; padding: 16px; }
.caption { position: absolute; left: 8px; right: 8px; bottom: 8px; padding: 6px 10px; border-radius: 8px;
  background: rgb(15 23 42 / .78); color: var(--sli-on-surface); min-height: 1.4em; overflow-wrap: anywhere; }
.caption:empty { display: none; }
.caption.interim { font-style: italic; opacity: .85; }
.bar { display: flex; align-items: center; gap: 10px; margin-top: 8px; }
button { font: inherit; padding: 8px 14px; border-radius: 999px; border: 1px solid var(--sli-accent);
  background: var(--sli-accent); color: #fff; cursor: pointer; white-space: nowrap; }
button[aria-pressed="true"] { background: transparent; color: var(--sli-accent); }
button:focus-visible { outline: 3px solid color-mix(in srgb, var(--sli-accent) 45%, transparent); outline-offset: 2px; }
.status { color: var(--sli-muted); display: flex; align-items: center; gap: 6px; min-width: 0; }
.dot { flex: none; width: 9px; height: 9px; border-radius: 50%; background: var(--sli-border); }
.dot[data-state="listening"] { background: #16a34a; }
.dot[data-state="signing"] { background: #dc2626; animation: pulse 1s infinite; }
.dot[data-state="reading"] { background: #d97706; }
.dot[data-state="error"] { background: #dc2626; }
@keyframes pulse { 50% { opacity: .35; } }
@media (prefers-reduced-motion: reduce) { .dot { animation: none !important; } }
`;

type InputState = "idle" | "starting" | "listening" | "signing" | "reading" | "error";

const STATUS: Record<InputState, string> = {
  idle: "Camera off",
  starting: "Starting camera…",
  listening: "Ready — start signing",
  signing: "Signing…",
  reading: "Reading…",
  error: "",
};

/**
 * `<sli-input>`: a sign input method for a web page. Point it at a text field with `for` and
 * what the user signs is typed into that field; or listen for its `result` events.
 *
 * Attributes: `lang` (ase | kvk), `engine` (fingerspell | remote), `server` (OpenSLI server URL
 * for the remote engine), `mode` (word | continuous), `interpret` (ask the server for a sentence
 * instead of glosses), `continuous` (keep listening after each utterance), `for` (id of the
 * field to type into).
 */
export class SliInputElement extends HTMLElement {
  static observedAttributes = ["lang", "engine", "server", "mode", "interpret", "continuous"];

  /** set before `start()` to supply your own engine instead of the `engine` attribute's */
  engine: RecognitionEngine | null = null;
  /** options for the camera, e.g. `locateFile` to self-host the landmark model */
  cameraOptions: HolisticCameraOptions = {};

  private camera: HolisticCamera | null = null;
  private recognition: SignRecognition | null = null;
  private overlay: SkeletonRenderer | null = null;
  private unsubscribeOverlay: (() => void) | null = null;
  private state: InputState = "idle";
  private readonly root: ShadowRoot;
  private readonly els: { frame: HTMLElement; canvas: HTMLCanvasElement; idle: HTMLElement; caption: HTMLElement; button: HTMLButtonElement; dot: HTMLElement; status: HTMLElement };

  constructor() {
    super();
    this.root = this.attachShadow({ mode: "open" });
    this.root.innerHTML = `<style>${INPUT_CSS}</style>
      <div class="frame" part="frame">
        <canvas width="640" height="480" aria-hidden="true"></canvas>
        <div class="idle">Sign to type</div>
        <div class="caption" part="caption" aria-live="polite"></div>
      </div>
      <div class="bar">
        <button type="button" part="button" aria-pressed="false">Start signing</button>
        <span class="status" part="status" role="status"><span class="dot"></span><span class="text"></span></span>
      </div>`;
    const q = <T extends Element>(s: string) => this.root.querySelector(s) as T;
    this.els = {
      frame: q(".frame"),
      canvas: q("canvas"),
      idle: q(".idle"),
      caption: q(".caption"),
      button: q("button"),
      dot: q(".dot"),
      status: q(".status .text"),
    };
    this.els.button.addEventListener("click", () => (this.listening ? this.stop() : void this.start()));
    this.setState("idle");
  }

  get listening(): boolean {
    return this.recognition?.listening ?? false;
  }

  get lang(): SignLanguage {
    return this.getAttribute("lang") ?? "ase";
  }

  /** The field results are typed into: the element whose id is in `for`, if any. */
  get target(): TextTarget | null {
    const id = this.getAttribute("for");
    if (!id) return null;
    const root = this.getRootNode() as Document | ShadowRoot;
    return (root.getElementById?.(id) ?? document.getElementById(id)) as TextTarget | null;
  }

  disconnectedCallback(): void {
    this.recognition?.abort();
    void this.camera?.dispose();
    this.camera = null;
  }

  attributeChangedCallback(): void {
    // a changed language or engine takes effect at the next start
    if (this.listening) {
      this.stop();
    }
  }

  private buildEngine(): RecognitionEngine {
    if (this.engine) return this.engine;
    const kind = this.getAttribute("engine") ?? (this.hasAttribute("server") ? "remote" : "fingerspell");
    if (kind === "fingerspell") {
      if (this.lang !== "ase") throw new Error(`Fingerspelling in the page is available for ASL (ase), not ${this.lang}.`);
      return new FingerspellRecognizer();
    }
    if (kind === "remote") {
      return new RemoteRecognizer([this.lang], {
        baseUrl: this.getAttribute("server") ?? "",
        mode: this.getAttribute("mode") === "word" ? "word" : "continuous",
        interpret: this.hasAttribute("interpret"),
      });
    }
    throw new Error(`Unknown engine "${kind}" (fingerspell or remote).`);
  }

  async start(): Promise<void> {
    if (this.listening || this.state === "starting") return;
    let engine: RecognitionEngine;
    try {
      engine = this.buildEngine();
    } catch (e) {
      return this.fail(e);
    }
    this.setState("starting");
    this.setCaption("", false);
    if (!this.camera) {
      this.camera = new HolisticCamera(this.cameraOptions);
      this.camera.video.setAttribute("part", "video");
      this.els.frame.prepend(this.camera.video);
    }
    const camera = this.camera;
    const recognition = new SignRecognition({
      source: camera,
      engine,
      lang: this.lang,
      continuous: this.hasAttribute("continuous"),
    });
    this.recognition = recognition;
    recognition.on("start", () => {
      this.els.canvas.width = camera.width;
      this.els.canvas.height = camera.height;
      this.els.frame.style.aspectRatio = `${camera.width} / ${camera.height}`;
      // the canvas is mirrored by CSS together with the video, so the renderer draws unmirrored
      this.overlay = new SkeletonRenderer(this.els.canvas, { body: "rgb(255 255 255 / .55)", lineWidth: 0.006 });
      this.overlay.showFullFrame(camera.width / camera.height);
      this.unsubscribeOverlay = camera.subscribe((frame) => this.overlay?.render({ ...frame, face: undefined }));
      this.setState("listening");
    });
    recognition.on("signstart", () => this.setState("signing"));
    recognition.on("signend", () => this.setState("reading"));
    recognition.on("result", (result) => this.onResult(result));
    recognition.on("nomatch", () => {
      this.setCaption("", false);
      if (recognition.listening) this.setState("listening");
      this.dispatchEvent(new CustomEvent("nomatch"));
    });
    recognition.on("error", (error) => this.fail(error));
    recognition.on("end", () => {
      this.unsubscribeOverlay?.();
      this.unsubscribeOverlay = null;
      this.overlay?.clear();
      if (this.state !== "error") this.setState("idle");
      this.dispatchEvent(new CustomEvent("end"));
    });
    await recognition.start();
  }

  /** Stop listening; an utterance in progress is still read and delivered. */
  stop(): void {
    this.recognition?.stop();
  }

  private onResult(result: SignRecognitionResult): void {
    this.setCaption(result.transcript.text, !result.isFinal);
    if (result.isFinal) {
      const target = this.target;
      if (target) insertText(target, result.transcript.text);
      if (this.recognition?.listening) this.setState("listening");
    }
    this.dispatchEvent(new CustomEvent<SignRecognitionResult>("result", { detail: result, bubbles: true, composed: true }));
  }

  private fail(e: unknown): void {
    const error = e instanceof Error ? e : new Error(String(e));
    const denied = error.name === "NotAllowedError";
    this.setState("error", denied ? "Camera permission was denied. Allow the camera for this page and try again." : error.message);
    this.dispatchEvent(new CustomEvent<Error>("error", { detail: error }));
  }

  private setCaption(text: string, interim: boolean): void {
    this.els.caption.textContent = text;
    this.els.caption.classList.toggle("interim", interim);
  }

  private setState(state: InputState, message?: string): void {
    this.state = state;
    const on = state !== "idle" && state !== "error";
    this.els.dot.dataset.state = state;
    this.els.status.textContent = message ?? STATUS[state];
    this.els.button.textContent = on ? "Stop" : "Start signing";
    this.els.button.setAttribute("aria-pressed", String(on));
    this.els.idle.hidden = on;
    this.els.idle.style.display = on ? "none" : "";
  }
}

const OUTPUT_CSS = `
:host { display: inline-block; width: 320px; font: 14px/1.4 system-ui, sans-serif;
  --sli-surface: #f1f5f9; --sli-on-surface: #0f172a; --sli-muted: #64748b; --sli-accent: #2563eb; }
.frame { position: relative; aspect-ratio: 1; background: var(--sli-surface); border-radius: 12px; overflow: hidden; }
canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
.gloss { position: absolute; left: 8px; right: 8px; bottom: 8px; display: flex; flex-wrap: wrap; gap: 4px 6px; justify-content: center; }
.gloss span { padding: 2px 8px; border-radius: 999px; background: rgb(255 255 255 / .8); color: var(--sli-muted); }
.gloss span[aria-current="true"] { background: var(--sli-accent); color: #fff; }
.message { position: absolute; inset: 0; display: grid; place-items: center; text-align: center; padding: 16px; color: var(--sli-muted); }
.message:empty { display: none; }
`;

/**
 * `<sli-output>`: sign output for a web page. `speak(text)` signs it; setting the `text`
 * attribute does the same.
 *
 * Attributes: `lang` (ase | kvk), `engine` (fingerspell | remote), `server` (OpenSLI server URL
 * for the remote engine), `rate` (playback speed), `text`.
 */
export class SliOutputElement extends HTMLElement {
  static observedAttributes = ["text", "lang", "engine", "server"];

  /** set to supply your own engine instead of the `engine` attribute's */
  engine: SynthesisEngine | null = null;

  private synthesis: SignSynthesis | null = null;
  private synthesisKey = "";
  private readonly root: ShadowRoot;
  private readonly canvas: HTMLCanvasElement;
  private readonly gloss: HTMLElement;
  private readonly message: HTMLElement;

  constructor() {
    super();
    this.root = this.attachShadow({ mode: "open" });
    this.root.innerHTML = `<style>${OUTPUT_CSS}</style>
      <div class="frame" part="frame">
        <canvas width="640" height="640" role="img" aria-label="Sign language output"></canvas>
        <div class="gloss" part="gloss" aria-hidden="true"></div>
        <div class="message" part="message" role="status"></div>
      </div>`;
    this.canvas = this.root.querySelector("canvas")!;
    this.gloss = this.root.querySelector(".gloss")!;
    this.message = this.root.querySelector(".message")!;
  }

  get lang(): SignLanguage {
    return this.getAttribute("lang") ?? "ase";
  }

  get speaking(): boolean {
    return this.synthesis?.speaking ?? false;
  }

  connectedCallback(): void {
    const text = this.getAttribute("text");
    if (text) this.speak(text);
  }

  disconnectedCallback(): void {
    this.synthesis?.cancel();
  }

  attributeChangedCallback(name: string, _old: string | null, value: string | null): void {
    if (name === "text") {
      if (this.isConnected && value) this.speak(value);
    } else {
      this.cancel();
    }
  }

  private buildEngine(): SynthesisEngine {
    if (this.engine) return this.engine;
    const kind = this.getAttribute("engine") ?? (this.hasAttribute("server") ? "remote" : "fingerspell");
    if (kind === "fingerspell") {
      if (this.lang !== "ase") throw new Error(`Fingerspelling in the page is available for ASL (ase), not ${this.lang}.`);
      return new FingerspellSynthesizer();
    }
    if (kind === "remote") return new RemoteSynthesizer([this.lang], { baseUrl: this.getAttribute("server") ?? "" });
    throw new Error(`Unknown engine "${kind}" (fingerspell or remote).`);
  }

  private ensure(): SignSynthesis {
    const key = `${this.lang}|${this.getAttribute("engine")}|${this.getAttribute("server")}`;
    if (!this.synthesis || key !== this.synthesisKey || this.engine) {
      this.synthesis?.cancel();
      this.synthesis = new SignSynthesis({ engine: this.buildEngine(), renderer: new SkeletonRenderer(this.canvas) });
      this.synthesisKey = key;
    }
    return this.synthesis;
  }

  /** Sign `text` (or `glosses`, already in signing order). Queued after anything still playing. */
  speak(text: string, options: { glosses?: string[]; rate?: number } = {}): SignUtterance {
    const utterance = new SignUtterance(text, {
      lang: this.lang,
      glosses: options.glosses,
      rate: options.rate ?? (Number(this.getAttribute("rate")) || 1),
    });
    let synthesis: SignSynthesis;
    try {
      synthesis = this.ensure();
    } catch (e) {
      this.message.textContent = e instanceof Error ? e.message : String(e);
      return utterance;
    }
    const shown: ClipToken[] = [];
    utterance.onstart = () => {
      this.message.textContent = "";
      this.gloss.replaceChildren();
      shown.length = 0;
      this.dispatchEvent(new CustomEvent("start", { detail: utterance }));
    };
    utterance.onboundary = (token, index) => {
      // glosses appear as they are signed, the current one highlighted
      while (shown.length <= index) {
        shown.push(token);
        const chip = document.createElement("span");
        chip.textContent = token.gloss;
        this.gloss.append(chip);
      }
      [...this.gloss.children].forEach((c, i) => c.setAttribute("aria-current", String(i === index)));
      this.dispatchEvent(new CustomEvent("boundary", { detail: { token, index } }));
    };
    utterance.onend = () => {
      [...this.gloss.children].forEach((c) => c.setAttribute("aria-current", "false"));
      this.dispatchEvent(new CustomEvent("end", { detail: utterance }));
    };
    utterance.onerror = (error) => {
      this.message.textContent = error.message;
      this.dispatchEvent(new CustomEvent("error", { detail: error }));
    };
    synthesis.speak(utterance);
    return utterance;
  }

  cancel(): void {
    this.synthesis?.cancel();
    this.gloss.replaceChildren();
  }
}

/** Register `<sli-input>` and `<sli-output>`. Safe to call more than once. */
export function defineElements(): void {
  if (!customElements.get("sli-input")) customElements.define("sli-input", SliInputElement);
  if (!customElements.get("sli-output")) customElements.define("sli-output", SliOutputElement);
}

declare global {
  interface HTMLElementTagNameMap {
    "sli-input": SliInputElement;
    "sli-output": SliOutputElement;
  }
}
