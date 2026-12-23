import { type ChatMessage, type FailureStatus, type Provider, ProviderError } from "./provider.js";

/** What happened with one request. This is all there is to log: nothing in it comes from the conversation. */
export interface Attempt {
  provider: string;
  model: string;
  /** 200 when it answered */
  status: FailureStatus;
  ms: number;
  /** the model said it has no more to give for this long */
  retryAfterMs?: number;
}

/** No model answered. */
export class LlmUnavailable extends Error {
  override name = "LlmUnavailable";
  constructor(readonly attempts: Attempt[]) {
    const tried = attempts.map((a) => `${a.provider}/${a.model}: ${a.status}`).join(", ");
    super(tried ? `no language model answered (${tried})` : "no language model is available right now");
  }
}

export interface RouterOptions {
  /** tried in this order, and each one's models in theirs */
  providers: Provider[];
  /** give up on the whole request after this long (default 20 s, as the server does) */
  totalTimeoutMs?: number;
  /** move on from one model after this long (default 15 s: a model on this machine may have to be loaded first) */
  attemptTimeoutMs?: number;
  /** the clock limits are counted by, in ms */
  now?: () => number;
  onAttempt?: (attempt: Attempt) => void;
}

const MINUTE = 60_000;

/** How long to leave a model alone after a failure that did not say. */
function restMs(status: FailureStatus): number {
  if (status === 400 || status === 413 || status === 422 || status === "invalid") return 0; // about this request, not the model
  if (typeof status === "number" && status < 500) return MINUTE; // too many, or no such model: it may be downloading
  return 10_000; // down or slow: a local server may be back any moment
}

export type Route = (messages: ChatMessage[], signal?: AbortSignal) => Promise<{ text: string; attempts: Attempt[] }>;

/**
 * Ask the first model that is within its limits, and the next one when it fails. A model that said
 * when to come back is not asked before then. Rejects with {@link LlmUnavailable}, or with the
 * signal's reason when the caller cancels.
 */
export function createRouter(options: RouterOptions): Route {
  const { providers, totalTimeoutMs = 20_000, attemptTimeoutMs = 15_000, now = Date.now, onAttempt } = options;
  // shortcut: forgotten when the app closes, so each spent model costs one refused request after a start; store it if that shows
  const usage = new Map<string, { sent: number[]; restUntil: number }>();

  return async (messages, signal) => {
    const attempts: Attempt[] = [];
    const total = AbortSignal.timeout(totalTimeoutMs);
    for (const provider of providers) {
      for (const model of provider.models) {
        signal?.throwIfAborted();
        if (total.aborted) throw new LlmUnavailable(attempts);
        const key = JSON.stringify([provider.id, model.id]);
        const use = usage.get(key) ?? { sent: [], restUntil: -Infinity };
        usage.set(key, use);
        const start = now();
        use.sent = use.sent.filter((t) => t > start - MINUTE);
        if (start < use.restUntil || use.sent.length >= (model.rpm ?? Infinity)) continue;
        use.sent.push(start);

        const limits = [total, AbortSignal.timeout(attemptTimeoutMs)];
        const attemptSignal = AbortSignal.any(signal ? [signal, ...limits] : limits);
        const settle = (status: FailureStatus, retryAfterMs?: number) => {
          const end = now();
          const rest = retryAfterMs ?? (status === 200 ? 0 : restMs(status));
          use.restUntil = Math.max(use.restUntil, end + rest);
          const attempt: Attempt = { provider: provider.id, model: model.id, status, ms: end - start };
          if (retryAfterMs !== undefined) attempt.retryAfterMs = retryAfterMs;
          attempts.push(attempt);
          onAttempt?.(attempt);
        };
        try {
          const answer = await provider.chat(model, messages, attemptSignal);
          settle(200, answer.retryAfterMs);
          return { text: answer.text, attempts };
        } catch (e) {
          signal?.throwIfAborted();
          if (attemptSignal.aborted) settle("timeout");
          else if (e instanceof ProviderError) settle(e.status, e.retryAfterMs);
          else settle("invalid");
        }
      }
    }
    throw new LlmUnavailable(attempts);
  };
}
