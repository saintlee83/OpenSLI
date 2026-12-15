import { fetchServerInfo, type ServerInfo, type SignRecognitionResult, type Transcript } from "@opensli/core";
import { defineElements } from "@opensli/web";

defineElements();

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const lang = $<HTMLSelectElement>("lang");
const signIn = $("sign-in") as HTMLElementTagNameMap["sli-input"];
const signOut = $("sign-out") as HTMLElementTagNameMap["sli-output"];
const field = $<HTMLTextAreaElement>("field");
const editor = $("editor");
const tokens = $<HTMLOListElement>("tokens");
const interpret = $<HTMLInputElement>("interpret");
const continuous = $<HTMLInputElement>("continuous");
const sayText = $<HTMLInputElement>("say-text");
const outHint = $("out-hint");
const status = $("server-status");
const engines = [...document.querySelectorAll<HTMLInputElement>('input[name="in-engine"]')];

const SAMPLE: Record<string, string> = { ase: "HELLO WORLD", kvk: "버스 도착 시간을 알려주세요" };
let server: ServerInfo | null = null;
/** until the user picks a way to read, the page picks the most capable one available */
let userChose = false;

/** Reflect the chosen language and options onto the two elements, and disable what cannot work. */
function apply(): void {
  const language = lang.value;
  const recognizes = server?.recognition.some((r) => r.language === language) ?? false;
  const synthesizes = server?.synthesis.some((s) => s.language === language) ?? false;
  const inPage = language === "ase";

  for (const radio of engines) radio.disabled = radio.value === "fingerspell" ? !inPage : !recognizes;
  if (!userChose || engines.find((r) => r.checked)?.disabled) {
    const usable = engines.find((r) => !r.disabled);
    if (usable) usable.checked = true;
  }
  const chosen = engines.find((r) => r.checked && !r.disabled)?.value;
  interpret.disabled = !server?.interpretation || chosen === "fingerspell" || !chosen;

  signIn.setAttribute("lang", language);
  signIn.toggleAttribute("continuous", continuous.checked);
  signIn.toggleAttribute("interpret", interpret.checked && !interpret.disabled);
  if (chosen === "fingerspell" || !chosen) {
    signIn.setAttribute("engine", "fingerspell");
  } else {
    signIn.setAttribute("engine", chosen === "auto" ? "auto" : "remote");
    signIn.setAttribute("mode", chosen === "word" ? "word" : "continuous");
    signIn.setAttribute("server", "");
  }

  signOut.setAttribute("lang", language);
  if (synthesizes) {
    signOut.setAttribute("engine", "remote");
    signOut.setAttribute("server", "");
    outHint.textContent = "Signs from the server's lexicon, joined into one motion; words it lacks are fingerspelled.";
  } else if (inPage) {
    signOut.setAttribute("engine", "fingerspell");
    outHint.textContent = "Fingerspelled by a generated hand, in the page. Signs for whole words need a synthesis engine on the server.";
  } else {
    signOut.setAttribute("engine", "remote");
    outHint.textContent = "This language needs a synthesis engine on the server, and none is configured.";
  }
  sayText.placeholder = SAMPLE[language] ?? "";
}

function showTokens(transcript: Transcript): void {
  tokens.replaceChildren(
    ...transcript.tokens.map((t) => {
      const li = document.createElement("li");
      li.textContent = `${t.gloss} — ${(t.confidence * 100).toFixed(0)}%${t.kind === "fingerspell" ? " (fingerspelled)" : ""}`;
      if (t.alternatives?.length) {
        const alt = document.createElement("span");
        alt.className = "alt";
        alt.textContent = `  also: ${t.alternatives.slice(0, 3).map((a) => `${a.gloss} ${(a.confidence * 100).toFixed(0)}%`).join(", ")}`;
        li.append(alt);
      }
      return li;
    }),
  );
}

signIn.addEventListener("result", (e) => {
  const result = (e as CustomEvent<SignRecognitionResult>).detail;
  if (result.isFinal) showTokens(result.transcript);
});
signIn.addEventListener("correct", (e) => showTokens((e as CustomEvent<Transcript>).detail));
signIn.addEventListener("undo", () => tokens.replaceChildren());
for (const el of engines) el.addEventListener("change", () => (userChose = true));
for (const el of [lang, interpret, continuous, ...engines]) el.addEventListener("change", apply);
// what is signed goes into whichever of the two fields was used last
field.addEventListener("focus", () => (signIn.targetElement = null));
editor.addEventListener("focus", () => (signIn.targetElement = editor));

$<HTMLFormElement>("say").addEventListener("submit", (e) => {
  e.preventDefault();
  signOut.cancel();
  signOut.speak(sayText.value.trim() || sayText.placeholder);
});
$("say-field").addEventListener("click", () => {
  const text = field.value.trim();
  if (!text) return field.focus();
  signOut.cancel();
  signOut.speak(text);
});

apply();
fetchServerInfo()
  .then((info) => {
    server = info;
    const parts = [
      ...info.recognition.map((r) => `${r.language} recognition (${r.glosses.toLocaleString()} glosses)`),
      ...info.synthesis.map((s) => `${s.language} synthesis`),
    ];
    status.textContent = parts.length ? `Server: ${parts.join(" · ")}` : "Server: connected, no engines configured";
  })
  .catch(() => {
    status.textContent = "No OpenSLI server — ASL fingerspelling works in the page without one.";
  })
  .finally(apply);
