import type { Handshape, Orientation } from "./hand.js";

/**
 * The American manual alphabet as handshapes of the parametric hand.
 *
 * STATUS: first authored from published descriptions of the alphabet, then calibrated against
 * real hands: the joint angles and the way each letter is held were measured on MediaPipe
 * landmarks of thirteen signers forming the letters (one from the MIT-licensed
 * spoken-to-signed-translation lexicon, twelve from WLASL letter clips) and the table was set to
 * those measurements. Only the resulting angles are here; no recording is included. B, Q, X and Z
 * were then set by hand (see their entries). C, L, X, Y and Z rest on a single signer. It has
 * NOT been reviewed by Deaf signers yet (docs/ROADMAP.md).
 *
 * Fingers are [knuckle, middle joint, end joint, spread], the thumb [out, front, mcp, ip] and the
 * orientation [pitch, yaw, roll], all in degrees (hand.ts). Most letters are held upright with
 * the palm toward the viewer, turned a little toward the signer's other side. G and H point
 * across the body with the palm toward the signer; P and Q point down.
 *
 * J and Z are traced in the air. Their entries hold the handshape (J is I's, Z is the pointing
 * hand); the movement is in {@link ASE_MOTION} and {@link ASE_TURN}.
 */
export const ASE_ALPHABET: Record<string, Handshape> = {
  A: { thumb: [26, 7, 7, 0], index: [88, 77, 50, -6], middle: [95, 82, 53, -11], ring: [95, 85, 55, -20], pinky: [95, 93, 60, -20], orientation: [2, 6, -4] },
  // a flat hand: set straight by hand (the measured fingers lean forward, which is MediaPipe's depth, not the letter)
  B: { thumb: [29, 0, 81, 16], index: [4, 6, 4, -6], middle: [2, 8, 5, -3], ring: [2, 8, 5, 1], pinky: [2, 8, 5, 6], orientation: [4, 13, -11] },
  C: { thumb: [36, 52, 0, 0], index: [18, 15, 10, -8], middle: [-4, 46, 30, 2], ring: [-5, 38, 25, 8], pinky: [1, 21, 14, 10], orientation: [11, 29, -18] },
  D: { thumb: [37, 24, 67, 0], index: [5, 6, 4, -11], middle: [34, 79, 51, 1], ring: [26, 82, 53, 20], pinky: [17, 68, 44, 20], orientation: [8, 35, 0] },
  E: { thumb: [31, 1, 73, 54], index: [8, 97, 63, -7], middle: [2, 110, 72, -5], ring: [-5, 110, 72, 0], pinky: [-5, 84, 55, 9], orientation: [1, 14, -15] },
  F: { thumb: [51, 13, 86, 0], index: [36, 77, 50, 3], middle: [5, 12, 8, -3], ring: [5, 1, 1, -12], pinky: [-3, 0, 0, -20], orientation: [5, 20, -9] },
  G: { thumb: [-5, 23, 3, 10], index: [56, 0, 0, -20], middle: [89, 110, 72, 20], ring: [91, 96, 62, 3], pinky: [94, 90, 59, -11], orientation: [-32, 154, -50] },
  H: { thumb: [-4, 1, 25, 25], index: [14, 1, 1, -20], middle: [20, 0, 0, -20], ring: [29, 110, 72, -20], pinky: [27, 110, 72, -20], orientation: [-16, 160, -58] },
  I: { thumb: [34, 7, 35, 59], index: [53, 99, 64, -18], middle: [73, 88, 57, -20], ring: [70, 92, 60, -20], pinky: [3, 1, 1, -9], orientation: [-1, 14, -11] },
  J: { thumb: [34, 7, 35, 59], index: [53, 99, 64, -18], middle: [73, 88, 57, -20], ring: [70, 92, 60, -20], pinky: [3, 1, 1, -9], orientation: [-1, 14, -11] },
  K: { thumb: [13, 11, 28, 0], index: [10, 0, 0, -6], middle: [45, 3, 2, 19], ring: [94, 67, 44, -20], pinky: [95, 66, 43, -20], orientation: [8, 24, 1] },
  L: { thumb: [36, 28, 0, 0], index: [10, 0, 0, -2], middle: [79, 72, 47, 14], ring: [91, 76, 49, -9], pinky: [87, 88, 57, -20], orientation: [20, 19, 5] },
  M: { thumb: [18, 1, 64, 32], index: [36, 90, 59, 15], middle: [23, 107, 70, 20], ring: [10, 100, 65, 22], pinky: [81, 85, 55, -20], orientation: [1, 13, -4] },
  N: { thumb: [30, 1, 70, 10], index: [33, 87, 57, 20], middle: [49, 105, 68, -20], ring: [95, 79, 51, -20], pinky: [95, 85, 55, -20], orientation: [1, 13, -7] },
  O: { thumb: [30, 26, 53, 0], index: [28, 75, 49, -20], middle: [29, 82, 53, 0], ring: [18, 76, 49, 20], pinky: [17, 50, 33, 20], orientation: [-3, 42, -12] },
  P: { thumb: [1, 22, 13, 65], index: [17, 31, 20, -20], middle: [70, 10, 7, -20], ring: [94, 90, 59, 20], pinky: [92, 81, 53, 9], orientation: [-33, 138, -113] },
  // signers hold Q too differently to measure one; this is G's hand turned to point down
  Q: { thumb: [-5, 23, 3, 10], index: [56, 0, 0, -20], middle: [89, 110, 72, 20], ring: [91, 96, 62, 3], pinky: [94, 90, 59, -11], orientation: [-32, 154, -160] },
  R: { thumb: [35, 5, 88, 0], index: [9, 0, 0, -16], middle: [6, 5, 3, -2], ring: [27, 110, 72, -5], pinky: [61, 98, 64, -20], orientation: [7, 19, -6] },
  S: { thumb: [23, 0, 48, 45], index: [43, 105, 68, 8], middle: [63, 110, 72, -11], ring: [80, 107, 70, -20], pinky: [87, 108, 70, -20], orientation: [3, 15, -13] },
  T: { thumb: [10, 5, 22, 11], index: [36, 92, 60, 14], middle: [87, 87, 57, -18], ring: [95, 85, 55, -20], pinky: [90, 99, 64, -20], orientation: [0, 10, -6] },
  U: { thumb: [28, 2, 87, 4], index: [8, 0, 0, -6], middle: [6, 0, 0, -4], ring: [50, 107, 70, -20], pinky: [67, 102, 66, -20], orientation: [8, 17, -1] },
  V: { thumb: [29, 5, 92, 0], index: [14, 0, 0, 14], middle: [5, 0, 0, -14], ring: [56, 102, 66, -20], pinky: [75, 96, 62, -20], orientation: [8, 17, 1] },
  W: { thumb: [29, -10, 95, 7], index: [2, 15, 10, 17], middle: [-1, 4, 3, -4], ring: [6, 4, 3, -16], pinky: [6, 103, 67, 20], orientation: [7, 15, -5] },
  // S's fist with the index finger hooked (by hand: the one recording of X was barely hooked)
  X: { thumb: [23, 0, 48, 45], index: [10, 85, 55, 0], middle: [63, 110, 72, -11], ring: [80, 107, 70, -20], pinky: [87, 108, 70, -20], orientation: [8, 35, 0] },
  Y: { thumb: [41, 23, 0, 0], index: [95, 56, 36, 20], middle: [95, 62, 40, 13], ring: [95, 68, 44, 6], pinky: [5, 0, 0, -25], orientation: [7, 8, 2] },
  // S's fist with the index finger pointing (by hand: the recording of Z is mid-stroke)
  Z: { thumb: [23, 0, 48, 45], index: [8, 0, 0, -6], middle: [63, 110, 72, -11], ring: [80, 107, 70, -20], pinky: [87, 108, 70, -20], orientation: [8, 20, 0] },
};

