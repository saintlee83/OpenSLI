import type { EngineInfo, RecognitionEngine, RecognitionSession, SessionOptions } from "../engine.js";
import type { Landmark, SignFrame, SignToken, TokenAlternative, Transcript } from "../types.js";
import { ASE_ALPHABET, ASE_MOVING, ASE_STILL, ASE_TRACED_BY } from "./ase.js";
import { type HandDescriptor, HandshapeClassifier, type MatchOptions, angleBetween, cameraHandToViewer, describeHand } from "./classify.js";
import type { Handshape, Vec3 } from "./hand.js";

export interface FingerspellOptions {
  /** a handshape must lead this long to count as a letter */
  holdMs: number;
  /** a hand further than this from every handshape (see HandshapeClassifier) is not a letter */
  maxDistance: number;
  /** time constant of the per-letter evidence; smooths the frame-to-frame flicker between look-alike letters */
  smoothMs: number;
  /** the same letter again within this time of the last one is the same letter, unless the hand slid */
  repeatAfterMs: number;
  /** degrees the palm must turn over, after a handshape was held, for a letter drawn by the wrist (J) */
  twistThreshold: number;
  /** how far sideways, in palm lengths, the hand must sweep while a handshape is held for a traced letter (Z) */
  travelThreshold: number;
  /** a held letter slid this far sideways (palm lengths) and held again is a doubled letter */
  doubleSlide: number;
  /** above this wrist speed (palm lengths per second) the hand is moving, not spelling */
  maxSpeed: number;
  /** which hand to read; `auto` takes whichever is raised higher */
  hand: "left" | "right" | "auto";
  match: Partial<MatchOptions>;
}

export const DEFAULT_FINGERSPELL: FingerspellOptions = {
  holdMs: 200,
  maxDistance: 0.18,
  smoothMs: 90,
  repeatAfterMs: 900,
  twistThreshold: 70,
  travelThreshold: 1.5,
  doubleSlide: 0.3,
  maxSpeed: 3,
  hand: "auto",
  match: {},
};

/** A fingerspelling session also says how much of what it saw was spelling (see CompositeRecognizer). */
export interface FingerspellSession extends RecognitionSession {
  /** share (0..1) of the time a hand was in view that it was holding letters */
  readonly spellingShare: number;
  /** the letters read so far */
  readonly letters: string;
  active(): boolean;
}

export interface FingerspellAlphabet {
  shapes: Record<string, Handshape>;
  /** the traced letter a handshape reads as when it moves, and the held letter a traced one reads as when it does not */
  moving: Record<string, string>;
  still: Record<string, string>;
  /** what counts as movement for each traced letter: the wrist turning the hand over, or the hand sweeping sideways */
  tracedBy: Record<string, "twist" | "travel">;
}

export const ASE_FINGERSPELLING: FingerspellAlphabet = {
  shapes: ASE_ALPHABET,
  moving: ASE_MOVING,
  still: ASE_STILL,
  tracedBy: ASE_TRACED_BY,
};

interface Run {
  label: string;
  startMs: number;
  endMs: number;
  /** summed confidence per candidate label while this run led */
  evidence: Map<string, number>;
  /** sideways distance the wrist has covered, in palm lengths, and where (frame units) the count last advanced */
  sweep: number;
  sweepFrom: number;
  /** the wrist turned the hand over while this handshape was held */
  twisted: boolean;
  /** index into `letters` once emitted */
  emitted: number | null;
  /** where the hand was (frame units) when the letter was last counted, and where / since when it has rested */
  anchor: number;
  rest: [number, number];
  restSince: number;
}

interface Letter {
  gloss: string;
  startMs: number;
  endMs: number;
  confidence: number;
  alternatives: TokenAlternative[];
}

/**
 * The hand in one frame. Positions stay in frame units and only differences between them are
 * divided by the palm length: the size estimate jitters, and dividing a position by it would
 * turn that jitter into movement.
 */
interface Hand {
  described: HandDescriptor;
  /** wrist position in frame units (x mirrored for a left hand, y down) */
  raw: [number, number];
  /** palm length in frame units */
  size: number;
}

