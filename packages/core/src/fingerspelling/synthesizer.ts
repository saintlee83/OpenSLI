import type { EngineInfo, SynthesisEngine, SynthesisRequest } from "../engine.js";
import type { ClipToken, SignClip, SignFrame } from "../types.js";
import { ASE_MOTION, ASE_SPELLING, ASE_TURN } from "./ase.js";
import { type Handshape, type Orientation, type Vec3, blendHandshapes, handLandmarks } from "./hand.js";

export interface FingerspellSynthesisOptions {
  fps: number;
  /** how long each letter is held, and how long the hand takes to change to the next */
  holdMs: number;
  transitionMs: number;
  /** time a traced letter (J, Z) takes to draw */
  traceMs: number;
  /** pause between words */
  wordGapMs: number;
  /** a doubled letter slides this far (palm lengths) toward the signer's dominant side */
  doubleSlide: number;
}

export const DEFAULT_FINGERSPELL_SYNTHESIS: FingerspellSynthesisOptions = {
  fps: 30,
  holdMs: 330,
  transitionMs: 170,
  traceMs: 600,
  wordGapMs: 350,
  doubleSlide: 0.45,
};

/** where the hand is held in the square output frame, and how big a palm is */
const HOME: [number, number] = [0.5, 0.62];
const PALM = 0.16;

const ease = (t: number) => t * t * (3 - 2 * t);

function toFrame(shape: Handshape, offset: [number, number], t: number): SignFrame {
  const pts = handLandmarks(shape);
  // model space (x right, y up, z toward the viewer) → image space (y down, z toward the camera negative)
  const rightHand = pts.map((p: Vec3) => [
    round(HOME[0] + (p[0] + offset[0]) * PALM),
    round(HOME[1] - (p[1] + offset[1]) * PALM),
    round(-p[2] * PALM),
  ]);
  return { t, rightHand };
}
const round = (v: number) => Math.round(v * 1e4) / 1e4;

function along(path: [number, number][], t: number): [number, number] {
  const x = t * (path.length - 1);
  const i = Math.min(Math.floor(x), path.length - 2);
  const f = x - i;
  const a = path[i]!;
  const b = path[i + 1]!;
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
}

/** `shape` turned a fraction `f` of the way through `turn` (a traced letter drawn by the wrist). */
function turned(shape: Handshape, turn: Orientation, f: number): Handshape {
  const o = shape.orientation ?? [0, 0, 0];
  return { ...shape, orientation: [o[0] + turn[0] * f, o[1] + turn[1] * f, o[2] + turn[2] * f] };
}

export interface SynthesisAlphabet {
  shapes: Record<string, Handshape>;
  /** path of the hand for traced letters, in palm lengths */
  motion: Record<string, [number, number][]>;
  /** how far the hand turns over a traced letter's stroke */
  turn?: Record<string, Orientation>;
}

/**
 * Text → fingerspelling as frames of the parametric hand. Every frame is generated: the letters
 * are handshapes from the alphabet table and the hand moves between them joint angle by joint
 * angle. No recorded motion is played back, so the output is redistributable — and synthetic.
 */
export class FingerspellSynthesizer implements SynthesisEngine {
  readonly info: EngineInfo = {
    id: "opensli/fingerspell-ase",
    languages: ["ase"],
    kinds: ["fingerspell"],
    latency: "utterance",
    needs: [],
  };
  readonly options: FingerspellSynthesisOptions;

  constructor(
    options: Partial<FingerspellSynthesisOptions> = {},
    private readonly alphabet: SynthesisAlphabet = { shapes: ASE_SPELLING, motion: ASE_MOTION, turn: ASE_TURN },
  ) {
    this.options = { ...DEFAULT_FINGERSPELL_SYNTHESIS, ...options };
  }

  async synthesize(request: SynthesisRequest): Promise<SignClip> {
    const o = this.options;
    // 15:30 and 12.50 are two numbers each: run together they would read as another one
    const source = request.glosses ?? (request.text ?? "").split(/\s+|(?<=\d)[^\w\s]+(?=\d)/);
    const words = source
      .map((w) => [...w.toUpperCase()].filter((ch) => ch in this.alphabet.shapes))
      .filter((w) => w.length > 0);
    const frames: SignFrame[] = [];
    const tokens: ClipToken[] = [];
    const dt = 1000 / o.fps;
    const steps = (ms: number) => Math.max(1, Math.round(ms / dt));
    const push = (shape: Handshape, offset: [number, number]) => frames.push(toFrame(shape, offset, round(frames.length * dt)));

    const state: { prev: { shape: Handshape; offset: [number, number] } | null } = { prev: null };
    for (const word of words) {
      const startFrame = frames.length;
      let slide = 0;
      word.forEach((letter, i) => {
        const shape = this.alphabet.shapes[letter]!;
        // doubled letters are shown by sliding the hand outward — toward the signer's dominant side,
        // which for this right hand is the viewer's left — rather than re-forming it
        slide = i > 0 && word[i - 1] === letter ? slide - o.doubleSlide : 0;
        const offset: [number, number] = [slide, 0];
        if (state.prev) {
          const from = state.prev;
          const n = steps(o.transitionMs);
          for (let k = 1; k <= n; k++) {
            const f = ease(k / (n + 1));
            push(blendHandshapes(from.shape, shape, f), [
              from.offset[0] + (offset[0] - from.offset[0]) * f,
              from.offset[1] + (offset[1] - from.offset[1]) * f,
            ]);
          }
        }
        const path = this.alphabet.motion[letter];
        if (path) {
          const n = steps(o.traceMs);
          const turn = this.alphabet.turn?.[letter];
          let end = offset;
          let last = shape;
          // show the handshape before it moves, as a signer does
          for (let k = 0; k < steps(o.holdMs * 0.5); k++) push(shape, offset);
          for (let k = 0; k <= n; k++) {
            const f = ease(k / n);
            const p = along(path, f);
            end = [offset[0] + p[0], offset[1] + p[1]];
            last = turn ? turned(shape, turn, f) : shape;
            push(last, end);
          }
          state.prev = { shape: last, offset: end };
        } else {
          for (let k = 0; k < steps(o.holdMs); k++) push(shape, offset);
          state.prev = { shape, offset };
        }
      });
      const text = word.join("");
      tokens.push({ gloss: text, text, kind: "fingerspell", confidence: 1, startFrame, endFrame: frames.length });
      // hold the last letter through the gap between words
      const last = state.prev;
      if (last) for (let k = 0; k < steps(o.wordGapMs); k++) push(last.shape, last.offset);
    }
    return { language: request.language, fps: o.fps, frames, aspect: 1, tokens };
  }
}
