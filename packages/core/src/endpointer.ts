import type { SignFrame } from "./types.js";

/**
 * Utterance endpointing: when did the signer start, and when did they stop?
 *
 * This is to sign input what voice activity detection is to speech input. The rule follows the
 * SignGPT demo's (its turn/activity + endpoint modules), re-implemented over OpenSLI frames:
 *
 * - The signing space is a box around the shoulders, in shoulder widths (sw): 1.5 sw to either
 *   side of the shoulder midpoint, 1.3 sw above it, down to the hips (2.0 sw below when the hips
 *   are not visible).
 * - A frame is `active` when a hand point inside that space moves at >= `velocityThreshold` sw/s,
 *   measured over `velocityWindowMs`. Hands outside the space or slow are `still`; no shoulders or
 *   no hands is `unknown`.
 * - The utterance starts at the first active frame. `endCandidateMs` after the last active frame
 *   it may be over; if that holds for `holdMs` more it is over. Signing again for `resumeMs`
 *   cancels the candidate.
 * - Hands that have left the signing space — seen resting below it, or last seen at the bottom
 *   edge of the picture on their way out — end it sooner, after `restEndMs`: the signer is
 *   plainly done, and an input method should not make them wait. (OpenSLI's addition. Hands held
 *   still in the signing space wait the full time, and so do hands that merely stopped being
 *   detected in the middle of the picture: on real webcams the hand tracker loses a moving hand
 *   for up to a second and a half.)
 * - With no shoulders in view (a camera close to the hand) the hand is its own yardstick: any
 *   hand in the picture is in the signing space, and a shoulder width is taken as four palm lengths.
 *
 * Only frame timestamps decide — there are no timers — so a recording replays to the same result.
 */
export interface EndpointerOptions {
  /** shoulder widths per second */
  velocityThreshold: number;
  velocityWindowMs: number;
  resumeMs: number;
  endCandidateMs: number;
  holdMs: number;
  /** end this long after the hands were seen to leave the signing space; 0 turns the rule off */
  restEndMs: number;
  /** body landmarks below this visibility do not anchor the signing space */
  minVisibility: number;
  /**
   * Also treat a hand that is raised inside the signing space but held still as signing. Needed
   * for fingerspelling, where letters are held; without it a held letter ends the utterance.
   */
  raisedHandIsSigning: boolean;
}

export const DEFAULT_ENDPOINTER: EndpointerOptions = {
  velocityThreshold: 0.6,
  velocityWindowMs: 100,
  resumeMs: 120,
  endCandidateMs: 500,
  holdMs: 1000,
  restEndMs: 800,
  minVisibility: 0.5,
  raisedHandIsSigning: false,
};

export type FrameActivity = "active" | "still" | "unknown";
export type EndpointerEvent = "start" | "end" | null;

const L_SHOULDER = 11;
const R_SHOULDER = 12;
const L_HIP = 23;
const R_HIP = 24;
/** wrist and the five fingertips */
const HAND_POINTS = [0, 4, 8, 12, 16, 20];
const BOX_HALF_WIDTH = 1.5;
const BOX_ABOVE = 1.3;
const BOX_BELOW_NO_HIPS = 2.0;
/** with `raisedHandIsSigning`: the wrist must be at least this far above the bottom of the box */
const RAISED_MARGIN = 0.5;
/** a shoulder width in palm lengths, for when only a hand is in view */
const PALMS_PER_SHOULDER_WIDTH = 4;
/** a hand last seen with its wrist below this height of the picture (0 top, 1 bottom) was on its way out */
const EXIT_Y = 0.9;

interface Sample {
  t: number;
  xy: number[];
  present: boolean[];
}

export class Endpointer {
  readonly options: EndpointerOptions;
  private anchor: { mx: number; my: number; sw: number } | null = null;
  private history: Sample[] = [];
  private lastActive: number | null = null;
  private runStart: number | null = null;
  private candidateSince: number | null = null;
  /** since when the hands have been out of the signing space, and the lowest wrist when hands were last seen */
  private goneSince: number | null = null;
  private lastWristY = 0;
  private started = false;
  private ended = false;

  /** `aspect`: camera frame width / height, so distances are measured in a square space. */
  constructor(
    options: Partial<EndpointerOptions> = {},
    private aspect = 16 / 9,
  ) {
    this.options = { ...DEFAULT_ENDPOINTER, ...options };
  }

  setAspect(aspect: number): void {
    if (aspect > 0) this.aspect = aspect;
  }

  reset(): void {
    this.anchor = null;
    this.history = [];
    this.lastActive = null;
    this.runStart = null;
    this.candidateSince = null;
    this.goneSince = null;
    this.lastWristY = 0;
    this.started = false;
    this.ended = false;
  }

  get signing(): boolean {
    return this.started && !this.ended;
  }

