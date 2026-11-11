import { describe, expect, it } from "vitest";
import {
  ASE_ALPHABET,
  ASE_LETTERS,
  FingerspellRecognizer,
  FingerspellSynthesizer,
  HandshapeClassifier,
  describeHandshape,
  handLandmarks,
  recognizeCapture,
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
    // J shares I's handshape by definition; every other pair must differ in shape or in heading
    const classifier = new HandshapeClassifier(ASE_ALPHABET);
    for (const letter of ASE_LETTERS) {
      if (letter === "J") continue;
      const ranked = classifier.match(describeHandshape(ASE_ALPHABET[letter]!)).filter((m) => m.label !== "J");
      expect(ranked[0]!.label, letter).toBe(letter);
      expect(ranked[1]!.distance, `${letter} vs ${ranked[1]!.label}`).toBeGreaterThan(0.004);
    }
  });

  it("describes a hand the same wherever and however large it is", () => {
    const pts = handLandmarks(ASE_ALPHABET.V!);
    const a = describeHandshape(ASE_ALPHABET.V!);
    const moved = pts.map((p): [number, number, number] => [p[0] * 3 + 5, p[1] * 3 - 2, p[2] * 3]);
    const classifier = new HandshapeClassifier({ V: ASE_ALPHABET.V! });
    const cam = moved.map((p) => [p[0], -p[1], -p[2]]);
    const m = classifier.classify(cam, 1, false)!;
    expect(m[0]!.distance).toBeLessThan(1e-9);
    expect(shapeDistance(a, a)).toBe(0);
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
    // known limit: a traced letter doubled (the ZZ of JAZZ) reads as one, the two traces being one movement
    expect((await spell("JAZZ")).read.text).toBe("JAZ");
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
    expect(seen).toEqual(["C", "CA", "CAB"]);
  });
});
