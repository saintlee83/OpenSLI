import { Endpointer, type EndpointerOptions } from "./endpointer.js";
import type { RecognitionEngine, RecognitionSession } from "./engine.js";
import type { SignFrame, SignLanguage, SignToken, Transcript } from "./types.js";
import { transcriptText } from "./types.js";

/**
 * Anything that produces frames: a camera running a landmark model, a recording, a test.
 * `start` resolves once frames can flow; `subscribe` returns its own unsubscribe. A source that
 * stops by itself (the camera was unplugged) says so once through `onError`.
 */
export interface FrameSource {
  readonly width: number;
  readonly height: number;
  start(): Promise<void>;
  stop(): void;
  subscribe(listener: (frame: SignFrame) => void, onError?: (error: Error) => void): () => void;
}

export interface SignRecognitionResult {
  /** false while the signer is still signing and the reading may change */
  isFinal: boolean;
  transcript: Transcript;
}

export interface SignRecognitionEvents {
  /** frames are flowing and the recognizer is waiting for signing */
  start: undefined;
  /** the signer raised their hands and began an utterance */
  signstart: undefined;
  /** the signer stopped; the utterance is being read */
  signend: undefined;
  result: SignRecognitionResult;
  /** an utterance ended without anything being read */
  nomatch: undefined;
  error: Error;
  /** recognition is over; `start()` may be called again */
  end: undefined;
}

export interface SignRecognitionOptions {
  source: FrameSource;
  engine: RecognitionEngine;
  lang: SignLanguage;
  /** keep listening for further utterances after one ends (default false) */
  continuous?: boolean;
  /** deliver non-final results while signing, when the engine streams (default true) */
  interimResults?: boolean;
  endpointer?: Partial<EndpointerOptions>;
  /** frames kept from before the utterance started and passed to the engine, in ms (default 500) */
  preRollMs?: number;
  /** an utterance is cut and read at this length, in ms (default 30000) */
  maxUtteranceMs?: number;
}

type Listener<T> = (payload: T) => void;

/**
 * Sign input, shaped like the Web Speech API's SpeechRecognition: `start()`, then `result`
 * events with interim and final transcripts, then `end`. It owns the turn-taking — finding where
 * an utterance starts and ends in the frame stream — and leaves the reading to its engine.
 */
export class SignRecognition {
  readonly options: Required<Omit<SignRecognitionOptions, "endpointer">> & { endpointer: Partial<EndpointerOptions> };
  private listeners = new Map<keyof SignRecognitionEvents, Set<Listener<never>>>();
  private endpointer: Endpointer;
  private unsubscribe: (() => void) | null = null;
  private session: RecognitionSession | null = null;
  private preRoll: SignFrame[] = [];
  private utteranceStart = 0;
  private running = false;
  private pending = 0;
  /** counts start() calls, so a reading that outlives an abort is not delivered into the next run */
  private generation = 0;
  private abortController: AbortController | null = null;
  /** finished utterances are delivered in the order they were signed, not the order they are read */
  private delivery: Promise<void> = Promise.resolve();

  constructor(options: SignRecognitionOptions) {
    this.options = {
      continuous: false,
      interimResults: true,
      endpointer: {},
      preRollMs: 500,
      maxUtteranceMs: 30000,
      ...options,
    };
    this.endpointer = new Endpointer(this.options.endpointer);
  }

  get listening(): boolean {
    return this.running;
  }

  /** frames are being watched; false while `listening` only for an utterance that is still being read */
  get watching(): boolean {
    return this.unsubscribe !== null;
  }

  on<K extends keyof SignRecognitionEvents>(type: K, listener: Listener<SignRecognitionEvents[K]>): () => void {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    set.add(listener as Listener<never>);
    return () => set.delete(listener as Listener<never>);
  }

