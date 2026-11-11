import type { FingerPose, Handshape, Orientation, ThumbPose } from "./hand.js";

/**
 * The American manual alphabet as handshapes of the parametric hand.
 *
 * STATUS: authored from published descriptions of the alphabet and tuned against one signer's
 * reference recordings. It has NOT been reviewed by Deaf signers yet; treat it as a starting
 * point (see docs/ROADMAP.md).
 *
 * J and Z are traced in the air. Their entries hold the handshape (J is I's, Z is the pointing
 * hand); the movement is in {@link ASE_MOTION}.
 */

const FIST: FingerPose = [85, 100, 65, 0];
const OPEN: FingerPose = [0, 0, 0, 0];
const open = (spread: number): FingerPose => [0, 0, 0, spread];
/** a finger folded over the thumb (M, N, T): bent at the knuckle, loosely closed */
const OVER: FingerPose = [80, 80, 35, 0];
/** a finger draped over the thumb and leaning toward it (M, N) */
const DRAPED: FingerPose = [60, 80, 35, 22];
/** a finger curved to meet the thumb tip (O, D, F) */
const ROUND: FingerPose = [52, 58, 35, 0];

/** thumb folded across the front of the closed fingers */
const ACROSS: ThumbPose = [5, 50, 55, 40];
/** thumb lying against the side of the index finger */
const BESIDE: ThumbPose = [18, 8, 5, 5];
/** thumb tip meeting curved fingertips */
const PINCH: ThumbPose = [25, 55, 22, 20];

/** how a raised hand is usually held: the palm leans back a little, so closed fingers show their first bone */
const UP: Orientation = [-30, 0, 0];
/** letters shown from the side so the opening between thumb and fingers is visible (C, O, X) */
const TURNED: Orientation = [-15, 50, 0];
/** G: forearm up, the hand seen from its edge, index and thumb pointing across the body */
const EDGE_ON: Orientation = [0, 90, 0];
/** H, P, Q: pointing across the body with the palm turned down (H is held higher, see its entry) */
const PALM_DOWN: Orientation = [0, 90, -100];

const up = (shape: Omit<Handshape, "orientation">): Handshape => ({ ...shape, orientation: UP });

export const ASE_ALPHABET: Record<string, Handshape> = {
  A: up({ thumb: BESIDE, index: FIST, middle: FIST, ring: FIST, pinky: FIST }),
  B: up({ thumb: [20, 35, 65, 45], index: open(3), middle: open(0), ring: open(-3), pinky: open(-6) }),
  C: up({ thumb: [45, 50, 12, 18], index: [35, 45, 28, 2], middle: [35, 45, 28, 0], ring: [35, 45, 28, -2], pinky: [35, 45, 28, -5] }),
  D: up({ thumb: PINCH, index: OPEN, middle: ROUND, ring: ROUND, pinky: [55, 62, 35, 0] }),
  E: up({ thumb: [5, 35, 60, 45], index: [35, 100, 60, 0], middle: [35, 100, 60, 0], ring: [35, 100, 60, 0], pinky: [35, 100, 60, 0] }),
  F: up({ thumb: PINCH, index: ROUND, middle: open(0), ring: open(-10), pinky: open(-20) }),
  G: { thumb: [10, 80, 0, 0], index: [85, 0, 0, 0], middle: FIST, ring: FIST, pinky: FIST, orientation: EDGE_ON },
  H: { thumb: [10, 30, 40, 30], index: open(2), middle: open(-1), ring: FIST, pinky: FIST, orientation: [0, 90, -50] },
  I: up({ thumb: ACROSS, index: FIST, middle: FIST, ring: FIST, pinky: open(-8) }),
  J: up({ thumb: ACROSS, index: FIST, middle: FIST, ring: FIST, pinky: open(-8) }),
  K: up({ thumb: [20, 42, 8, 0], index: open(5), middle: [55, 0, 0, -4], ring: FIST, pinky: FIST }),
  L: up({ thumb: [75, 5, 0, 0], index: OPEN, middle: FIST, ring: FIST, pinky: FIST }),
  M: up({ thumb: [0, 35, 70, 40], index: DRAPED, middle: DRAPED, ring: DRAPED, pinky: FIST }),
  N: up({ thumb: [0, 35, 55, 35], index: DRAPED, middle: DRAPED, ring: FIST, pinky: FIST }),
  O: { thumb: PINCH, index: ROUND, middle: ROUND, ring: ROUND, pinky: [55, 62, 35, 0], orientation: TURNED },
  P: { thumb: [20, 42, 8, 0], index: open(5), middle: [55, 0, 0, -4], ring: FIST, pinky: FIST, orientation: PALM_DOWN },
  Q: { thumb: [10, 35, 0, 0], index: OPEN, middle: FIST, ring: FIST, pinky: FIST, orientation: PALM_DOWN },
  R: up({ thumb: ACROSS, index: [8, 0, 0, -7], middle: [0, 0, 0, 11], ring: FIST, pinky: FIST }),
  S: up({ thumb: ACROSS, index: FIST, middle: FIST, ring: FIST, pinky: FIST }),
  T: up({ thumb: [5, 40, 35, 20], index: OVER, middle: FIST, ring: FIST, pinky: FIST }),
  U: up({ thumb: ACROSS, index: open(2), middle: open(-1), ring: FIST, pinky: FIST }),
  V: up({ thumb: ACROSS, index: open(14), middle: open(-10), ring: FIST, pinky: FIST }),
  W: up({ thumb: [5, 45, 65, 45], index: open(16), middle: open(0), ring: open(-16), pinky: [80, 90, 60, 0] }),
  X: { thumb: ACROSS, index: [15, 95, 60, 0], middle: FIST, ring: FIST, pinky: FIST, orientation: TURNED },
  Y: up({ thumb: [70, 0, 0, 0], index: FIST, middle: FIST, ring: FIST, pinky: open(-25) }),
  Z: up({ thumb: ACROSS, index: OPEN, middle: FIST, ring: FIST, pinky: FIST }),
};

/**
 * Movement of the traced letters as a path of the hand, in palm lengths, x toward the viewer's
 * right and y up, starting at the origin. The synthesizer moves the hand along it; the
 * recognizer only checks that the hand travelled (a held I is I, a moving I is J).
 */
export const ASE_MOTION: Record<string, [number, number][]> = {
  // a hook: down, then curling toward the signer's thumb side
  J: [[0, 0], [0, -0.9], [-0.25, -1.35], [-0.7, -1.3], [-0.95, -0.9]],
  // the letter Z as the viewer reads it mirrored, i.e. as the signer writes it
  Z: [[0, 0], [-1.1, 0], [0, -1.1], [-1.1, -1.1]],
};

/** The static letter a moving handshape is read as, and vice versa. */
export const ASE_MOVING: Record<string, string> = { I: "J", J: "J", D: "Z", Z: "Z" };
export const ASE_STILL: Record<string, string> = { J: "I", Z: "D" };

export const ASE_LETTERS = Object.keys(ASE_ALPHABET);

/** The letters of `text` this alphabet can spell, uppercased; everything else is dropped. */
export function aseSpellable(text: string): string[] {
  return [...text.toUpperCase()].filter((ch) => ch in ASE_ALPHABET);
}
