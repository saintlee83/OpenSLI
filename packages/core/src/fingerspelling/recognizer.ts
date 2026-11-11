import type { EngineInfo, RecognitionEngine, RecognitionSession, SessionOptions } from "../engine.js";
import type { Landmark, SignFrame, SignToken, Transcript } from "../types.js";
import { ASE_ALPHABET, ASE_MOVING, ASE_STILL } from "./ase.js";
import { HandshapeClassifier, type MatchOptions } from "./classify.js";
import type { Handshape } from "./hand.js";

export interface FingerspellOptions {
  /** a handshape must be seen this long to count as a letter */
  holdMs: number;
  /** a hand further than this from every handshape (see shapeDistance) is not a letter */
  maxDistance: number;
  /** a letter held at least this long, after a pause, repeats (the second L of HELLO) */
  repeatAfterMs: number;
  /** hand travel, in palm lengths, above which a held handshape counts as traced (J, Z) */
  travelThreshold: number;
  /** a held letter slid this far sideways (palm lengths) and held again is a doubled letter */
  doubleSlide: number;
  /** which hand to read; `auto` takes whichever is raised higher */
  hand: "left" | "right" | "auto";
  match: Partial<MatchOptions>;
}

export const DEFAULT_FINGERSPELL: FingerspellOptions = {
  holdMs: 220,
  maxDistance: 0.15,
  repeatAfterMs: 900,
  travelThreshold: 0.9,
  doubleSlide: 0.3,
  hand: "auto",
  match: {},
};

interface Run {
  label: string;
  startMs: number;
  endMs: number;
  confidence: number;
  frames: number;
  /** wrist path length in palm lengths */
  travel: number;
  last: [number, number];
  emitted: boolean;
  /** where the hand was when the letter was last counted, and where / since when it has rested */
  anchor: [number, number];
  rest: [number, number];
  restSince: number;
}

/**
 * Fingerspelling read in the page, frame by frame, with no model download: each frame's hand is
 * matched against the alphabet's handshapes, and a handshape that holds becomes a letter.
 * Streaming — letters are reported as they settle.
 */
export class FingerspellRecognizer implements RecognitionEngine {
  readonly info: EngineInfo = {
    id: "opensli/fingerspell-ase",
    languages: ["ase"],
    kinds: ["fingerspell"],
    latency: "streaming",
    needs: ["hands"],
  };
  readonly options: FingerspellOptions;
  private readonly classifier: HandshapeClassifier;

  constructor(
    options: Partial<FingerspellOptions> = {},
    private readonly alphabet: {
      shapes: Record<string, Handshape>;
      moving: Record<string, string>;
      still: Record<string, string>;
    } = { shapes: ASE_ALPHABET, moving: ASE_MOVING, still: ASE_STILL },
  ) {
    this.options = { ...DEFAULT_FINGERSPELL, ...options };
    // traced letters share a handshape with a static one; match shapes once, decide by movement
    const shapes = Object.fromEntries(Object.entries(alphabet.shapes).filter(([l]) => !(l in alphabet.still) || l === "Z"));
    this.classifier = new HandshapeClassifier(shapes, this.options.match);
  }

