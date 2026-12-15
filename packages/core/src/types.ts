/**
 * The OpenSLI data model. Everything that crosses a boundary (camera → engine, engine → app,
 * client → server) is one of these plain JSON shapes; docs/PROTOCOL.md is the prose version.
 */

/** ISO 639-3 code of a signed language: `ase` American Sign Language, `kvk` Korean Sign Language. */
export type SignLanguage = "ase" | "kvk" | (string & {});

/** One landmark: `[x, y]`, `[x, y, z]` or (body only) `[x, y, z, visibility]`. */
export type Landmark = number[];

/**
 * One captured frame in the MediaPipe Holistic layout. Coordinates are normalized to the camera
 * frame: x and y in [0, 1] with the origin at the top-left, z in MediaPipe's depth units.
 * A part that was not detected is absent. `leftHand` / `rightHand` are the signer's own left and
 * right (the Holistic convention), not the image side.
 */
export interface SignFrame {
  /** capture time in milliseconds on any monotonic clock; only differences matter */
  t: number;
  /** 33 body landmarks, `[x, y, z, visibility]` */
  pose?: Landmark[];
  /** 21 hand landmarks */
  leftHand?: Landmark[];
  rightHand?: Landmark[];
  /** face landmarks in the layout named by {@link SignCapture.faceLayout} */
  face?: Landmark[];
}

/** `mesh468`: the full FaceMesh. `v2-132`: the 132-point subset in {@link FACE_V2_INDICES} order. */
export type FaceLayout = "mesh468" | "v2-132";

/** A stretch of frames with the camera frame size they were captured at. */
export interface SignCapture {
  frames: SignFrame[];
  /** camera frame size in pixels; engines normalize in pixel space, so the aspect ratio matters */
  width: number;
  height: number;
  faceLayout?: FaceLayout;
}

/** How a token was produced by the signer / will be produced by the renderer. */
export type TokenKind = "sign" | "fingerspell";

export interface TokenAlternative {
  gloss: string;
  confidence: number;
}

/**
 * One recognized or planned unit: a lexical sign (named by its gloss) or a fingerspelled string.
 * A gloss is a label for a sign, not a translation; `text` holds the written-language rendering
 * when an engine provides one.
 */
export interface SignToken {
  gloss: string;
  kind: TokenKind;
  /** 0..1; engines without a calibrated score report 1 */
  confidence: number;
  /** span inside the utterance, in ms from its first frame */
  startMs?: number;
  endMs?: number;
  alternatives?: TokenAlternative[];
  text?: string;
}

/** What an engine read from one utterance. */
export interface Transcript {
  language: SignLanguage;
  tokens: SignToken[];
  /** the tokens as one string (glosses joined, fingerspelling as letters), or an engine's sentence */
  text: string;
  /** set by a server asked to interpret: whether `text` is its sentence, and why not if it is not */
  interpreted?: boolean;
  interpretError?: string;
}

/** Sign output: frames to draw plus which token each stretch of frames belongs to. */
export interface SignClip {
  language: SignLanguage;
  fps: number;
  frames: SignFrame[];
  /** aspect ratio of the coordinate space, width / height */
  aspect: number;
  tokens: ClipToken[];
}

export interface ClipToken extends SignToken {
  /** [startFrame, endFrame) */
  startFrame: number;
  endFrame: number;
}

export function transcriptText(tokens: SignToken[]): string {
  return tokens.map((t) => t.text ?? t.gloss).join(" ");
}

/**
 * The 132 FaceMesh points sign recognition models of the ksl-sign2text family read (its
 * pose/layout.py FACE_SETS["v2"], Apache-2.0), in slot order. Sending this subset instead of the
 * 468-point mesh cuts an upload by about two thirds.
 */
export const FACE_V2_INDICES: readonly number[] = [
  0, 1, 4, 6, 7, 10, 13, 14, 17, 21, 33, 37, 39, 40, 46, 52, 53, 54, 55, 58, 61, 63, 65, 66, 67, 70, 78, 80, 81, 82,
  84, 87, 88, 91, 93, 95, 103, 105, 107, 109, 127, 132, 133, 136, 144, 145, 146, 148, 149, 150, 152, 153, 154, 155,
  157, 158, 159, 160, 161, 162, 163, 168, 172, 173, 176, 178, 181, 185, 191, 234, 246, 249, 251, 263, 267, 269, 270,
  276, 282, 283, 284, 285, 288, 291, 293, 295, 296, 297, 300, 308, 310, 311, 312, 314, 317, 318, 321, 323, 324, 332,
  334, 336, 338, 356, 361, 362, 365, 373, 374, 375, 377, 378, 379, 380, 381, 382, 384, 385, 386, 387, 388, 389, 390,
  397, 398, 400, 402, 405, 409, 415, 454, 466,
];
