import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ASE_ALPHABET } from "../src/fingerspelling/ase.js";
import { HandshapeClassifier, describeHand } from "../src/fingerspelling/classify.js";
import type { Vec3 } from "../src/fingerspelling/hand.js";

/**
 * Optional check against real recordings, which are not in this repository: set
 * OPENSLI_ASE_REF to a JSON file `{ "A": { hands: { RIGHT_HAND_LANDMARKS: { frames: [[[x,y,z]×21]…] } } }, … }`
 * with x and y in pixels and z, the depth, in the same unit (MediaPipe's z times the frame
 * width; the matcher needs it). docs/ASSETS.md says which recordings the table was measured on.
 */
const ref = process.env.OPENSLI_ASE_REF;
const STATIC: Record<string, string> = { J: "I", Z: "Z" };

describe.skipIf(!ref || !existsSync(ref))("ASL alphabet against reference recordings", () => {
  it("reads the held letters", () => {
    const data = JSON.parse(readFileSync(ref!, "utf8")) as Record<string, { hands: Record<string, { frames?: number[][][] }> }>;
    const classifier = new HandshapeClassifier(ASE_ALPHABET);
    const mirror = process.env.OPENSLI_ASE_MIRROR === "1";
    let right = 0;
    const lines: string[] = [];
    const letters = Object.keys(data).sort();
    for (const letter of letters) {
      const frames = data[letter]!.hands.RIGHT_HAND_LANDMARKS?.frames ?? [];
      // the held part of a clip is its middle; the ends are the hand rising and falling
      const held = frames.slice(Math.floor(frames.length * 0.35), Math.ceil(frames.length * 0.65));
      const votes = new Map<string, number>();
      for (const f of held) {
        const pts = f.map((p): Vec3 => [mirror ? -p[0]! : p[0]!, -p[1]!, -p[2]!]);
        const d = describeHand(pts);
        if (!d) continue;
        const top = classifier.match(d)[0]!.label;
        votes.set(top, (votes.get(top) ?? 0) + 1);
      }
      const ranked = [...votes.entries()].sort((a, b) => b[1] - a[1]);
      const want = STATIC[letter] ?? letter;
      const got = ranked[0]?.[0] ?? "-";
      const ok = got === want || (want === "I" && got === "J") || (want === "Z" && got === "D");
      if (ok) right++;
      lines.push(`${ok ? "ok " : "MISS"} ${letter} -> ${ranked.map(([l, n]) => `${l}:${n}`).join(" ")}`);
    }
    console.log(lines.join("\n") + `\n${right}/${letters.length}`);
    expect(right).toBeGreaterThanOrEqual(Number(process.env.OPENSLI_ASE_MIN ?? 0));
  });
});