  private emit<K extends keyof SignRecognitionEvents>(type: K, payload?: SignRecognitionEvents[K]): void {
    for (const l of this.listeners.get(type) ?? []) (l as Listener<SignRecognitionEvents[K] | undefined>)(payload);
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const generation = ++this.generation;
    this.pending = 0;
    this.delivery = Promise.resolve();
    this.abortController = new AbortController();
    const { source } = this.options;
    try {
      await source.start();
    } catch (e) {
      if (this.generation !== generation) return; // a later start() owns the session now
      this.running = false;
      this.emit("error", toError(e));
      this.emit("end");
      return;
    }
    if (!this.running || this.generation !== generation) return; // stopped (or restarted) while the camera was starting
    this.endpointer.setAspect(source.width / source.height);
    this.endpointer.reset();
    this.preRoll = [];
    this.unsubscribe = source.subscribe(
      (frame) => this.onFrame(frame),
      (error) => {
        this.emit("error", error);
        this.abort();
      },
    );
    this.emit("start");
  }

  /** Stop listening; an utterance in progress is read and delivered before `end`. */
  stop(): void {
    if (!this.running) return;
    this.detach();
    if (this.session) this.finishUtterance();
    else this.maybeEnd();
  }

  /** Stop listening and drop anything in progress. */
  abort(): void {
    if (!this.running) return;
    this.detach();
    this.abortController?.abort();
    this.session?.cancel();
    this.session = null;
    this.pending = 0;
    this.maybeEnd();
  }

  private detach(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.options.source.stop();
  }

  private maybeEnd(): void {
    if (this.unsubscribe === null && this.session === null && this.pending === 0 && this.running) {
      this.running = false;
      this.emit("end");
    }
  }

  private onFrame(frame: SignFrame): void {
    const o = this.options;
    // the engine sees the frame first: a letter it is reading keeps the utterance open
    this.session?.push(frame);
    const event = this.endpointer.feed(frame, this.session?.active?.() ?? false);
    if (!this.session) {
      this.preRoll.push(frame);
      while (this.preRoll.length > 1 && frame.t - this.preRoll[0]!.t > o.preRollMs) this.preRoll.shift();
      if (event !== "start") return;
      this.utteranceStart = frame.t;
      this.session = o.engine.open({
        language: o.lang,
        width: o.source.width,
        height: o.source.height,
        signal: this.abortController?.signal,
        onPartial: o.interimResults ? (tokens) => this.deliver(tokens, false) : undefined,
      });
      for (const f of this.preRoll) this.session.push(f);
      this.preRoll = [];
      this.emit("signstart");
      return;
    }
    if (event === "end" || frame.t - this.utteranceStart >= o.maxUtteranceMs) {
      if (!o.continuous) this.detach();
      this.finishUtterance();
    }
  }

  private deliver(tokens: SignToken[], isFinal: boolean, transcript?: Transcript): void {
    this.emit("result", {
      isFinal,
      transcript: transcript ?? { language: this.options.lang, tokens, text: transcriptText(tokens) },
    });
  }

  private finishUtterance(): void {
    const session = this.session;
    if (!session) return;
    this.session = null;
    this.endpointer.reset();
    this.pending++;
    this.emit("signend");
    const generation = this.generation;
    const current = () => this.running && this.generation === generation;
    const reading = session.finish().then(
      (transcript) => () => {
        if (!current()) return;
        if (transcript.tokens.length === 0) this.emit("nomatch");
        else this.deliver(transcript.tokens, true, transcript);
      },
      (e: unknown) => () => {
        if (current() && !this.abortController?.signal.aborted) this.emit("error", toError(e));
      },
    );
    this.delivery = this.delivery
      .then(() => reading)
      .then((report) => report())
      .catch((e) => {
        if (current()) this.emit("error", toError(e)); // a throwing listener must not stall later results
      })
      .finally(() => {
        if (this.generation !== generation) return;
        this.pending = Math.max(0, this.pending - 1);
        this.maybeEnd();
      });
  }
}

function toError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}
