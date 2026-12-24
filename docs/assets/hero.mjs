// Draws hero.svg and hero-still.svg: the fingerspelling engine spelling the project's name.
//   pnpm build && node docs/assets/hero.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { FingerspellSynthesizer } from "../../packages/core/dist/index.js";

const file = (name) => new URL(name, import.meta.url);
const clip = await new FingerspellSynthesizer().synthesize({ language: "ase", text: "OPENSLI" });
const { startFrame, endFrame } = clip.tokens[0];
const frames = clip.frames.slice(startFrame, endFrame).filter((_, i, all) => i % 2 === 0 || i === all.length - 1);
const spelling = (endFrame - startFrame) / clip.fps;
const total = spelling + 2.2; // the finished word stays up this long

// the hand, as the canvas renderer joins it: palm, then thumb and fingers, then the 21 landmarks
const at = ([x, y]) => `${Math.round(1060 + (x - 0.6) * 860)} ${Math.round(200 + (y - 0.54) * 860)}`;
const line = (...ids) => (f) => "M" + ids.map((i) => at(f.rightHand[i])).join("L");
const PARTS = [
  [(f) => line(0, 5, 9, 13, 17)(f) + "Z", 'fill="#1d3f9e" stroke="#1d3f9e" stroke-width="26"'],
  ...[[0, 1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16], [17, 18, 19, 20]].map((ids) => [line(...ids), 'stroke="#4f8bff" stroke-width="20"']),
  [(f) => f.rightHand.map((p) => `M${at(p)}h0`).join(""), 'stroke="#dbe7ff" stroke-width="9"'],
];

// the wordmark, drawn with the same round stroke; its I is the text cursor of the logo
const LETTERS = [
  [0, "M29 4.5C14 4.5 4.5 15 4.5 30S14 55.5 29 55.5S53.5 45 53.5 30S44 4.5 29 4.5Z"],
  [71, "M4.5 19.5V74M4.5 37.5A18 18 0 1 1 40.5 37.5A18 18 0 1 1 4.5 37.5Z"],
  [128, "M5 37.5H40.5A18 18 0 1 0 36 49.4"],
  [184, "M4.5 19.5V55.5M4.5 36C4.5 26 11 19.5 20 19.5S35.5 26 35.5 36V55.5"],
  [237, "M38 13C35 7.5 29 4.5 21.5 4.5C12 4.5 5.5 9.5 5.5 17C5.5 35 39.5 24.5 39.5 42.5C39.5 50.5 32 55.5 22 55.5C13.5 55.5 7 52 4 46"],
  [294, "M4.5 4.5V55.5H34"],
  [344, "M14 4.5V55.5M4.5 4.5H23.5M4.5 55.5H23.5"],
];

function draw(animated) {
  const key = (i) => ((i / (frames.length - 1)) * spelling) / total;
  const timing = `dur="${total.toFixed(2)}s" repeatCount="3" fill="freeze"`;
  const hand = PARTS.map(([d, style]) => {
    const values = [...frames, frames.at(-1)].map(d).join(";");
    const times = [...frames.map((_, i) => key(i).toFixed(4)), 1].join(";");
    return `<path d="${d(frames.at(-1))}" ${style}>${animated ? `<animate attributeName="d" ${timing} keyTimes="${times}" values="${values}"/>` : ""}</path>`;
  });
  const word = LETTERS.map(([x, d], i) => {
    const start = ((i * (spelling + 1 / 6)) / LETTERS.length / total).toFixed(4);
    const lit = i === LETTERS.length - 1 ? "#ffc233" : "#fff";
    const light = animated && i > 0 ? `<animate attributeName="opacity" calcMode="discrete" ${timing} keyTimes="0;${start}" values="0;1"/>` : "";
    return `<g transform="translate(${x})"><path d="${d}" stroke="#2b3a5c"/><path d="${d}" stroke="${lit}">${light}</path></g>`;
  });
  const logo = readFileSync(file("logo.svg"), "utf8").replace("<svg ", '<svg x="96" y="140" width="120" height="120" ');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 400" role="img" aria-label="OpenSLI, with a hand fingerspelling its name">
<rect width="1280" height="400" rx="28" fill="#0b1120"/>
${logo.trim()}
<g fill="none" stroke-linecap="round" stroke-linejoin="round">
<g transform="translate(252 148) scale(1.45)" stroke-width="9">${word.join("\n")}</g>
${hand.join("\n")}
</g>
</svg>
`;
}

writeFileSync(file("hero.svg"), draw(true));
writeFileSync(file("hero-still.svg"), draw(false));
