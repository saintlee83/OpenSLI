import type {
  EngineInfo,
  RecognitionEngine,
  RecognitionSession,
  SessionOptions,
  SynthesisEngine,
  SynthesisRequest,
} from "./engine.js";
import type { FaceLayout, SignCapture, SignClip, SignFrame, SignLanguage, SignToken, Transcript } from "./types.js";
import { FACE_V2_INDICES } from "./types.js";

/** `GET /v1/info` of an OpenSLI server (docs/PROTOCOL.md). */
export interface ServerInfo {
  protocol: string;
  recognition: { language: SignLanguage; model: string; kinds: string[]; glosses: number; modes: string[] }[];
  synthesis: { language: SignLanguage; engine: string; kinds: string[]; glosses: number }[];
  interpretation: boolean;
}

export interface RemoteOptions {
  /** server base URL, e.g. `http://localhost:8200`; default: same origin */
  baseUrl?: string;
  fetch?: typeof fetch;
  headers?: Record<string, string>;
  /** give up on a request after this long, in ms (default 30000) */
  timeoutMs?: number;
}

/** How a server should read an utterance: one sign, or a sequence of them. */
export type RecognizeMode = "word" | "continuous";

export interface RemoteRecognizeOptions extends RemoteOptions {
  mode?: RecognizeMode;
  /** ask the server to also turn the glosses into a sentence (needs an LLM on the server) */
  interpret?: boolean;
  /** where the text is going ("a search box on a transit site"), to help write that sentence; asked for at each reading */
  context?: () => string | undefined;
  /** how many candidates to return per token */
  topK?: number;
}

const round4 = (v: number) => Math.round(v * 1e4) / 1e4;

/** A frame as it goes over the wire: 4 decimals, the face cut to the 132 points models read. */
export function packFrame(frame: SignFrame): SignFrame {
  const pts = (ls: number[][] | undefined, dims: number) => ls?.map((l) => l.slice(0, dims).map(round4));
  const face =
    frame.face && frame.face.length >= 468
      ? FACE_V2_INDICES.map((i) => frame.face![i]!.slice(0, 2).map(round4))
      : pts(frame.face, 2);
  const out: SignFrame = { t: Math.round(frame.t) };
  const pose = pts(frame.pose, 4);
  const leftHand = pts(frame.leftHand, 2);
  const rightHand = pts(frame.rightHand, 2);
  if (pose) out.pose = pose;
  if (leftHand) out.leftHand = leftHand;
  if (rightHand) out.rightHand = rightHand;
  if (face) out.face = face;
  return out;
}

const named = (name: string, message: string) => Object.assign(new Error(message), { name });

/** Rejects with a `TimeoutError` when the server takes too long, a `NetworkError` when it cannot be reached, and an error with its `status` when it refuses. */
async function call<T>(o: RemoteOptions, path: string, init?: RequestInit): Promise<T> {
  const timeoutMs = o.timeoutMs ?? 30_000;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  try {
    return await exchange<T>(o, path, { ...init, signal });
  } catch (e) {
    if (init?.signal?.aborted) throw e;
    if (timeout.aborted) throw named("TimeoutError", `The OpenSLI server did not answer within ${timeoutMs / 1000} s.`);
    if (e instanceof TypeError) throw named("NetworkError", "Could not reach the OpenSLI server."); // how fetch says so
    throw e;
  }
}

async function exchange<T>(o: RemoteOptions, path: string, init: RequestInit): Promise<T> {
  const f = o.fetch ?? fetch;
  const res = await f((o.baseUrl ?? "").replace(/\/$/, "") + path, {
    ...init,
    headers: { ...(init.body ? { "content-type": "application/json" } : {}), ...o.headers, ...init.headers },
  });
  if (!res.ok) {
    let detail = res.statusText;
    try {
      const body = (await res.json()) as { detail?: unknown };
      if (body.detail) detail = typeof body.detail === "string" ? body.detail : JSON.stringify(body.detail);
    } catch {
      // not JSON; keep the status text
    }
    throw Object.assign(new Error(`OpenSLI server ${res.status}: ${detail}`), { status: res.status });
  }
  return (await res.json()) as T;
}

export function fetchServerInfo(options: RemoteOptions = {}): Promise<ServerInfo> {
  return call<ServerInfo>(options, "/v1/info");
}

/**
 * Recognition by an OpenSLI server. Frames are buffered in the page and sent when the utterance
 * ends, as landmarks only — video never leaves the device.
 */
export class RemoteRecognizer implements RecognitionEngine {
  readonly info: EngineInfo;

  constructor(
    languages: SignLanguage[],
    private readonly options: RemoteRecognizeOptions = {},
  ) {
    this.info = { id: "opensli/remote", languages, kinds: ["sign"], latency: "utterance", needs: ["pose", "hands", "face"] };
  }

  open(session: SessionOptions): RecognitionSession {
    const frames: SignFrame[] = [];
    let cancelled = false;
    return {
      push: (frame) => {
        if (!cancelled) frames.push(packFrame(frame));
      },
      finish: () => {
        const faceLayout: FaceLayout = "v2-132";
        const capture: SignCapture = { frames, width: session.width, height: session.height, faceLayout };
        return call<Transcript>(this.options, "/v1/recognize", {
          method: "POST",
          signal: session.signal,
          body: JSON.stringify({
            language: session.language,
            mode: this.options.mode ?? "continuous",
            interpret: this.options.interpret ?? false,
            context: this.options.interpret ? this.options.context?.() : undefined,
            top_k: this.options.topK ?? 5,
            capture,
          }),
        });
      },
      cancel: () => {
        cancelled = true;
        frames.length = 0;
      },
    };
  }
}

/** Sign synthesis by an OpenSLI server: text or glosses in, a clip of frames out. */
export class RemoteSynthesizer implements SynthesisEngine {
  readonly info: EngineInfo;

  constructor(
    languages: SignLanguage[],
    private readonly options: RemoteOptions = {},
  ) {
    this.info = { id: "opensli/remote", languages, kinds: ["sign", "fingerspell"], latency: "utterance", needs: [] };
  }

  synthesize(request: SynthesisRequest): Promise<SignClip> {
    return call<SignClip>(this.options, "/v1/synthesize", {
      method: "POST",
      signal: request.signal,
      body: JSON.stringify({ language: request.language, text: request.text, glosses: request.glosses }),
    });
  }
}

/** Glosses → a sentence in the written language, by the server's LLM. */
export function interpretGlosses(
  tokens: SignToken[],
  language: SignLanguage,
  options: RemoteOptions & { context?: string; signal?: AbortSignal } = {},
): Promise<{ text: string }> {
  return call<{ text: string }>(options, "/v1/interpret", {
    method: "POST",
    signal: options.signal,
    body: JSON.stringify({ language, tokens, context: options.context }),
  });
}
