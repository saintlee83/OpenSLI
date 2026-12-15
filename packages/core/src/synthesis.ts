import type { SynthesisEngine } from "./engine.js";
import type { ClipToken, SignClip, SignFrame, SignLanguage } from "./types.js";

/** Draws frames. The web package has a canvas skeleton renderer; an avatar would be another. */
export interface SignRenderer {
  /** called once per clip before its first frame */
  prepare?(clip: SignClip): void;
  render(frame: SignFrame, clip: SignClip): void;
  clear?(): void;
}

/** What drives playback. The default uses requestAnimationFrame; tests pass a manual one. */
export interface Ticker {
  /** call `fn(nowMs)` repeatedly until the returned function is called */
  start(fn: (nowMs: number) => void): () => void;
}

export const animationFrameTicker: Ticker = {
  start(fn) {
    let id = 0;
    let live = true;
    const loop = (now: number) => {
      if (!live) return;
      fn(now);
      id = requestAnimationFrame(loop);
    };
    id = requestAnimationFrame(loop);
    return () => {
      live = false;
      cancelAnimationFrame(id);
    };
  },
};

export class SignUtterance {
  lang: SignLanguage;
  /** playback speed, 1 = as synthesized */
  rate = 1;
  /** glosses already in signing order; when set, `text` is only a caption */
  glosses?: string[];
  onstart?: () => void;
  /** a new token (sign or fingerspelled word) begins */
  onboundary?: (token: ClipToken, index: number) => void;
  onend?: () => void;
  onerror?: (error: Error) => void;

  constructor(
    public text: string,
    options: { lang: SignLanguage; rate?: number; glosses?: string[] },
  ) {
    this.lang = options.lang;
    if (options.rate) this.rate = options.rate;
    this.glosses = options.glosses;
  }
}

export interface SignSynthesisOptions {
  engine: SynthesisEngine;
  renderer: SignRenderer;
  ticker?: Ticker;
}

/**
 * Sign output, shaped like the Web Speech API's speechSynthesis: `speak(utterance)` queues it,
 * utterances play one after another, and `cancel()` empties the queue.
 */
export class SignSynthesis {
  private queue: SignUtterance[] = [];
  private current: { utterance: SignUtterance; stop: (() => void) | null; abort: AbortController } | null = null;
  private isPaused = false;
  private pauseBegan: number | null = null;
  private resumeShift = 0;
  private readonly ticker: Ticker;

  constructor(private readonly options: SignSynthesisOptions) {
    this.ticker = options.ticker ?? animationFrameTicker;
  }

  get speaking(): boolean {
    return this.current !== null;
  }
  get pending(): boolean {
    return this.queue.length > 0;
  }
  get paused(): boolean {
    return this.isPaused;
  }

  speak(utterance: SignUtterance): void {
    this.queue.push(utterance);
    if (!this.current) void this.next();
  }

  cancel(): void {
    this.queue = [];
    const cur = this.current;
    this.current = null;
    this.isPaused = false;
    if (cur) {
      cur.abort.abort();
      cur.stop?.();
      cur.utterance.onend?.();
    }
    this.options.renderer.clear?.();
  }

  pause(): void {
    if (this.current) this.isPaused = true;
  }
  resume(): void {
    this.isPaused = false;
  }

  private async next(): Promise<void> {
    const utterance = this.queue.shift();
    if (!utterance) return;
    const cur = { utterance, stop: null as (() => void) | null, abort: new AbortController() };
    this.current = cur;
    let clip: SignClip;
    try {
      clip = await this.options.engine.synthesize({
        language: utterance.lang,
        text: utterance.glosses ? undefined : utterance.text,
        glosses: utterance.glosses,
        signal: cur.abort.signal,
      });
    } catch (e) {
      if (this.current !== cur) return; // cancelled while synthesizing
      this.current = null;
      utterance.onerror?.(e instanceof Error ? e : new Error(String(e)));
      if (!this.current) void this.next(); // the callback may have started the next one already
      return;
    }
    if (this.current !== cur) return;
    this.play(cur, clip);
  }

  private play(cur: NonNullable<SignSynthesis["current"]>, clip: SignClip): void {
    const { renderer } = this.options;
    const { utterance } = cur;
    const finish = () => {
      cur.stop?.();
      if (this.current !== cur) return;
      this.current = null;
      utterance.onend?.();
      if (!this.current) void this.next(); // the callback may have started the next one already
    };
    utterance.onstart?.();
    if (this.current !== cur) return; // the start callback cancelled it
    if (clip.frames.length === 0) return finish();
    renderer.prepare?.(clip);
    let t0: number | null = null;
    let tokenIndex = -1;
    this.resumeShift = 0;
    this.pauseBegan = null;
    cur.stop = this.ticker.start((now) => {
      if (this.current !== cur) return;
      if (this.isPaused) {
        this.pauseBegan ??= now;
        return;
      }
      if (this.pauseBegan !== null) {
        // the clip's clock does not run while paused; a pause before the first frame cost nothing
        if (t0 !== null) this.resumeShift += now - this.pauseBegan;
        this.pauseBegan = null;
      }
      t0 ??= now;
      const elapsed = (now - t0 - this.resumeShift) * utterance.rate;
      const i = Math.floor((elapsed / 1000) * clip.fps);
      if (i >= clip.frames.length) return finish();
      renderer.render(clip.frames[i]!, clip);
      const ti = clip.tokens.findIndex((t) => i >= t.startFrame && i < t.endFrame);
      if (ti >= 0 && ti !== tokenIndex) {
        // a late frame can jump over a whole token: report each one passed, in order
        for (let k = ti > tokenIndex ? tokenIndex + 1 : ti; k <= ti && this.current === cur; k++) {
          utterance.onboundary?.(clip.tokens[k]!, k);
        }
        tokenIndex = ti;
      }
    });
  }
}