  open(session: SessionOptions): RecognitionSession {
    const o = this.options;
    const aspect = session.width / session.height || 1;
    const letters: SignToken[] = [];
    let run: Run | null = null;
    let t0: number | null = null;
    let lastEmitEnd = -Infinity;
    let cancelled = false;

    const letterOf = (r: Run): string => {
      const moved = r.travel >= o.travelThreshold;
      if (moved) return this.alphabet.moving[r.label] ?? r.label;
      return this.alphabet.still[r.label] ?? r.label;
    };
    const emit = (r: Run, doubled = false) => {
      const gloss = letterOf(r);
      const prev = letters[letters.length - 1];
      // the same letter again counts only after a clear pause, a slide, or another handshape in between
      if (!doubled && prev && prev.gloss === gloss && r.startMs - lastEmitEnd < o.repeatAfterMs) {
        prev.endMs = r.endMs;
        lastEmitEnd = r.endMs;
        return;
      }
      letters.push({ gloss, kind: "fingerspell", confidence: r.confidence / r.frames, startMs: r.startMs, endMs: r.endMs });
      lastEmitEnd = r.endMs;
      session.onPartial?.(letters.map((l) => ({ ...l })));
    };
    const close = () => {
      if (run && !run.emitted && run.endMs - run.startMs >= o.holdMs) emit(run);
      else if (run?.emitted) {
        // a traced letter is only known once the hand has finished moving
        const last = letters[letters.length - 1];
        const gloss = letterOf(run);
        if (last && last.gloss !== gloss) {
          last.gloss = gloss;
          session.onPartial?.(letters.map((l) => ({ ...l })));
        }
        lastEmitEnd = run.endMs;
      }
      run = null;
    };

    const pickHand = (frame: SignFrame): { hand: Landmark[]; isLeft: boolean } | null => {
      const { leftHand: l, rightHand: r } = frame;
      if (o.hand === "left") return l ? { hand: l, isLeft: true } : null;
      if (o.hand === "right") return r ? { hand: r, isLeft: false } : null;
      if (l && r) return l[0]![1]! < r[0]![1]! ? { hand: l, isLeft: true } : { hand: r, isLeft: false };
      if (r) return { hand: r, isLeft: false };
      if (l) return { hand: l, isLeft: true };
      return null;
    };

    return {
      push: (frame) => {
        if (cancelled) return;
        t0 ??= frame.t;
        const t = frame.t - t0;
        const picked = pickHand(frame);
        const matches = picked ? this.classifier.classify(picked.hand, aspect, picked.isLeft) : null;
        const top = matches?.[0];
        if (!picked || !top || top.distance > o.maxDistance) {
          // one unsure frame inside a hold does not break it; a real gap does
          if (run && t - run.endMs > 120) close();
          return;
        }
        const wrist = picked.hand[0]!;
        const mid = picked.hand[9]!;
        const palm = Math.hypot((mid[0]! - wrist[0]!) * aspect, mid[1]! - wrist[1]!) || 1;
        const here: [number, number] = [wrist[0]! * aspect, wrist[1]!];
        if (run && run.label === top.label) {
          run.travel += Math.hypot(here[0] - run.last[0], here[1] - run.last[1]) / palm;
          run.last = here;
          run.endMs = t;
          run.confidence += top.confidence;
          run.frames++;
          if (Math.hypot(here[0] - run.rest[0], here[1] - run.rest[1]) / palm > 0.12) {
            run.rest = here;
            run.restSince = t;
          }
          if (!run.emitted && run.endMs - run.startMs >= o.holdMs) {
            emit(run);
            run.emitted = true;
            run.anchor = here;
          } else if (
            run.emitted &&
            !(run.label in this.alphabet.moving) &&
            Math.abs(here[0] - run.anchor[0]) / palm >= o.doubleSlide &&
            t - run.restSince >= o.holdMs * 0.6
          ) {
            emit(run, true);
            run.anchor = here;
          }
        } else {
          close();
          run = { label: top.label, startMs: t, endMs: t, confidence: top.confidence, frames: 1, travel: 0, last: here, emitted: false, anchor: here, rest: here, restSince: t };
        }
      },
      finish: async (): Promise<Transcript> => {
        close();
        const text = letters.map((l) => l.gloss).join("");
        const tokens: SignToken[] = text
          ? [
              {
                gloss: text,
                kind: "fingerspell",
                confidence: letters.reduce((a, l) => a + l.confidence, 0) / letters.length,
                startMs: letters[0]!.startMs,
                endMs: letters[letters.length - 1]!.endMs,
                text,
              },
            ]
          : [];
        return { language: session.language, tokens, text };
      },
      cancel: () => {
        cancelled = true;
      },
    };
  }
}