/** A handshape that becomes its traced twin if the wrist now turns the hand over. */
interface TwistWatch {
  run: Run;
  gloss: string;
  normal0: Vec3;
  axis0: Vec3;
  raw0: [number, number];
  size0: number;
  /** when the handshape was last seen held, and how long the turned-over pose has lasted */
  seen: number;
  turnedMs: number;
}

/** a hold survives this long without a readable frame */
const GAP_MS = 130;
/** smoothed evidence a handshape needs before it can lead */
const MIN_SCORE = 0.35;
/** a handshape held longer than this no longer counts as "still spelling" */
const MAX_HOLD_MS = 3000;
/**
 * A wrist-drawn letter, as measured on signers' J: within TWIST_GRACE_MS of the handshape the
 * palm turns over (twistThreshold) about the hand's own axis — the axis itself tips less than
 * TWIST_MAX_TIP degrees, which is what tells it from the hand dropping to rest — while the wrist
 * dips by TWIST_DIP palm lengths, and stays so for TWIST_SETTLE_MS.
 */
const TWIST_GRACE_MS = 800;
const TWIST_MAX_TIP = 75;
const TWIST_DIP: [number, number] = [0.3, 4.5];
const TWIST_SETTLE_MS = 90;
/** the handshape must have led at least this long before the turn */
const TWIST_MIN_SHAPE_MS = 60;
/** the first moments of a handshape, while the hand is still arriving */
const TWIST_REFERENCE_MS = 100;
/** after a wrist-drawn letter the hand rests turned over; nothing is read until it has turned back this far (degrees) */
const TURN_BACK = 35;
/** sideways movement smaller than this (palm lengths) is jitter, not part of a sweep */
const SWEEP_STEP = 0.1;

