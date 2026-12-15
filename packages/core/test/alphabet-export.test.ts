import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ASE_ALPHABET, ASE_MOTION, ASE_TURN } from "../src/fingerspelling/ase.js";
import { type Handshape, type Vec3, handLandmarks, norm, sub } from "../src/fingerspelling/hand.js";
import { DEFAULT_FINGERSPELL_SYNTHESIS } from "../src/fingerspelling/synthesizer.js";

/**
 * The engine server fingerspells with the same alphabet as the page (its `lexicon` engine spells
 * the words a lexicon lacks). The table lives here in TypeScript; the server reads this JSON
 * export of it, and its own port of the hand is checked against the landmarks exported with
 * each letter. This test fails when the committed export is stale; refresh it with
 *
 *   UPDATE_ALPHABET=1 pnpm exec vitest run packages/core/test/alphabet-export.test.ts
 */
const TARGET = fileURLToPath(new URL("../../../server/opensli_server/data/ase_alphabet.json", import.meta.url));

const round6 = (v: number) => Math.round(v * 1e6) / 1e6 + 0; // + 0: no negative zero in the file

/**
 * The hand's proportions, read off the hand itself (hand.ts keeps them private): with every
 * joint straight the landmarks are the knuckle positions and the bones laid end to end, and a
 * thumb bent a quarter turn from two different directions shows where a curling thumb heads.
 */
function handModel() {
  const straight = [0, 0, 0, 0] as [number, number, number, number];
  const pose = (thumb: [number, number, number, number]): Handshape => ({ thumb, index: straight, middle: straight, ring: straight, pinky: straight });
  const pts = handLandmarks(pose(straight));
  const bones = (i: number) => [0, 1, 2].map((j) => round6(norm(sub(pts[i + j + 1]!, pts[i + j]!))));
  const bent = (out: number): Vec3 => {
    const p = handLandmarks(pose([out, 0, 90, 0]));
    return sub(p[3]!, p[2]!);
  };
  const a = bent(0); // the curl direction with its y removed
  const b = bent(90); // … and with its x removed
  const curl: Vec3 = [a[0], (b[1] * a[2]) / b[2], a[2]];
  return {
    fingers: [5, 9, 13, 17].map((i) => ({ base: pts[i]!.map(round6), bones: bones(i) })),
    thumb: { base: pts[1]!.map(round6), bones: bones(1), curl: curl.map((v) => round6(v / norm(curl))) },
  };
}

function generate() {
  const { holdMs, transitionMs, traceMs, wordGapMs, doubleSlide } = DEFAULT_FINGERSPELL_SYNTHESIS;
  const letters: Record<string, unknown> = {};
  for (const [letter, shape] of Object.entries(ASE_ALPHABET)) {
    letters[letter] = {
      thumb: shape.thumb,
      index: shape.index,
      middle: shape.middle,
      ring: shape.ring,
      pinky: shape.pinky,
      orientation: shape.orientation ?? [0, 0, 0],
      // what handLandmarks() gives for this entry: the server's port must reproduce it
      landmarks: handLandmarks(shape).map((p) => p.map(round6)),
    };
  }
  return {
    language: "ase",
    generated: "by packages/core/test/alphabet-export.test.ts from packages/core/src/fingerspelling; do not edit",
    units: "angles in degrees; landmarks and motion in palm lengths, x toward the viewer's right, y up, z toward the viewer",
    timing: { holdMs, transitionMs, traceMs, wordGapMs, doubleSlide },
    hand: handModel(),
    letters,
    motion: ASE_MOTION,
    // how far the hand turns (pitch, yaw, roll) over a traced letter's stroke
    turn: ASE_TURN,
  };
}

describe("alphabet export for the engine server", () => {
  it("matches the committed server/opensli_server/data/ase_alphabet.json", () => {
    // through JSON so both sides are plain data (a table entry shared by two letters is two arrays in the file)
    const current = JSON.parse(JSON.stringify(generate()));
    if (process.env.UPDATE_ALPHABET === "1") {
      mkdirSync(dirname(TARGET), { recursive: true });
      // one line per letter, so a change to one handshape is a one-line diff
      const rows = (o: object) => `{\n${Object.entries(o).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(",\n")}\n }`;
      const text = JSON.stringify({ ...current, hand: 0, letters: 1, motion: 2, turn: 3 }, null, 1)
        .replace('"hand": 0', `"hand": ${rows(current.hand)}`)
        .replace('"letters": 1', `"letters": ${rows(current.letters)}`)
        .replace('"motion": 2', `"motion": ${rows(current.motion)}`)
        .replace('"turn": 3', `"turn": ${rows(current.turn)}`);
      writeFileSync(TARGET, text + "\n");
    }
    expect(existsSync(TARGET), "the export is missing; run with UPDATE_ALPHABET=1").toBe(true);
    expect(JSON.parse(readFileSync(TARGET, "utf8")), "stale export; run with UPDATE_ALPHABET=1").toEqual(current);
  });
});
