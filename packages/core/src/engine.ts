import type { SignCapture, SignClip, SignFrame, SignLanguage, SignToken, Transcript } from "./types.js";

/**
 * Engines are where models live. OpenSLI itself contains no model: a recognition engine turns
 * frames into tokens and a synthesis engine turns text or glosses into frames. An engine can run
 * in the page (the fingerspelling engines), behind an HTTP server (RemoteEngine) or anywhere else.
 */

export interface EngineInfo {
  id: string;
  languages: SignLanguage[];
  /** what the engine reads / produces: lexical signs, fingerspelling or both */
  kinds: ("sign" | "fingerspell")[];
  /** `streaming`: tokens appear while the signer signs. `utterance`: only after it ends. */
  latency: "streaming" | "utterance";
  /** the engine needs these parts in each frame */
  needs: ("pose" | "hands" | "face")[];
}

export interface SessionOptions {
  language: SignLanguage;
  /** camera frame size in pixels */
  width: number;
  height: number;
  /** called with the tokens read so far; may be revised by later calls */
  onPartial?: (tokens: SignToken[]) => void;
  signal?: AbortSignal;
}

/** One utterance being read. Frames go in as they are captured; `finish` settles the reading. */
export interface RecognitionSession {
  push(frame: SignFrame): void;
  /**
   * Optional: true while the engine sees the signer still producing input that hand movement
   * alone would not show — a held fingerspelled letter. The utterance is not ended meanwhile.
   */
  active?(): boolean;
  finish(): Promise<Transcript>;
  /** drop the utterance without reading it */
  cancel(): void;
}

export interface RecognitionEngine {
  readonly info: EngineInfo;
  open(options: SessionOptions): RecognitionSession;
}

export interface SynthesisRequest {
  language: SignLanguage;
  /** written-language text to sign … */
  text?: string;
  /** … or glosses already in signing order */
  glosses?: string[];
  signal?: AbortSignal;
}

export interface SynthesisEngine {
  readonly info: EngineInfo;
  synthesize(request: SynthesisRequest): Promise<SignClip>;
}

/** Read a whole capture in one go with any engine. */
export async function recognizeCapture(
  engine: RecognitionEngine,
  capture: SignCapture,
  language: SignLanguage,
  signal?: AbortSignal,
): Promise<Transcript> {
  const session = engine.open({ language, width: capture.width, height: capture.height, signal });
  for (const frame of capture.frames) session.push(frame);
  return session.finish();
}
