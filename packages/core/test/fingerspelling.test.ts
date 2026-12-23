import { describe, expect, it } from "vitest";
import {
  ASE_ALPHABET,
  ASE_DIGITS,
  ASE_LETTERS,
  FingerspellRecognizer,
  FingerspellSynthesizer,
  HandshapeClassifier,
  describeHand,
  describeHandshape,
  handLandmarks,
  handSize,
  orientationDistance,
  recognizeCapture,
  rotate,
  shapeDistance,
  type SignCapture,
} from "../src/index.js";

const clipToCapture = (frames: SignCapture["frames"]): SignCapture => ({ frames, width: 720, height: 720 });

describe("parametric hand", () => {
  it("gives 21 finite landmarks with a unit palm for every letter", () => {
    for (const letter of ASE_LETTERS) {
      const pts = handLandmarks({ ...ASE_ALPHABET[letter]!, orientation: undefined });
      expect(pts).toHaveLength(21);
      expect(pts.flat().every(Number.isFinite)).toBe(true);
      expect(Math.hypot(...pts[9]!)).toBeCloseTo(1, 5);
    }
  });

  it("keeps every pair of static letters apart", () => {
    // J shares I's handshape by definition; every other pair must differ in shape or in how it is held
    const classifier = new HandshapeClassifier(ASE_ALPHABET);
    for (const letter of ASE_LETTERS) {
      if (letter === "J") continue;
      const ranked = classifier.match(describeHandshape(ASE_ALPHABET[letter]!)).filter((m) => m.label !== "J");
      expect(ranked[0]!.label, letter).toBe(letter);
      expect(ranked[1]!.distance, `${letter} vs ${ranked[1]!.label}`).toBeGreaterThan(0.004);
    }
  });

  it("describes a hand the same wherever it is, however large and however it is turned", () => {
    const pts = handLandmarks({ ...ASE_ALPHABET.V!, orientation: undefined });
    const a = describeHand(pts)!;
    const moved = pts.map((p) => rotate([p[0] * 3, p[1] * 3, p[2] * 3], [25, -40, 70])).map((p): [number, number, number] => [p[0] + 5, p[1] - 2, p[2] + 1]);
    const b = describeHand(moved)!;
    expect(shapeDistance(a, b)).toBeLessThan(1e-9);
    expect(shapeDistance(a, a)).toBe(0);
    // … while how it is turned is kept apart from its shape
    expect(orientationDistance(a, b)).toBeGreaterThan(0.1);
  });

  it("sizes a hand by its bones when the palm is seen edge-on", () => {
    // squash the palm toward the camera: the wrist ends up half as far from the knuckles
    const pts = handLandmarks({ ...ASE_ALPHABET.B!, orientation: undefined });
    const squashed = pts.map((p, i): [number, number, number] => (i === 0 ? [p[0], 0.5, p[2]] : p));
    expect(handSize(pts)).toBeCloseTo(1, 5);
    expect(handSize(squashed)).toBeCloseTo(1, 1);
  });
});

