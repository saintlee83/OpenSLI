import type { Landmark } from "../types.js";
import { type Handshape, type Vec3, handLandmarks } from "./hand.js";

/**
 * Handshape matching. A hand (from the camera or from the parametric model) is described as the
 * camera sees it — projected onto the image plane — in a frame that moves, turns and scales with
 * the hand: the origin is the wrist, one axis runs from the wrist to the middle knuckle, and the
 * unit is the palm. Depth is not used: a webcam's hand depth is too noisy to tell letters apart,
 * and letters that differ by how the hand is turned (K / P, G / Q, U / H) differ in the image.
 * The in-plane direction of the hand is kept separately for the same reason.
 */
export interface HandDescriptor {
  /** the 21 landmarks in the hand frame: [across (viewer's right when the hand is upright), along], in palm units */
  local: [number, number][];
  /** unit vector in the image plane (x right, y up): where the wrist → middle knuckle axis points */
  heading: [number, number];
}

const WRIST = 0;
const INDEX_MCP = 5;
const MIDDLE_MCP = 9;
const PINKY_MCP = 17;
/** palm length / palm width of the model hand, so either can set the scale */
const PALM_ASPECT = 1.54;

/**
 * Describe 21 right-hand points given in viewer space (x right, y up, z toward the viewer).
 * The palm unit is the larger of the projected palm length and (scaled) palm width, so a hand
 * tipped toward the camera or turned sideways keeps its scale.
 */
export function describeHand(points: Vec3[]): HandDescriptor | null {
  if (points.length < 21) return null;
  const wrist = points[WRIST]!;
  const ax = points[MIDDLE_MCP]![0] - wrist[0];
  const ay = points[MIDDLE_MCP]![1] - wrist[1];
  const length = Math.hypot(ax, ay);
  const width = Math.hypot(points[INDEX_MCP]![0] - points[PINKY_MCP]![0], points[INDEX_MCP]![1] - points[PINKY_MCP]![1]);
  const size = Math.max(length, width * PALM_ASPECT);
  if (size < 1e-6 || length < size * 0.15) return null; // pointing straight at the camera
  const vx = ax / length;
  const vy = ay / length;
  const local = points.map((p): [number, number] => {
    const dx = p[0] - wrist[0];
    const dy = p[1] - wrist[1];
    return [(dx * vy - dy * vx) / size, (dx * vx + dy * vy) / size];
  });
  return { local, heading: [vx, vy] };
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
  /** weight of the orientation difference against the shape difference */
  orientationWeight: number;
  /** softmax temperature turning distances into confidences */
  temperature: number;
}

export const DEFAULT_MATCH: MatchOptions = { orientationWeight: 0.25, temperature: 0.02 };

/** per-landmark weights: fingertips and the thumb carry the letter; knuckles barely move */
const WEIGHT = [0, 1, 1.5, 2, 3, 0.2, 1, 1.5, 2.5, 0.2, 1, 1.5, 2.5, 0.2, 1, 1.5, 2.5, 0.2, 1, 1.5, 2.5];
const WEIGHT_SUM = WEIGHT.reduce((a, b) => a + b, 0);

export function shapeDistance(a: HandDescriptor, b: HandDescriptor): number {
  let sum = 0;
  for (let i = 0; i < 21; i++) {
    const p = a.local[i]!;
    const q = b.local[i]!;
    sum += WEIGHT[i]! * ((p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2);
  }
  return sum / WEIGHT_SUM;
}

/** 0 when two hands point the same way in the image, 1 when opposite. */
export function orientationDistance(a: HandDescriptor, b: HandDescriptor): number {
  return (1 - (a.heading[0] * b.heading[0] + a.heading[1] * b.heading[1])) / 2;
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
      distance: shapeDistance(hand, t.descriptor) + o.orientationWeight * orientationDistance(hand, t.descriptor),
    }));
    const best = Math.min(...scored.map((s) => s.distance));
    const exp = scored.map((s) => Math.exp(-(s.distance - best) / o.temperature));
    const total = exp.reduce((a, b) => a + b, 0);
    return scored
      .map((s, i) => ({ ...s, confidence: exp[i]! / total }))
      .sort((a, b) => a.distance - b.distance);
  }

  /** Candidates for a camera hand; null when the hand cannot be described (edge-on, degenerate). */
  classify(hand: Landmark[], aspect: number, isLeft: boolean): HandshapeMatch[] | null {
    const d = describeHand(cameraHandToViewer(hand, aspect, isLeft));
    return d ? this.match(d) : null;
  }
}

