// The landmark model has to ship inside the extension: an extension page may not load code from a CDN.
import { cpSync, mkdirSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const from = dirname(createRequire(import.meta.url).resolve("@mediapipe/holistic/package.json"));
const to = join(here, "..", "dist", "mediapipe");
mkdirSync(to, { recursive: true });
const wanted = /\.(wasm|tflite|binarypb|data|js)$/;
// the camera runs at model complexity 1, which is the "full" body model; the other two are 30 MB unused
const unused = new Set(["holistic.js", "pose_landmark_heavy.tflite", "pose_landmark_lite.tflite"]);
let n = 0;
for (const file of readdirSync(from)) {
  if (!wanted.test(file) || unused.has(file)) continue;
  cpSync(join(from, file), join(to, file));
  n++;
}
console.log(`copied ${n} MediaPipe Holistic files to dist/mediapipe`);
