import {
  CompositeRecognizer,
  FingerspellRecognizer,
  FingerspellSynthesizer,
  RemoteRecognizer,
  RemoteSynthesizer,
  SignRecognition,
  SignSynthesis,
  SignUtterance,
  interpretGlosses,
  transcriptText,
  type ClipToken,
  type FrameSource,
  type RecognitionEngine,
  type SignLanguage,
  type SignRecognitionResult,
  type SignToken,
  type SynthesisEngine,
  type Transcript,
} from "@opensli/core";
import { HolisticCamera, type HolisticCameraOptions } from "./camera.js";
import { insertText, rememberCaret, type InsertedText, type TextTarget } from "./insert.js";
import { SkeletonRenderer } from "./render.js";

const INPUT_CSS = `
:host { display: inline-block; width: 320px; font: 14px/1.4 system-ui, sans-serif;
  --sli-accent: #2563eb; --sli-surface: #0f172a; --sli-on-surface: #f8fafc; --sli-border: #cbd5e1; --sli-muted: #64748b; }
.frame { position: relative; aspect-ratio: 4 / 3; background: var(--sli-surface); border-radius: 12px; overflow: hidden; }
video, canvas { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; transform: scaleX(-1); }
video[hidden] { display: none; }
.idle { position: absolute; inset: 0; display: grid; place-items: center; color: var(--sli-on-surface); opacity: .7; text-align: center; padding: 16px; }
.caption { position: absolute; left: 8px; right: 8px; bottom: 8px; padding: 6px 10px; border-radius: 8px;
  background: rgb(15 23 42 / .78); color: var(--sli-on-surface); min-height: 1.4em; overflow-wrap: anywhere; }
.caption:empty { display: none; }
.caption.interim { font-style: italic; opacity: .85; }
.bar { display: flex; align-items: center; gap: 10px; margin-top: 8px; }
button { font: inherit; cursor: pointer; }
.toggle { padding: 8px 14px; border-radius: 999px; border: 1px solid var(--sli-accent);
  background: var(--sli-accent); color: #fff; white-space: nowrap; }
.toggle[aria-pressed="true"] { background: transparent; color: var(--sli-accent); }
button:focus-visible { outline: 3px solid color-mix(in srgb, var(--sli-accent) 45%, transparent); outline-offset: 2px; }
.status { color: var(--sli-muted); display: flex; align-items: center; gap: 6px; min-width: 0; }
.dot { flex: none; width: 9px; height: 9px; border-radius: 50%; background: var(--sli-border); }
.dot[data-state="listening"] { background: #16a34a; }
.dot[data-state="signing"] { background: #dc2626; animation: pulse 1s infinite; }
.dot[data-state="reading"] { background: #d97706; }
.dot[data-state="error"] { background: #dc2626; }
.fix { margin-top: 8px; display: grid; gap: 6px; }
.fix[hidden] { display: none; }
.row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.row[hidden] { display: none; }
.label { color: var(--sli-muted); font-size: 12px; }
.chip { padding: 4px 10px; border-radius: 999px; border: 1px solid var(--sli-border); background: transparent; color: inherit; }
.chip[aria-pressed="true"] { border-color: var(--sli-accent); color: var(--sli-accent); }
.chip.alt { border-style: dashed; }
.chip small { color: var(--sli-muted); margin-left: 4px; }
.undo { margin-left: auto; padding: 4px 10px; border-radius: 999px; border: 1px solid var(--sli-border); background: transparent; color: inherit; }
@keyframes pulse { 50% { opacity: .35; } }
@media (prefers-reduced-motion: reduce) { .dot { animation: none !important; } }
`;

type InputState = "idle" | "starting" | "listening" | "signing" | "reading" | "error";

const STATUS: Record<InputState, string> = {
  idle: "Camera off",
  starting: "Starting camera…",
  listening: "Ready — sign, then lower your hands",
  signing: "Signing…",
  reading: "Reading…",
  error: "",
};

/** What `<sli-input>` last read, where it put it, and what the user has made of it since. */
interface Reading {
  transcript: Transcript;
  tokens: SignToken[];
  /** which token's other readings are on show */
  selected: number;
  inserted: InsertedText | null;
}

/**
 * `<sli-input>`: a sign input method for a web page. Point it at a text field with `for` and
 * what the user signs is typed into that field at its caret; or listen for its `result` events.
 * After each reading it offers what else the signing could have been — pick one and the text in
 * the field is replaced — and an undo.
 *
 * Attributes: `lang` (ase | kvk); `engine`: `fingerspell` (in the page), `remote` (an OpenSLI
 * server) or `auto` (both: an utterance that is spelled is read in the page, anything else by
 * the server; the default when `server` is set); `server` (OpenSLI server URL); `mode`
 * (word | continuous); `interpret` (ask the server for a sentence instead of glosses); `context`
 * (where the text is going, "a search box on a transit site", to help write that sentence);
 * `continuous` (keep listening after each utterance); `hand` (left | right: which hand spells;
 * default whichever is raised); `for` (id of the field to type into).
 *
 * Events: `result` (detail: SignRecognitionResult), `correct` (detail: the corrected Transcript),
 * `undo`, `nomatch`, `error`, `end`.
 */
