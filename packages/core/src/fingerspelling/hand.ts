/**
 * A parametric hand: joint angles in, the 21 MediaPipe hand landmarks out.
 *
 * One table of handshapes ({@link ./ase.ts}) drives both directions of the interface: the
 * synthesizer poses this hand to fingerspell, and the recognizer matches a camera hand against
 * the same poses. The hand is a model, not a recording; its proportions are those of hands as
 * MediaPipe reports them (see FINGERS below).
 *
 * Model space is right-handed and describes a RIGHT hand: x toward the thumb side, y along the
 * extended fingers, z out of the palm. In the neutral orientation the palm faces the viewer with
 * the fingers up, so for a viewer facing the signer +x is the viewer's right. One unit is the
 * palm length (wrist to middle knuckle).
 */

export type Vec3 = [number, number, number];

/** A finger: flexion at the knuckle, middle and end joints, and sideways spread; degrees. Spread
 * is positive toward the thumb. */
export type FingerPose = [mcp: number, pip: number, dip: number, spread: number];

/**
 * The thumb: `out` swings its base away from the fingers in the palm plane (0 along the fingers,
 * 90 straight out to the side), `front` lifts it in front of the palm, `mcp` / `ip` curl it
 * across the palm. Degrees.
 */
export type ThumbPose = [out: number, front: number, mcp: number, ip: number];

/** Orientation of the whole hand, degrees, applied as roll · yaw · pitch from neutral: `pitch`
 * tips the fingers toward the viewer, `yaw` turns the palm sideways, `roll` tilts the fingers
 * toward the viewer's left (counter-clockwise as seen by the viewer). */
export type Orientation = [pitch: number, yaw: number, roll: number];

export interface Handshape {
  thumb: ThumbPose;
  index: FingerPose;
  middle: FingerPose;
  ring: FingerPose;
  pinky: FingerPose;
  orientation?: Orientation;
}

const RAD = Math.PI / 180;

export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const norm = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);
export function unit(a: Vec3): Vec3 {
  const n = norm(a);
  return n > 1e-9 ? scale(a, 1 / n) : [0, 0, 0];
}

/**
 * Knuckle positions and bone lengths of the model hand (palm length = 1). These are the
 * proportions MediaPipe gives real hands — medians over many signers' landmarks, measured in the
 * palm's own frame — rather than anatomical ones, because the recognizer compares this hand with
 * MediaPipe's output. (MediaPipe draws the first finger bones about 15% shorter than anatomy.)
 */
const FINGERS: { base: Vec3; bones: [number, number, number] }[] = [
  { base: [0.23, 1.0, 0.02], bones: [0.39, 0.25, 0.21] }, // index
  { base: [0.0, 1.0, 0], bones: [0.43, 0.28, 0.23] }, // middle
  { base: [-0.22, 0.91, 0], bones: [0.39, 0.26, 0.21] }, // ring
  { base: [-0.43, 0.77, 0.02], bones: [0.3, 0.2, 0.17] }, // pinky
];
const THUMB_BASE: Vec3 = [0.26, 0.25, 0.12];
const THUMB_BONES: [number, number, number] = [0.44, 0.33, 0.27];
/**
 * Lengths of the hand that do not change with its pose, as landmark paths and their length in
 * palm lengths: the palm, the knuckle line, the thumb and the four fingers. Whichever of them the
 * camera sees least foreshortened tells how large a hand is (classify.ts).
 */
export const HAND_CHAINS: readonly { path: readonly number[]; length: number }[] = [
  { path: [0, 9], length: norm(FINGERS[1]!.base) },
  { path: [5, 17], length: norm(sub(FINGERS[0]!.base, FINGERS[3]!.base)) },
  { path: [1, 2, 3, 4], length: THUMB_BONES[0] + THUMB_BONES[1] + THUMB_BONES[2] },
  ...FINGERS.map((f, i) => ({ path: [5 + 4 * i, 6 + 4 * i, 7 + 4 * i, 8 + 4 * i], length: f.bones[0] + f.bones[1] + f.bones[2] })),
];

/** the direction a curling thumb heads for: across the palm, slightly in front of it */
const THUMB_CURL: Vec3 = unit([-1, 0.1, 0.25]);
const Z: Vec3 = [0, 0, 1];