describe("fingerspelling round trip", () => {
  const synth = new FingerspellSynthesizer();
  const recognizer = new FingerspellRecognizer();

  const spell = async (text: string) => {
    const clip = await synth.synthesize({ language: "ase", text });
    return { clip, read: await recognizeCapture(recognizer, clipToCapture(clip.frames), "ase") };
  };

  it("reads back what the synthesizer spells", async () => {
    for (const word of ["OPEN", "SIGN", "WAVY", "QUICK", "FLEX", "BRAND"]) {
      const { read } = await spell(word);
      expect(read.text, word).toBe(word);
      expect(read.tokens[0]!.kind).toBe("fingerspell");
    }
  });

  it("reads doubled letters and traced letters", async () => {
    expect((await spell("HELLO")).read.text).toBe("HELLO");
    expect((await spell("JAZ")).read.text).toBe("JAZ");
    expect((await spell("JOY")).read.text).toBe("JOY");
    // D and I have traced twins (Z, J) but slide and settle like any other doubled letter
    for (const word of ["HIDDEN", "EDDIE", "SKIING"]) expect((await spell(word)).read.text, word).toBe(word);
    // a traced letter doubled: read back from the synthesizer, unchecked on real hands
    expect((await spell("JAZZ")).read.text).toBe("JAZZ");
  });

  it("does not take a hand turning to the next letter, or dropping to rest, for the wrist drawing a J", async () => {
    // I → G turns the palm right over, as a J does, but the hand does not dip and the handshape changes
    expect((await spell("SIGN")).read.text).toBe("SIGN");
    expect((await spell("BIG")).read.text).toBe("BIG");
    // a word ending in I: the hand then drops out of the picture, tipping over as it goes
    const { clip } = await spell("HI");
    const last = clip.frames.at(-1)!;
    const dropping = Array.from({ length: 12 }, (_, k) => ({
      t: last.t + (k + 1) * 33,
      rightHand: last.rightHand!.map((p) => rotate([p[0]! - 0.5, p[1]! - 0.62, p[2]!], [-8 * (k + 1), 0, 0])).map((p) => [p[0] + 0.5, p[1] + 0.62 + 0.06 * (k + 1), p[2]]),
    }));
    expect((await recognizeCapture(recognizer, clipToCapture([...clip.frames, ...dropping]), "ase")).text).toBe("HI");
  });

  it("offers other words the letters could have been", async () => {
    const { read } = await spell("SUN");
    const token = read.tokens[0]!;
    expect(token.gloss).toBe("SUN");
    // S, T and N are look-alikes; at least one of them shows up as a runner-up
    expect(token.alternatives!.length).toBeGreaterThan(0);
    expect(token.alternatives!.every((a) => a.gloss.length === 3 && a.gloss !== "SUN")).toBe(true);
  });

  it("reads a left hand with the same alphabet", async () => {
    const clip = await synth.synthesize({ language: "ase", text: "LEFT" });
    const mirrored = clip.frames.map((f) => ({ t: f.t, leftHand: f.rightHand!.map((p) => [1 - p[0]!, p[1]!, p[2]!]) }));
    expect((await recognizeCapture(recognizer, clipToCapture(mirrored), "ase")).text).toBe("LEFT");
  });

  it("marks which frames belong to which word and drops what it cannot spell", async () => {
    const { clip } = await spell("hi, you!");
    expect(clip.tokens.map((t) => t.gloss)).toEqual(["HI", "YOU"]);
    expect(clip.tokens[0]!.startFrame).toBe(0);
    expect(clip.tokens[1]!.endFrame).toBeLessThanOrEqual(clip.frames.length);
    expect(clip.frames.every((f) => f.rightHand!.length === 21)).toBe(true);
  });

  it("spells numbers digit by digit, and keeps the numbers of a time or a price apart", async () => {
    const { clip } = await spell("Meet at 15:30");
    expect(clip.tokens.map((t) => t.gloss)).toEqual(["MEET", "AT", "15", "30"]);
    expect((await spell("COVID-19 2nd 12.50")).clip.tokens.map((t) => t.gloss)).toEqual(["COVID19", "2ND", "12", "50"]);
    // every digit is a hand of its own
    const digits = new HandshapeClassifier(ASE_DIGITS);
    for (const [digit, shape] of Object.entries(ASE_DIGITS)) {
      const ranked = digits.match(describeHandshape(shape));
      expect(ranked[0]!.label).toBe(digit);
      expect(ranked[1]!.distance, `${digit} vs ${ranked[1]!.label}`).toBeGreaterThan(0.004);
    }
  });

  it("reports letters while they are being spelled", async () => {
    const clip = await synth.synthesize({ language: "ase", text: "CAB" });
    const seen: string[] = [];
    const session = recognizer.open({
      language: "ase",
      width: 720,
      height: 720,
      onPartial: (tokens) => seen.push(tokens.map((t) => t.gloss).join("")),
    });
    clip.frames.forEach((f) => session.push(f));
    await session.finish();
    // one token for the word so far, not one per letter
    expect(seen).toEqual(["C", "CA", "CAB"]);
  });
});