/**
 * Fingerspelling read in the page, frame by frame, with no model download: each frame's hand is
 * matched against the alphabet's handshapes, the evidence is smoothed over a few frames, and a
 * handshape that leads for `holdMs` becomes a letter. Streaming — letters are reported as they
 * settle. One utterance is one fingerspelled word.
 *
 * It expects letters formed one at a time and held briefly, as people spell to someone who has
 * to get it right; fluent, run-together fingerspelling is beyond a handshape matcher.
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
    private readonly alphabet: FingerspellAlphabet = ASE_FINGERSPELLING,
  ) {
    this.options = { ...DEFAULT_FINGERSPELL, ...options };
    // a traced letter with the very handshape of a held one (J and I) is decided by movement, not matched
    const same = (a: string, b: string | undefined) => b !== undefined && JSON.stringify(alphabet.shapes[a]) === JSON.stringify(alphabet.shapes[b]);
    const shapes = Object.fromEntries(Object.entries(alphabet.shapes).filter(([l]) => !same(l, alphabet.still[l])));
    this.classifier = new HandshapeClassifier(shapes, this.options.match);
  }

  open(session: SessionOptions): FingerspellSession {
    const o = this.options;
    const { moving, still, tracedBy } = this.alphabet;
    const aspect = session.width / session.height || 1;
    const letters: Letter[] = [];
    const scores = new Map<string, number>();
    let run: Run | null = null;
    let watch: TwistWatch | null = null;
    /** the palm normal a wrist-drawn letter ended on, while the hand is still in that pose */
    let turnedOver: Vec3 | null = null;
    let hand: Hand | null = null;
    let t0: number | null = null;
    let lastT: number | null = null;
    let lastRaw: [number, number] | null = null;
    let speed = 0;
    let lastEmitEnd = -Infinity;
    let handMs = 0;
    let letterMs = 0;
    let cancelled = false;

    const tracedOf = (label: string): string | undefined => moving[label];
    const hasMoved = (r: Run): boolean => {
      const traced = tracedOf(r.label);
      if (!traced) return false;
      return tracedBy[traced] === "twist" ? r.twisted : r.sweep >= o.travelThreshold;
    };
    const letterOf = (r: Run): string => (hasMoved(r) ? tracedOf(r.label)! : (still[r.label] ?? r.label));
    const partial = () => {
      if (session.onPartial && letters.length > 0) session.onPartial([wordToken()]);
    };
    const alternativesOf = (r: Run, chosen: string): { confidence: number; alternatives: TokenAlternative[] } => {
      const byLetter = new Map<string, number>();
      let total = 0;
      for (const [label, sum] of r.evidence) {
        const letter = label === r.label ? chosen : (still[label] ?? label);
        byLetter.set(letter, (byLetter.get(letter) ?? 0) + sum);
        total += sum;
      }
      const ranked = [...byLetter.entries()].map(([gloss, sum]) => ({ gloss, confidence: sum / (total || 1) })).sort((a, b) => b.confidence - a.confidence);
      return {
        confidence: ranked.find((a) => a.gloss === chosen)?.confidence ?? 0,
        alternatives: ranked.filter((a) => a.gloss !== chosen && a.confidence >= 0.08).slice(0, 3),
      };
    };
    const emit = (r: Run, doubled = false) => {
      const gloss = letterOf(r);
      const prev = letters[letters.length - 1];
      // the same letter again counts only after a clear pause, a slide, or another handshape in between
      if (!doubled && prev && prev.gloss === gloss && r.startMs - lastEmitEnd < o.repeatAfterMs) {
        prev.endMs = r.endMs;
        r.emitted = letters.length - 1;
      } else {
        letters.push({ gloss, startMs: r.startMs, endMs: r.endMs, ...alternativesOf(r, gloss) });
        r.emitted = letters.length - 1;
        partial();
      }
      lastEmitEnd = r.endMs;
    };
    /** bring an emitted letter up to date with what its run turned out to be */
    const settle = (r: Run) => {
      const letter = r.emitted === null ? undefined : letters[r.emitted];
      if (!letter) return;
      const gloss = letterOf(r);
      letter.endMs = r.endMs;
      Object.assign(letter, alternativesOf(r, gloss));
      if (letter.gloss !== gloss) {
        letter.gloss = gloss;
        partial();
      }
    };
    const close = () => {
      if (!run) return;
      if (run.emitted === null && run.endMs - run.startMs >= o.holdMs) emit(run);
      if (run.emitted !== null) {
        settle(run);
        letterMs += run.endMs - run.startMs;
        lastEmitEnd = run.endMs;
      }
      run = null;
    };
    /**
     * A wrist-drawn letter shows its handshape only briefly before the hand turns over, and is
     * hard to read while it turns: so the handshape is remembered from the moment it leads, and
     * what the wrist does in the next moments decides.
     */
    const watchTwist = (t: number, dt: number) => {
      if (!watch || !hand) return;
      const r = watch.run;
      if (run === r && r.endMs === t) {
        // the pose the turn is measured from is where the handshape settles, not where it arrived
        if (t - r.startMs <= TWIST_REFERENCE_MS) {
          watch.normal0 = hand.described.normal;
          watch.axis0 = hand.described.axis;
          watch.raw0 = hand.raw;
          watch.size0 = hand.size;
        }
        watch.seen = t;
      }
      const superseded = r.emitted !== null ? r.emitted !== letters.length - 1 : run !== null && run !== r && run.emitted !== null;
      if (superseded || t - watch.seen > TWIST_GRACE_MS) {
        watch = null;
        return;
      }
      const dip = (hand.raw[1] - watch.raw0[1]) / watch.size0;
      const turned =
        angleBetween(watch.normal0, hand.described.normal) >= o.twistThreshold &&
        angleBetween(watch.axis0, hand.described.axis) <= TWIST_MAX_TIP &&
        dip >= TWIST_DIP[0] &&
        dip <= TWIST_DIP[1];
      watch.turnedMs = turned ? watch.turnedMs + dt : 0;
      if (watch.turnedMs < TWIST_SETTLE_MS || r.endMs - r.startMs < TWIST_MIN_SHAPE_MS) return;
      r.twisted = true;
      turnedOver = hand.described.normal;
      if (r.emitted === null) {
        // the handshape was too brief to count as a held letter; with the turn it is the traced one
        if (run !== r) run = null;
        emit(r);
        if (run !== r) letterMs += r.endMs - r.startMs;
      } else {
        settle(r);
      }
      watch = null;
    };

    const pickHand = (frame: SignFrame): { landmarks: Landmark[]; isLeft: boolean } | null => {
      const { leftHand: l, rightHand: r } = frame;
      if (o.hand === "left") return l ? { landmarks: l, isLeft: true } : null;
      if (o.hand === "right") return r ? { landmarks: r, isLeft: false } : null;
      if (l && r) return l[0]![1]! < r[0]![1]! ? { landmarks: l, isLeft: true } : { landmarks: r, isLeft: false };
      if (r) return { landmarks: r, isLeft: false };
      if (l) return { landmarks: l, isLeft: true };
      return null;
    };
    const readHand = (frame: SignFrame): Hand | null => {
      const picked = pickHand(frame);
      if (!picked) return null;
      const described = describeHand(cameraHandToViewer(picked.landmarks, aspect, picked.isLeft));
      if (!described) return null;
      const wrist = picked.landmarks[0]!;
      // a left hand is mirrored so that "toward the dominant side" has one sign for both hands
      return { described, raw: [(picked.isLeft ? -1 : 1) * wrist[0]! * aspect, wrist[1]!], size: described.size };
    };

    const wordToken = (): SignToken => {
      const text = letters.map((l) => l.gloss).join("");
      return {
        gloss: text,
        kind: "fingerspell",
        confidence: letters.reduce((a, l) => a + l.confidence, 0) / letters.length,
        startMs: letters[0]!.startMs,
        endMs: letters[letters.length - 1]!.endMs,
        alternatives: wordAlternatives(letters),
        text,
      };
    };

    return {
      get spellingShare() {
        const open = run && run.emitted !== null ? run.endMs - run.startMs : 0;
        return handMs > 0 ? Math.min(1, (letterMs + open) / handMs) : 0;
      },
      get letters() {
        return letters.map((l) => l.gloss).join("");
      },
      active: () => run !== null && lastT !== null && lastT - run.endMs <= GAP_MS && run.endMs - run.startMs < MAX_HOLD_MS,
      push: (frame) => {
        if (cancelled) return;
        t0 ??= frame.t;
        const t = frame.t - t0;
        const dt = lastT === null ? 0 : Math.min(200, Math.max(0, t - lastT));
        lastT = t;
        const decay = dt > 0 ? Math.exp(-dt / o.smoothMs) : 0;
        for (const [label, s] of scores) scores.set(label, s * decay);

        hand = readHand(frame);
        if (!hand) {
          lastRaw = null;
          if (run && t - run.endMs > GAP_MS) close();
          return;
        }
        handMs += dt;
        const here = hand.raw;
        const size = hand.size;
        if (lastRaw && dt > 0) {
          const v = (Math.hypot(here[0] - lastRaw[0], here[1] - lastRaw[1]) / size / dt) * 1000;
          speed += (v - speed) * (1 - decay);
        } else {
          speed = 0;
        }
        lastRaw = here;

        const matches = this.classifier.match(hand.described);
        const tracing = run !== null && tracedOf(run.label) !== undefined;
        if (turnedOver && angleBetween(turnedOver, hand.described.normal) >= TURN_BACK) turnedOver = null;
        // a hand sweeping through the air is moving, not spelling — unless it is tracing a letter;
        // and the pose a J ends in is the end of the J, not another letter
        const readable =
          matches[0]!.distance <= o.maxDistance && (speed <= o.maxSpeed || tracing) && (turnedOver === null || run?.twisted === true);
        if (readable) {
          for (const m of matches) {
            if (m.confidence < 0.02) break;
            scores.set(m.label, (scores.get(m.label) ?? 0) + (1 - decay) * m.confidence);
          }
        }
        let leader = "";
        let leaderScore = 0;
        for (const [label, s] of scores) {
          if (s > leaderScore) {
            leaderScore = s;
            leader = label;
          }
        }
        if (!readable || leaderScore < MIN_SCORE) {
          if (run && t - run.endMs > GAP_MS) close();
        } else if (run && run.label === leader) {
          run.endMs = t;
          for (const m of matches.slice(0, 4)) run.evidence.set(m.label, (run.evidence.get(m.label) ?? 0) + m.confidence);
          if (Math.abs(here[0] - run.sweepFrom) / size >= SWEEP_STEP) {
            run.sweep += Math.abs(here[0] - run.sweepFrom) / size;
            run.sweepFrom = here[0];
          }
          if (Math.hypot(here[0] - run.rest[0], here[1] - run.rest[1]) / size > 0.12) {
            run.rest = here;
            run.restSince = t;
          }
          if (run.emitted === null) {
            if (run.endMs - run.startMs >= o.holdMs) {
              emit(run);
              run.anchor = here[0];
            }
          } else if (letters[run.emitted]?.gloss !== letterOf(run)) {
            settle(run);
          } else if (
            Math.abs(here[0] - run.anchor) / size >= o.doubleSlide &&
            // D and I have traced twins: a short slide is a double, a long one is the start of a Z
            (tracedOf(run.label) === undefined || Math.abs(here[0] - run.anchor) / size < o.travelThreshold / 2) &&
            t - run.restSince >= o.holdMs * 0.6
          ) {
            // slid sideways and settled again: the letter is doubled
            emit(run, true);
            letters[run.emitted]!.startMs = run.restSince;
            run.anchor = here[0];
            // the new letter's travel starts here, so the slide is not counted toward a Z
            run.sweep = 0;
            run.sweepFrom = here[0];
          }
        } else {
          close();
          run = {
            label: leader,
            startMs: t,
            endMs: t,
            evidence: new Map(matches.slice(0, 4).map((m) => [m.label, m.confidence])),
            sweep: 0,
            sweepFrom: here[0],
            twisted: false,
            emitted: null,
            anchor: here[0],
            rest: here,
            restSince: t,
          };
          const traced = tracedOf(leader);
          if (traced && tracedBy[traced] === "twist") {
            watch = { run, gloss: traced, normal0: hand.described.normal, axis0: hand.described.axis, raw0: here, size0: size, seen: t, turnedMs: 0 };
          }
        }
        watchTwist(t, dt);
      },
      finish: async (): Promise<Transcript> => {
        close();
        const tokens = letters.length ? [wordToken()] : [];
        return { language: session.language, tokens, text: tokens[0]?.gloss ?? "" };
      },
      cancel: () => {
        cancelled = true;
      },
    };
  }
}