/**
 * The digits, for spelling numbers out. They are kept apart from the letters because the recognizer
 * must not match them: 0, 2, 6 and 9 are the hands of O, V, W and F. All are held palm to the
 * viewer, as digits are in a phone number or a year.
 *
 * Measured like the letters, on WLASL's clips of the signs zero to nine (94 clips, 7 to 11 signers
 * a digit). 4 and 5 were then straightened by hand, as B was. Not reviewed by Deaf signers either.
 */
export const ASE_DIGITS: Record<string, Handshape> = {
  0: ASE_ALPHABET.O!,
  1: ASE_ALPHABET.Z!,
  2: ASE_ALPHABET.V!,
  3: { thumb: [36, -10, 0, 0], index: [2, 1, 1, 9], middle: [11, 1, 0, -18], ring: [26, 110, 72, -20], pinky: [36, 110, 72, -20], orientation: [7, 15, -5] },
  4: { thumb: [29, 0, 81, 16], index: [4, 6, 4, 10], middle: [2, 8, 5, -2], ring: [2, 8, 5, -12], pinky: [2, 8, 5, -20], orientation: [7, 15, -5] },
  5: { thumb: [38, -10, 0, 0], index: [4, 6, 4, 10], middle: [2, 8, 5, -2], ring: [2, 8, 5, -14], pinky: [2, 8, 5, -22], orientation: [7, 15, -5] },
  6: ASE_ALPHABET.W!,
  7: { thumb: [41, 3, 95, 0], index: [10, 2, 1, 9], middle: [8, 0, 0, -8], ring: [20, 102, 66, 5], pinky: [-4, 12, 8, -20], orientation: [7, 12, -3] },
  8: { thumb: [46, 8, 93, 0], index: [6, 0, 0, 3], middle: [27, 109, 71, 1], ring: [-5, 25, 16, -5], pinky: [-5, 3, 2, -20], orientation: [8, 13, -3] },
  9: ASE_ALPHABET.F!,
};