export class SliInputElement extends HTMLElement {
  static observedAttributes = ["lang", "engine", "server", "mode", "interpret", "continuous", "hand"];

  /** set before `start()` to supply your own engine instead of the `engine` attribute's */
  engine: RecognitionEngine | null = null;
  /** options for the camera, e.g. `locateFile` to self-host the landmark model */
  cameraOptions: HolisticCameraOptions = {};
  /** set before `start()` to read frames from something other than the camera (a recording, another landmark model) */
  source: FrameSource | null = null;
  /** sent with every request to the server, e.g. an `authorization` it asks for; taken up at the next `start()` */
  headers: Record<string, string> = {};
  /** set to type into something `for` cannot name (an element in another shadow root, say) */
  targetElement: TextTarget | null = null;

  private camera: HolisticCamera | null = null;
  private recognition: SignRecognition | null = null;
  private overlay: SkeletonRenderer | null = null;
  private unsubscribeOverlay: (() => void) | null = null;
  private caret: ReturnType<typeof rememberCaret> | null = null;
  private reading: Reading | null = null;
  /** counts choose() calls, so only the latest correction lands when rewrites overlap */
  private corrections = 0;
  private state: InputState = "idle";
  private readonly root: ShadowRoot;
  private readonly els: {
    frame: HTMLElement;
    canvas: HTMLCanvasElement;
    idle: HTMLElement;
    caption: HTMLElement;
    button: HTMLButtonElement;
    dot: HTMLElement;
    status: HTMLElement;
    fix: HTMLElement;
    tokens: HTMLElement;
    alts: HTMLElement;
    undo: HTMLButtonElement;
  };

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
        <button type="button" class="toggle" part="button" aria-pressed="false">Start signing</button>
        <span class="status" part="status" role="status"><span class="dot"></span><span class="text"></span></span>
      </div>
      <div class="fix" part="corrections" hidden>
        <div class="row tokens" role="group" aria-label="What was read"></div>
        <div class="row">
          <span class="row alts" role="group" aria-label="Other readings"></span>
          <button type="button" class="undo" part="undo">Undo</button>
        </div>
      </div>`;
    const q = <T extends Element>(s: string) => this.root.querySelector(s) as T;
    this.els = {
      frame: q(".frame"),
      canvas: q("canvas"),
      idle: q(".idle"),
      caption: q(".caption"),
      button: q(".toggle"),
      dot: q(".dot"),
      status: q(".status .text"),
      fix: q(".fix"),
      tokens: q(".tokens"),
      alts: q(".alts"),
      undo: q(".undo"),
    };
    this.els.button.addEventListener("click", () => this.toggle());
    this.els.undo.addEventListener("click", () => this.undo());
    this.setState("idle");
  }

  get listening(): boolean {
    return this.recognition?.listening ?? false;
  }

  get lang(): SignLanguage {
    return this.getAttribute("lang") ?? "ase";
  }

  /** The field results are typed into: `targetElement`, else the element whose id is in `for`. */
  get target(): TextTarget | null {
    if (this.targetElement) return this.targetElement;
    const id = this.getAttribute("for");
    if (!id) return null;
    const root = this.getRootNode() as Document | ShadowRoot;
    return (root.getElementById?.(id) ?? document.getElementById(id)) as TextTarget | null;
  }

  disconnectedCallback(): void {
    this.recognition?.abort();
    this.showReading(null);
    this.caret?.stop();
    this.caret = null;
    void this.camera?.dispose();
    this.camera = null;
  }

  attributeChangedCallback(_name: string, old: string | null, value: string | null): void {
    // a changed language or engine takes effect at the next start
    if (old !== value && this.listening) this.stop();
  }

  private buildEngine(): RecognitionEngine {
    if (this.engine) return this.engine;
    const lang = this.lang;
    const kind = this.getAttribute("engine") ?? (this.hasAttribute("server") ? "auto" : "fingerspell");
    const hand = this.getAttribute("hand");
    const spelling = () => {
      if (lang !== "ase") throw new Error(`Fingerspelling in the page is available for ASL (ase), not ${lang}.`);
      return new FingerspellRecognizer(hand === "left" || hand === "right" ? { hand } : {});
    };
    const remote = () =>
      new RemoteRecognizer([lang], {
        baseUrl: this.getAttribute("server") ?? "",
        headers: this.headers,
        mode: this.getAttribute("mode") === "word" ? "word" : "continuous",
        interpret: this.hasAttribute("interpret"),
        context: () => this.getAttribute("context") ?? undefined,
      });
    if (kind === "fingerspell") return spelling();
    if (kind === "remote") return remote();
    // spelling in the page only exists for ASL; other languages go to the server whole
    if (kind === "auto") return lang === "ase" ? new CompositeRecognizer(spelling(), remote()) : remote();
    throw new Error(`Unknown engine "${kind}" (auto, fingerspell or remote).`);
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
    this.showReading(null);
    // an editor forgets its caret once focus leaves it for this element's button
    const target = this.target;
    this.caret?.stop();
    this.caret = target instanceof HTMLElement && target.isContentEditable ? rememberCaret(target) : null;
    if (!this.source && !this.camera) {
      this.camera = new HolisticCamera(this.cameraOptions);
      this.camera.video.setAttribute("part", "video");
      this.els.frame.prepend(this.camera.video);
    }
    if (this.camera) this.camera.video.hidden = this.source !== null;
    const camera: FrameSource = this.source ?? this.camera!;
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
      if (recognition.listening) this.setState("listening", "Nothing read — try again");
      this.dispatchEvent(new CustomEvent("nomatch"));
    });
    recognition.on("error", (error) => this.fail(error));
    recognition.on("end", () => {
      this.unsubscribeOverlay?.();
      this.unsubscribeOverlay = null;
      this.overlay?.clear();
      this.caret?.stop();
      this.caret = null;
      // an error stays on show, now with the controls of a camera that is off
      if (this.state === "error") this.setState("error", this.els.status.textContent ?? "");
      else this.setState("idle");
      this.dispatchEvent(new CustomEvent("end"));
    });
    await recognition.start();
  }

  /** Stop listening; an utterance in progress is still read and delivered. */
  stop(): void {
    this.recognition?.stop();
  }

  /** What the button does: start, stop, or — stopped already — give up on the last reading. */
  toggle(): void {
    if (!this.listening) void this.start();
    else if (this.recognition!.watching) this.stop();
    else this.recognition!.abort();
  }

  private onResult(result: SignRecognitionResult): void {
    const { transcript } = result;
    this.setCaption(transcript.text, !result.isFinal);
    if (result.isFinal) {
      const target = this.target;
      const inserted = target ? insertText(target, transcript.text, { range: this.caret?.range() }) : null;
      // offer the least certain token's other readings first
      const withAlternatives = transcript.tokens.map((t, i) => ({ t, i })).filter(({ t }) => t.alternatives?.length);
      const selected = withAlternatives.sort((a, b) => a.t.confidence - b.t.confidence)[0]?.i ?? 0;
      this.showReading({ transcript, tokens: transcript.tokens.map((t) => ({ ...t })), selected, inserted });
      if (this.recognition?.listening) this.setState("listening");
    }
    this.dispatchEvent(new CustomEvent<SignRecognitionResult>("result", { detail: result, bubbles: true, composed: true }));
  }

  /**
   * Take another reading for one token of the last result: `gloss` instead of what was read.
   * The text in the field is replaced (and, when the server wrote a sentence from the glosses,
   * the sentence is written again from the corrected ones).
   */
  async choose(tokenIndex: number, gloss: string): Promise<void> {
    const reading = this.reading;
    const token = reading?.tokens[tokenIndex];
    if (!reading || !token || token.gloss === gloss) return;
    const revision = ++this.corrections;
    const picked = token.alternatives?.find((a) => a.gloss === gloss);
    const others = [{ gloss: token.gloss, confidence: token.confidence }, ...(token.alternatives ?? []).filter((a) => a.gloss !== gloss)];
    reading.tokens[tokenIndex] = {
      ...token,
      gloss,
      confidence: picked?.confidence ?? token.confidence,
      alternatives: others,
      text: token.text === undefined ? undefined : gloss,
    };
    let text = transcriptText(reading.tokens);
    const transcript: Transcript = { language: reading.transcript.language, tokens: reading.tokens, text };
    if (reading.transcript.interpreted) {
      // the sentence was the server's; ask it again with the corrected glosses
      this.setState(this.listening ? "listening" : "idle", "Rewriting…");
      try {
        text = (await interpretGlosses(reading.tokens, transcript.language, {
          baseUrl: this.getAttribute("server") ?? "",
          headers: this.headers,
          context: this.getAttribute("context") ?? undefined,
        })).text;
        transcript.interpreted = true;
      } catch (e) {
        transcript.interpreted = false;
        transcript.interpretError = e instanceof Error ? e.message : String(e);
      }
      if (this.reading !== reading || this.corrections !== revision) return; // superseded meanwhile
      transcript.text = text;
    }
    reading.transcript = transcript;
    const replaced = reading.inserted ? reading.inserted.replace(text) : true;
    this.setCaption(text, false);
    this.showReading(reading);
    this.setState(this.listening ? "listening" : "idle", replaced ? undefined : "The field has changed — not replaced there");
    this.dispatchEvent(new CustomEvent<Transcript>("correct", { detail: transcript, bubbles: true, composed: true }));
  }

  /** Take the last reading out of the field again. */
  undo(): void {
    const reading = this.reading;
    if (!reading) return;
    const removed = reading.inserted ? reading.inserted.undo() : true;
    this.setCaption("", false);
    this.showReading(null);
    this.setState(this.listening ? "listening" : "idle", removed ? undefined : "The field has changed — remove it there");
    this.dispatchEvent(new CustomEvent<Transcript>("undo", { detail: reading.transcript, bubbles: true, composed: true }));
  }

  /** The correction strip: the tokens read (when more than one) and the selected token's other readings. */
  private showReading(reading: Reading | null): void {
    if (this.reading !== reading) this.reading?.inserted?.release();
    this.reading = reading;
    const { fix, tokens, alts } = this.els;
    fix.hidden = reading === null;
    tokens.replaceChildren();
    alts.replaceChildren();
    if (!reading) return;
    const chip = (label: string, title: string, onClick: () => void, extra = "") => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `chip ${extra}`.trim();
      b.textContent = label;
      b.title = title;
      b.addEventListener("click", onClick);
      return b;
    };
    tokens.hidden = reading.tokens.length < 2;
    reading.tokens.forEach((t, i) => {
      const b = chip(t.gloss, t.alternatives?.length ? "Show other readings of this sign" : "No other readings", () => {
        reading.selected = i;
        this.showReading(reading);
      });
      b.setAttribute("aria-pressed", String(i === reading.selected));
      tokens.append(b);
    });
    const selected = reading.tokens[reading.selected];
    const options = selected?.alternatives?.slice(0, 5) ?? [];
    if (options.length) {
      const label = document.createElement("span");
      label.className = "label";
      label.textContent = "Or:";
      alts.append(label);
    }
    for (const a of options) {
      const b = chip(a.gloss, `Replace "${selected!.gloss}" with "${a.gloss}"`, () => void this.choose(reading.selected, a.gloss), "alt");
      b.setAttribute("aria-label", `Replace ${selected!.gloss} with ${a.gloss}`);
      alts.append(b);
    }
  }

  private fail(e: unknown): void {
    const error = e instanceof Error ? e : new Error(String(e));
    const message =
      error.name === "NotAllowedError"
        ? "Camera permission was denied. Allow the camera for this page and try again."
        : error.name === "NotFoundError"
          ? "No camera was found."
          : error.name === "NotReadableError"
            ? "The camera is in use by another application."
            : error.message;
    this.setState("error", message);
    this.dispatchEvent(new CustomEvent<Error>("error", { detail: error }));
  }

  private setCaption(text: string, interim: boolean): void {
    this.els.caption.textContent = text;
    this.els.caption.classList.toggle("interim", interim);
  }

  private setState(state: InputState, message?: string): void {
    this.state = state;
    // one failed reading does not end a continuous session: the camera is still on
    const on = state === "error" ? this.listening : state !== "idle";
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
  /** sent with every request to the server, e.g. an `authorization` it asks for */
  headers: Record<string, string> = {};

  private synthesis: SignSynthesis | null = null;
  private synthesisKey = "";
  private synthesisEngine: SynthesisEngine | null = null;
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

  attributeChangedCallback(name: string, old: string | null, value: string | null): void {
    if (name === "text") {
      if (this.isConnected && value) this.speak(value);
    } else if (old !== value) {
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
    if (kind === "remote") return new RemoteSynthesizer([this.lang], { baseUrl: this.getAttribute("server") ?? "", headers: this.headers });
    throw new Error(`Unknown engine "${kind}" (fingerspell or remote).`);
  }

  private ensure(): SignSynthesis {
    const key = `${this.lang}|${this.getAttribute("engine")}|${this.getAttribute("server")}|${JSON.stringify(this.headers)}`;
    // one synthesis (and so one queue) for as long as the language and engine stay the same
    if (!this.synthesis || key !== this.synthesisKey || this.engine !== this.synthesisEngine) {
      this.synthesis?.cancel();
      this.synthesis = new SignSynthesis({ engine: this.buildEngine(), renderer: new SkeletonRenderer(this.canvas) });
      this.synthesisKey = key;
      this.synthesisEngine = this.engine;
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

  get paused(): boolean {
    return this.synthesis?.paused ?? false;
  }

  /** Hold the current frame until `resume()`. */
  pause(): void {
    this.synthesis?.pause();
  }

  resume(): void {
    this.synthesis?.resume();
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