/**
 * Other words the letters could have been: the least certain letters swapped for their runner-up,
 * one at a time and then the two weakest together. For a candidate list, not for scoring.
 */
function wordAlternatives(letters: Letter[]): TokenAlternative[] {
  const word = letters.map((l) => l.gloss);
  const weak = letters
    .map((l, i) => ({ i, alt: l.alternatives[0], margin: l.confidence - (l.alternatives[0]?.confidence ?? 0) }))
    .filter((w): w is { i: number; alt: TokenAlternative; margin: number } => w.alt !== undefined)
    .sort((a, b) => a.margin - b.margin)
    .slice(0, 3);
  const out: TokenAlternative[] = [];
  const add = (swaps: typeof weak) => {
    const w = [...word];
    let confidence = letters.reduce((a, l) => a + l.confidence, 0);
    for (const s of swaps) {
      w[s.i] = s.alt.gloss;
      confidence += s.alt.confidence - letters[s.i]!.confidence;
    }
    const gloss = w.join("");
    if (gloss !== word.join("") && !out.some((a) => a.gloss === gloss)) out.push({ gloss, confidence: Math.max(0, confidence / letters.length) });
  };
  for (const w of weak) add([w]);
  if (weak.length >= 2) add([weak[0]!, weak[1]!]);
  return out.sort((a, b) => b.confidence - a.confidence).slice(0, 4);
}
