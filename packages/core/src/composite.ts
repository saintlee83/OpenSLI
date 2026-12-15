import type { EngineInfo, RecognitionEngine, RecognitionSession, SessionOptions } from "./engine.js";
import type { FingerspellSession } from "./fingerspelling/recognizer.js";
import type { SignToken, Transcript } from "./types.js";

/** A recognition engine whose sessions can say how much of an utterance was fingerspelling. */
export interface SpellingEngine extends RecognitionEngine {
  open(options: SessionOptions): FingerspellSession;
}

export interface CompositeOptions {
  /**
   * The utterance is taken as fingerspelling when letters were being held for at least this share
   * of the time a hand was in view. On recordings of signers, held letters come out around 0.6
   * and isolated signs near 0; with `minLetters` 2, one sign clip in 120 was taken for spelling.
   */
  spellingShare: number;
  /**
   * … and at least this many letters were read. A lone held handshape is as likely a sign as a
   * letter (many signs hold one), so by default a single letter is left to the sign engine.
   */
  minLetters: number;
}

export const DEFAULT_COMPOSITE: CompositeOptions = { spellingShare: 0.35, minLetters: 2 };

/**
 * Signs and fingerspelling through one engine, so that a signer does not have to say which is
 * coming. Every utterance goes to both: the fingerspelling engine reads it as it happens, and
 * when the utterance ends it is taken as spelling if it was mostly held letters, and handed to
 * the sign engine otherwise. An utterance that was spelled never reaches the sign engine — with
 * a remote one, nothing is sent.
 *
 * One utterance is one or the other. A sentence that mixes signs with a spelled name has to be
 * signed as separate utterances (lower the hands in between) for now.
 */
export class CompositeRecognizer implements RecognitionEngine {
  readonly info: EngineInfo;
  readonly options: CompositeOptions;

  constructor(
    private readonly spelling: SpellingEngine,
    private readonly signs: RecognitionEngine,
    options: Partial<CompositeOptions> = {},
  ) {
    this.options = { ...DEFAULT_COMPOSITE, ...options };
    this.info = {
      id: `${signs.info.id}+${spelling.info.id}`,
      languages: signs.info.languages.filter((l) => spelling.info.languages.includes(l)),
      kinds: ["sign", "fingerspell"],
      latency: "streaming",
      needs: [...new Set([...signs.info.needs, ...spelling.info.needs])],
    };
  }

  open(options: SessionOptions): RecognitionSession {
    const o = this.options;
    let lastPartial: SignToken[] | null = null;
    const isSpelling = (s: FingerspellSession) => s.letters.length >= o.minLetters && s.spellingShare >= o.spellingShare;
    const spelling = this.spelling.open({
      ...options,
      // letters are shown while they are read only once the utterance looks like spelling
      onPartial: (tokens) => {
        lastPartial = tokens;
        if (isSpelling(spelling)) options.onPartial?.(tokens);
      },
    });
    const signs = this.signs.open(options);
    return {
      push: (frame) => {
        spelling.push(frame);
        signs.push(frame);
        // an utterance that only now turned out to be spelling shows what has been read so far
        if (lastPartial && isSpelling(spelling)) {
          options.onPartial?.(lastPartial);
          lastPartial = null;
        }
      },
      active: () => spelling.active() || (signs.active?.() ?? false),
      finish: async (): Promise<Transcript> => {
        const spelled = await spelling.finish();
        if (spelled.tokens.length > 0 && isSpelling(spelling)) {
          signs.cancel();
          return spelled;
        }
        return signs.finish();
      },
      cancel: () => {
        spelling.cancel();
        signs.cancel();
      },
    };
  }
}
