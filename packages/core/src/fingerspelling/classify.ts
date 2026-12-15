import type { Landmark } from "../types.js";
import { HAND_CHAINS, type Handshape, type Vec3, cross, dot, handLandmarks, norm, scale, sub, unit } from "./hand.js";

/**
 * Handshape matching. A hand (from the camera or from the parametric model) is described in its
 * own frame — the origin at the wrist, one axis along the palm to the middle knuckle, one across
 * the knuckles, the third out of the palm, the palm length as the unit — so the description does
 * not change with where the hand is, how large it appears or how it is turned. How it is turned
 * is kept separately, because some letters are one handshape held two ways (K / P, G / Q, U / H).
 *
 * This needs the landmarks' depth. MediaPipe's is rough, so depth counts for less than the two
 * image axes when shapes are compared; measured on real hands, this reads more letters than a
 * flat comparison does (the letters differ most in where the fingertips are along the palm, and
 * a hand tipped toward the camera moves exactly those in the image).
 */
export interface HandDescriptor {
  /** the 21 landmarks in the palm frame: [toward the thumb side, along the palm, out of the palm] */
  local: Vec3[];
  /** unit vector in viewer space (x right, y up, z toward the viewer): wrist → middle knuckle */
  axis: Vec3;
  /** unit vector in viewer space: out of the palm */
  normal: Vec3;
  /** the palm length, in the units the points came in */
  size: number;
}

const WRIST = 0;
const INDEX_MCP = 5;
const MIDDLE_MCP = 9;
const PINKY_MCP = 17;

/**
 * The palm length of a hand, from its landmarks. The palm itself is the wrong ruler when it is
 * seen edge-on (G, H, P): it is foreshortened in the image and MediaPipe's depth does not make
 * up for it, which would make the fingers come out half again too long. Bones do not change
 * length, so each rigid part of the hand gives an estimate, and one that is too small means that
 * part is foreshortened: the palm's own estimate is used unless most of the others say larger.
 */
export function handSize(points: Vec3[]): number {
  const estimates = HAND_CHAINS.map((c) => {
    let length = 0;
    for (let i = 1; i < c.path.length; i++) length += norm(sub(points[c.path[i]!]!, points[c.path[i - 1]!]!));
    return length / c.length;
  });
  const median = [...estimates].sort((a, b) => a - b)[estimates.length >> 1]!;
  return Math.max(estimates[0]!, median);
}

/** Describe 21 right-hand points given in viewer space (x right, y up, z toward the viewer). */
export function describeHand(points: Vec3[]): HandDescriptor | null {
  if (points.length < 21) return null;
  const wrist = points[WRIST]!;
  const along = sub(points[MIDDLE_MCP]!, wrist);
  const size = handSize(points);
  if (size < 1e-6 || norm(along) < size * 0.1) return null; // the palm points straight at the camera
  const axis = unit(along);
  const acrossRaw = sub(points[INDEX_MCP]!, points[PINKY_MCP]!);
  const across = sub(acrossRaw, scale(axis, dot(acrossRaw, axis)));
  if (norm(across) < size * 0.05) return null; // the knuckles collapsed onto the palm axis
  const side = unit(across);
  const normal = cross(side, axis);
  const local = points.map((p): Vec3 => {
    const d = sub(p, wrist);
    return [dot(d, side) / size, dot(d, axis) / size, dot(d, normal) / size];
  });
  return { local, axis, normal, size };
}

/**
 * Camera landmarks (normalized image coordinates, y down, z toward the camera negative) of
 * either hand → viewer-space points of a right hand. `aspect` is frame width / height.
 * A left hand is mirrored, so one right-hand alphabet serves both.
 */
export function cameraHandToViewer(hand: Landmark[], aspect: number, isLeft: boolean): Vec3[] {
  const sx = isLeft ? -aspect : aspect;
  return hand.map((l): Vec3 => [l[0]! * sx, -l[1]!, -(l[2] ?? 0) * aspect]);
}

export function describeHandshape(shape: Handshape): HandDescriptor {
  const d = describeHand(handLandmarks(shape));
  if (!d) throw new Error("degenerate handshape");
  return d;
}

export interface MatchOptions {
  /** weight of how the hand is turned against its shape */
  orientationWeight: number;
  /** weight of depth (out of the palm) against the two axes in the palm plane */
  depthWeight: number;
  /** softmax temperature turning distances into confidences */
  temperature: number;
}

export const DEFAULT_MATCH: MatchOptions = { orientationWeight: 0.6, depthWeight: 0.4, temperature: 0.02 };

/** per-landmark weights: fingertips and the thumb carry the letter; knuckles barely move */
const WEIGHT = [0, 1, 1.5, 2, 3, 0.2, 1, 1.5, 2.5, 0.2, 1, 1.5, 2.5, 0.2, 1, 1.5, 2.5, 0.2, 1, 1.5, 2.5];
const WEIGHT_SUM = WEIGHT.reduce((a, b) => a + b, 0);

/** Weighted mean squared distance between two hands' landmarks, in palm lengths squared. */
export function shapeDistance(a: HandDescriptor, b: HandDescriptor, depthWeight = DEFAULT_MATCH.depthWeight): number {
  let sum = 0;
  for (let i = 0; i < 21; i++) {
    const p = a.local[i]!;
    const q = b.local[i]!;
    sum += WEIGHT[i]! * ((p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + depthWeight * (p[2] - q[2]) ** 2);
  }
  return sum / WEIGHT_SUM;
}

/** 0 when two hands are held the same way, 1 when both the palm axis and the palm face opposite ways. */
export function orientationDistance(a: HandDescriptor, b: HandDescriptor): number {
  return (2 - dot(a.axis, b.axis) - dot(a.normal, b.normal)) / 4;
}

/** The angle between two unit vectors, in degrees. */
export function angleBetween(a: Vec3, b: Vec3): number {
  return (Math.acos(Math.max(-1, Math.min(1, dot(a, b)))) * 180) / Math.PI;
}

export interface HandshapeMatch {
  label: string;
  confidence: number;
  distance: number;
}

export class HandshapeClassifier {
  private readonly templates: { label: string; descriptor: HandDescriptor }[];
  readonly options: MatchOptions;

  constructor(shapes: Record<string, Handshape>, options: Partial<MatchOptions> = {}) {
    this.options = { ...DEFAULT_MATCH, ...options };
    this.templates = Object.entries(shapes).map(([label, shape]) => ({ label, descriptor: describeHandshape(shape) }));
  }

  /** Candidates for a described hand, best first, confidences summing to 1. */
  match(hand: HandDescriptor): HandshapeMatch[] {
    const o = this.options;
    const scored = this.templates.map((t) => ({
      label: t.label,
      distance: shapeDistance(hand, t.descriptor, o.depthWeight) + o.orientationWeight * orientationDistance(hand, t.descriptor),
    }));
    const best = Math.min(...scored.map((s) => s.distance));
    const exp = scored.map((s) => Math.exp(-(s.distance - best) / o.temperature));
    const total = exp.reduce((a, b) => a + b, 0);
    return scored
      .map((s, i) => ({ ...s, confidence: exp[i]! / total }))
      .sort((a, b) => a.distance - b.distance);
  }

  /** Candidates for a camera hand; null when the hand cannot be described (degenerate). */
  classify(hand: Landmark[], aspect: number, isLeft: boolean): HandshapeMatch[] | null {
    const d = describeHand(cameraHandToViewer(hand, aspect, isLeft));
    return d ? this.match(d) : null;
  }
}