  /**
   * Feed one frame. Returns `"start"` on the first active frame and `"end"` once, when over.
   * `engineActive`: the engine reading the utterance still sees input in this frame (a held
   * fingerspelled letter), whatever the hands' movement says; it keeps a started utterance open.
   */
  feed(frame: SignFrame, engineActive = false): EndpointerEvent {
    if (this.ended) return null;
    const o = this.options;
    const t = frame.t;
    const cls = this.classify(frame) === "active" || (engineActive && this.started) ? "active" : "still";
    let event: EndpointerEvent = null;
    if (cls === "active") {
      this.runStart ??= t;
      this.lastActive = t;
      if (!this.started) {
        this.started = true;
        event = "start";
      }
    } else {
      this.runStart = null;
    }
    if (this.lastActive === null) return event;
    if (cls === "active") this.goneSince = null;
    if (o.restEndMs > 0 && this.goneSince !== null && t - this.goneSince >= o.restEndMs) {
      this.ended = true;
      return "end";
    }
    const resumed = this.runStart !== null && t - this.runStart >= o.resumeMs;
    if (this.candidateSince !== null && resumed) {
      this.candidateSince = null;
      return event;
    }
    if (this.candidateSince === null && t - this.lastActive >= o.endCandidateMs) this.candidateSince = t;
    if (this.candidateSince !== null && t - this.candidateSince >= o.holdMs) {
      this.ended = true;
      return "end";
    }
    return event;
  }

  /** How one frame reads. Exposed for tests and for activity indicators. */
  classify(frame: SignFrame): FrameActivity {
    const o = this.options;
    // x is scaled by the aspect ratio so that one unit is the frame height on both axes
    const ax = this.aspect;
    const pose = frame.pose ?? [];
    const usable = (l: number[] | undefined): l is number[] => !!l && (l[3] ?? 1) >= o.minVisibility;

    const ls = pose[L_SHOULDER];
    const rs = pose[R_SHOULDER];
    if (usable(ls) && usable(rs)) {
      const sw = Math.hypot((ls[0]! - rs[0]!) * ax, ls[1]! - rs[1]!);
      if (sw > 0) this.anchor = { mx: ((ls[0]! + rs[0]!) / 2) * ax, my: (ls[1]! + rs[1]!) / 2, sw };
    }
    const anchor = this.anchor;

    const xy: number[] = [];
    const present: boolean[] = [];
    for (const hand of [frame.leftHand, frame.rightHand]) {
      for (const i of HAND_POINTS) {
        const l = hand?.[i];
        xy.push(l ? l[0]! * ax : 0, l ? l[1]! : 0);
        present.push(!!l);
      }
    }
    const ref = this.pushHistory({ t: frame.t, xy, present });

    if (!present.some(Boolean)) {
      // not detected: gone if last seen leaving by the bottom edge, otherwise probably just lost
      if (this.lastWristY >= EXIT_Y) this.goneSince ??= frame.t;
      return "unknown";
    }
    this.lastWristY = Math.max(frame.leftHand?.[0]?.[1] ?? 0, frame.rightHand?.[0]?.[1] ?? 0);
    let inside: boolean[];
    let sw: number;
    if (anchor === null) {
      // no body to measure against: the hand itself is the yardstick
      let palm = 0;
      for (const hand of [frame.leftHand, frame.rightHand]) {
        const w = hand?.[0];
        const m = hand?.[9];
        if (w && m) palm = Math.max(palm, Math.hypot((m[0]! - w[0]!) * ax, m[1]! - w[1]!));
      }
      if (palm <= 0) return "unknown";
      sw = palm * PALMS_PER_SHOULDER_WIDTH;
      inside = present;
    } else {
      sw = anchor.sw;
      const lh = pose[L_HIP];
      const rh = pose[R_HIP];
      const hipsY = usable(lh) && usable(rh) ? (lh[1]! + rh[1]!) / 2 : null;
      const bottom = hipsY !== null && hipsY > anchor.my ? hipsY : anchor.my + BOX_BELOW_NO_HIPS * anchor.sw;
      const top = anchor.my - BOX_ABOVE * anchor.sw;
      inside = present.map(
        (on, k) =>
          on &&
          Math.abs(xy[2 * k]! - anchor.mx) <= BOX_HALF_WIDTH * anchor.sw &&
          xy[2 * k + 1]! >= top &&
          xy[2 * k + 1]! <= bottom,
      );
      if (!inside.some(Boolean)) {
        this.goneSince ??= frame.t;
        return "still";
      }
      if (o.raisedHandIsSigning) {
        // wrists are entries 0 and HAND_POINTS.length of the flattened hand points
        for (const k of [0, HAND_POINTS.length]) {
          if (inside[k] && xy[2 * k + 1]! <= bottom - RAISED_MARGIN * anchor.sw) return "active";
        }
      }
    }
    this.goneSince = null;
    if (ref === null) return "unknown";
    let maxDist = -1;
    inside.forEach((on, k) => {
      if (!on || !ref.present[k]) return;
      maxDist = Math.max(maxDist, Math.hypot(xy[2 * k]! - ref.xy[2 * k]!, xy[2 * k + 1]! - ref.xy[2 * k + 1]!));
    });
    if (maxDist < 0) return "unknown";
    const speed = maxDist / ((frame.t - ref.t) / 1000) / sw;
    return speed >= o.velocityThreshold ? "active" : "still";
  }

  /** The sample about `velocityWindowMs` before this one, chosen before pushing it. */
  private pushHistory(sample: Sample): Sample | null {
    const hist = this.history;
    const win = this.options.velocityWindowMs;
    while (hist.length >= 2 && sample.t - hist[1]!.t >= win) hist.shift();
    const first = hist[0];
    const ref = first !== undefined && sample.t - first.t >= win ? first : null;
    hist.push(sample);
    return ref;
  }
}