/** `d` turned by `angle` toward `target` (both unit vectors). */
function turnToward(d: Vec3, target: Vec3, angle: number): Vec3 {
  const ortho = unit(sub(target, scale(d, dot(target, d))));
  return unit(add(scale(d, Math.cos(angle)), scale(ortho, Math.sin(angle))));
}

function fingerPoints(base: Vec3, bones: [number, number, number], pose: FingerPose): Vec3[] {
  const a = pose[3] * RAD;
  const d0: Vec3 = [Math.sin(a), Math.cos(a), 0];
  // flexing turns the finger out of the palm plane (+z) and then back down toward the wrist
  const dir = (flex: number): Vec3 => add(scale(d0, Math.cos(flex)), scale(Z, Math.sin(flex)));
  const out: Vec3[] = [base];
  let p = base;
  let flex = 0;
  for (let j = 0; j < 3; j++) {
    flex += pose[j]! * RAD;
    p = add(p, scale(dir(flex), bones[j]!));
    out.push(p);
  }
  return out;
}

function thumbPoints(pose: ThumbPose): Vec3[] {
  const out = pose[0] * RAD;
  const front = pose[1] * RAD;
  let d: Vec3 = [Math.sin(out) * Math.cos(front), Math.cos(out) * Math.cos(front), Math.sin(front)];
  const pts: Vec3[] = [THUMB_BASE];
  let p = add(THUMB_BASE, scale(d, THUMB_BONES[0]));
  pts.push(p);
  d = turnToward(d, THUMB_CURL, pose[2] * RAD);
  p = add(p, scale(d, THUMB_BONES[1]));
  pts.push(p);
  d = turnToward(d, THUMB_CURL, pose[3] * RAD);
  p = add(p, scale(d, THUMB_BONES[2]));
  pts.push(p);
  return pts;
}

export function rotate(p: Vec3, o: Orientation): Vec3 {
  const [pitch, yaw, roll] = [o[0] * RAD, o[1] * RAD, o[2] * RAD];
  let [x, y, z] = p;
  // pitch about x: +y turns toward +z (fingers tip toward the viewer)
  [y, z] = [y * Math.cos(pitch) - z * Math.sin(pitch), y * Math.sin(pitch) + z * Math.cos(pitch)];
  // yaw about y
  [x, z] = [x * Math.cos(yaw) + z * Math.sin(yaw), -x * Math.sin(yaw) + z * Math.cos(yaw)];
  // roll about z
  [x, y] = [x * Math.cos(roll) - y * Math.sin(roll), x * Math.sin(roll) + y * Math.cos(roll)];
  return [x, y, z];
}

/**
 * The 21 landmarks of a right hand in model space, in MediaPipe order (0 wrist, 1-4 thumb,
 * 5-8 index, 9-12 middle, 13-16 ring, 17-20 pinky), with the hand's orientation applied.
 */
export function handLandmarks(shape: Handshape): Vec3[] {
  const pts: Vec3[] = [[0, 0, 0], ...thumbPoints(shape.thumb)];
  const poses = [shape.index, shape.middle, shape.ring, shape.pinky];
  FINGERS.forEach((f, i) => pts.push(...fingerPoints(f.base, f.bones, poses[i]!)));
  const o = shape.orientation;
  return o ? pts.map((p) => rotate(p, o)) : pts;
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
function lerpAngles<T extends number[]>(a: T, b: T, t: number): T {
  return a.map((v, i) => lerp(v, b[i]!, t)) as T;
}

/** The handshape a fraction `t` of the way from `a` to `b`, joint angle by joint angle. */
export function blendHandshapes(a: Handshape, b: Handshape, t: number): Handshape {
  return {
    thumb: lerpAngles(a.thumb, b.thumb, t),
    index: lerpAngles(a.index, b.index, t),
    middle: lerpAngles(a.middle, b.middle, t),
    ring: lerpAngles(a.ring, b.ring, t),
    pinky: lerpAngles(a.pinky, b.pinky, t),
    orientation: lerpAngles<Orientation>(a.orientation ?? [0, 0, 0], b.orientation ?? [0, 0, 0], t),
  };
}

/** The bones of a MediaPipe hand as landmark index pairs, for drawing. */
export const HAND_BONES: readonly [number, number][] = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
];
