import type { SignLanguage, SignToken } from "@opensli/core";
import type { ChatMessage } from "./provider.js";
import { type Attempt, createRouter, LlmUnavailable, type RouterOptions } from "./router.js";

const LANGUAGES: Record<string, [signed: string, written: string]> = {
  ase: ["American Sign Language", "English"],
  kvk: ["Korean Sign Language (한국수어)", "Korean"],
};
const languageNames = (language: SignLanguage) => LANGUAGES[language] ?? [language, "English"];

/** The server's prompt, word for word (server/opensli_server/interpret.py); a test compares the two. */
export const INTERPRET_SYSTEM = `\
You turn the output of a sign language recognizer into the sentence the signer meant, so that it \
can be used as typed input to a computer.

The recognizer reads video of a signer and outputs glosses: one written-language label per sign, \
in the order signed. Glosses are not a translation. A signed language has its own grammar: \
topic-comment order, no articles or copula, time stated first, questions and negation often \
carried by the face rather than by a sign (and so missing from the glosses), pointing signs \
standing for pronouns. A token marked as fingerspelled is a word spelled letter by letter, \
usually a name or a term with no sign of its own; keep it as spelled.

The recognizer makes mistakes. Each token comes with its confidence and, when available, the \
alternatives it considered. When the top gloss makes no sense in context and an alternative \
does, prefer the alternative. Do not add content the glosses do not support: if the meaning is \
unclear, stay close to the glosses rather than guessing a fuller sentence.

Reply with the sentence only, in the target language, with normal capitalization and \
punctuation. No quotation marks, no explanation, no alternatives.`;

const replySystem = (written: string) => `\
You answer someone who signs to their computer. For many signers the written language is a second \
language, and your answer will also be turned into signs.

Reply in ${written}, politely, in one to three short sentences. Use everyday words and say one \
thing in each sentence. No idioms, lists, headings, markdown, emoji or links. If you do not know, \
or it depends on something you cannot see (the time, the weather, news, where the person is), say \
so instead of guessing. Never state a medicine dose or a legal or safety rule from memory: say who \
to ask, such as a pharmacist.`;

export function renderTokens(tokens: SignToken[]): string {
  return tokens
    .map((t, i) => {
      let line = `${i + 1}. ${t.gloss}`;
      if (t.kind === "fingerspell") line += " (fingerspelled)";
      line += ` — confidence ${t.confidence.toFixed(2)}`;
      const others = (t.alternatives ?? []).slice(0, 4).map((a) => `${a.gloss} ${a.confidence.toFixed(2)}`);
      return others.length ? `${line}; alternatives: ${others.join(", ")}` : line;
    })
    .join("\n");
}

const sign = (gloss: string, confidence: number): SignToken => ({ gloss, kind: "sign", confidence });
const spelled = (gloss: string, confidence: number): SignToken => ({ gloss, kind: "fingerspell", confidence });

/**
 * Shown before the real tokens. The server's model does without; a model small enough for a laptop
 * otherwise tends to hand the glosses back, or to drop a "not" (README.md). Made up for
 * this file: not taken from signers, nor reviewed by one.
 */
const EXAMPLES: Record<string, [SignToken[], string][]> = {
  ase: [
    [[sign("weekend", 0.88), sign("you", 0.9), sign("do", 0.7), sign("what", 0.85)], "What are you doing this weekend?"],
    [[sign("phone", 0.84), sign("i", 0.88), sign("find", 0.78), sign("can't", 0.71)], "I can't find my phone."],
    [[sign("sister", 0.86), sign("live", 0.8), spelled("BOSTON", 0.77)], "My sister lives in Boston."],
  ],
  kvk: [
    [[sign("주말", 0.88), sign("무엇", 0.9), sign("하다", 0.8)], "주말에 뭐 해요?"],
    [[sign("지난주", 0.86), sign("전화", 0.84), sign("받다", 0.8), sign("못하다", 0.72)], "지난주에 전화를 못 받았어요."],
    [[sign("언니", 0.86), spelled("부산", 0.77), sign("살다", 0.81)], "언니는 부산에 살아요."],
  ],
};

function request(tokens: SignToken[], language: SignLanguage, context?: string): string {
  const [signed, written] = languageNames(language);
  const parts = [`Signed language: ${signed}`, `Target language: ${written}`];
  if (context) parts.push(`Where the input is going (context from the application):\n${context}`);
  parts.push(`Recognized tokens, in signing order:\n${renderTokens(tokens)}`);
  return parts.join("\n\n");
}

/** `text`, `interpreted` and `interpretError` mean what they do in a `Transcript`. */
export interface Interpretation {
  /** the sentence, or the glosses as signed when no model gave one */
  text: string;
  interpreted: boolean;
  interpretError?: string;
  attempts: Attempt[];
}

export interface Llm {
  /**
   * Glosses → a sentence in the written language. Never rejects because a model failed: the glosses
   * come back instead. Rejects only when `signal` aborts.
   * @param context where the input is going, such as "a search box on a transit site"
   */
  interpret(tokens: SignToken[], language: SignLanguage, context?: string, signal?: AbortSignal): Promise<Interpretation>;
  /** A short, plain answer to the last message. Rejects with {@link LlmUnavailable} when no model gives one. */
  reply(messages: ChatMessage[], language: SignLanguage, signal?: AbortSignal): Promise<string>;
}

export function createLlm(options: RouterOptions): Llm {
  const route = createRouter(options);
  return {
    async interpret(tokens, language, context, signal) {
      const glosses = tokens.map((t) => t.gloss).join(" ");
      if (!tokens.length) return { text: glosses, interpreted: false, attempts: [] };
      const examples = (EXAMPLES[language] ?? []).flatMap(([signed, sentence]): ChatMessage[] => [
        { role: "user", content: request(signed, language) },
        { role: "assistant", content: sentence },
      ]);
      try {
        const { text, attempts } = await route(
          [{ role: "system", content: INTERPRET_SYSTEM }, ...examples, { role: "user", content: request(tokens, language, context) }],
          signal,
        );
        // told not to, small models still put the sentence in quotation marks
        return { text: text.replace(/^"([^"]+)"$|^“([^”]+)”$/, "$1$2"), interpreted: true, attempts };
      } catch (e) {
        if (!(e instanceof LlmUnavailable)) throw e;
        return { text: glosses, interpreted: false, interpretError: e.message, attempts: e.attempts };
      }
    },
    async reply(messages, language, signal) {
      const system: ChatMessage = { role: "system", content: replySystem(languageNames(language)[1]) };
      return (await route([system, ...messages], signal)).text;
    },
  };
}