/** Everything that can be spelled out: the letters and the digits. */
export const ASE_SPELLING: Record<string, Handshape> = { ...ASE_ALPHABET, ...ASE_DIGITS };

/**
 * Movement of the traced letters as a path of the hand, in palm lengths, x toward the viewer's
 * right and y up, starting at the origin. The synthesizer moves the hand along it.
 */
export const ASE_MOTION: Record<string, [number, number][]> = {
  // the wrist dips as it turns; the hook of the J is drawn by the little finger as the hand turns over (ASE_TURN)
  J: [[0, 0], [0, -0.8], [0.15, -1.2], [0.4, -1.1]],
  // the letter Z as the viewer reads it mirrored, i.e. as the signer writes it
  Z: [[0, 0], [-1.1, 0], [0, -1.1], [-1.1, -1.1]],
};

/**
 * How far the hand turns while a traced letter is drawn, added to the letter's orientation over
 * the stroke. J is drawn by the wrist: the palm turns from the viewer toward the signer and the
 * little finger sweeps the hook.
 */
export const ASE_TURN: Record<string, Orientation> = {
  J: [0, 125, 0],
};

/** The static letter a moving handshape is read as, and vice versa. */
export const ASE_MOVING: Record<string, string> = { I: "J", J: "J", D: "Z", Z: "Z" };
export const ASE_STILL: Record<string, string> = { J: "I", Z: "D" };
/** What tells a traced letter from its still twin: the hand turning over, or travelling. */
export const ASE_TRACED_BY: Record<string, "twist" | "travel"> = { J: "twist", Z: "travel" };

export const ASE_LETTERS = Object.keys(ASE_ALPHABET);

/** The letters and digits of `text`, uppercased; everything else cannot be spelled and is dropped. */
export function aseSpellable(text: string): string[] {
  return [...text.toUpperCase()].filter((ch) => ch in ASE_SPELLING);
}
