import type { Catalog, CatalogModel, CatalogProvider } from "./catalog.js";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatAnswer {
  text: string;
  /** set when this answer used up the model's allowance: how long until there is more */
  retryAfterMs?: number;
}

/** Somewhere language models answer. Implement it for a model that does not speak HTTP. */
export interface Provider {
  readonly id: string;
  /** most preferred first */
  readonly models: readonly CatalogModel[];
  /** Rejects with a {@link ProviderError} when there is no usable answer. Has to settle once `signal` aborts. */
  chat(model: CatalogModel, messages: ChatMessage[], signal: AbortSignal): Promise<ChatAnswer>;
}

/** An HTTP status; `network`: not reachable; `invalid`: it answered with nothing usable. */
export type FailureStatus = number | "timeout" | "network" | "invalid";

/** Says what failed and never what was said: it carries no part of the request or the answer. */
export class ProviderError extends Error {
  override name = "ProviderError";
  constructor(
    readonly status: FailureStatus,
    readonly retryAfterMs?: number,
  ) {
    super(`language model request failed: ${status}`);
  }
}

/** `Retry-After`: seconds, or a date. */
function retryAfter(headers: Headers): number | undefined {
  const value = headers.get("retry-after")?.trim();
  if (!value) return undefined;
  const ms = /^\d+(\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isNaN(ms) ? undefined : Math.max(0, ms);
}

/** The wait announced with the last request that was allowed (`RateLimit-Remaining: 0`), in seconds from now. */
function spent(headers: Headers): number | undefined {
  const reset = Number(headers.get("ratelimit-reset") ?? NaN);
  // some servers put a point in time here instead; a wait of 30 years is one of those
  return headers.get("ratelimit-remaining") === "0" && reset > 0 && reset < 1e9 ? reset * 1000 : undefined;
}

export interface ProviderOptions {
  fetch?: typeof fetch;
  /** for a gateway that needs them; they come from the application, never from a catalog */
  headers?: Record<string, string>;
}

/** Any server with OpenAI's `/chat/completions`: a public one, Ollama or llama.cpp on this machine, a gateway. */
export function openAICompatible(entry: Pick<CatalogProvider, "id" | "baseUrl" | "models">, options: ProviderOptions = {}): Provider {
  const endpoint = `${entry.baseUrl.replace(/\/$/, "")}/chat/completions`;
  return {
    id: entry.id,
    models: entry.models,
    async chat(model, messages, signal) {
      let res: Response;
      let body: { choices?: { finish_reason?: string; message?: { content?: unknown } }[] };
      try {
        res = await (options.fetch ?? fetch)(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", ...options.headers },
          body: JSON.stringify({ temperature: 0, max_tokens: 1000, ...model.params, model: model.id, messages, stream: false }),
          signal,
          credentials: "omit",
          redirect: "error", // a conversation goes to the host that was checked and nowhere else
        });
        if (!res.ok) throw new ProviderError(res.status, retryAfter(res.headers) ?? spent(res.headers));
        body = await res.json();
      } catch (e) {
        if (e instanceof ProviderError || signal.aborted) throw e;
        throw new ProviderError(e instanceof SyntaxError ? "invalid" : "network");
      }
      const choice = body?.choices?.[0];
      const content = choice?.message?.content;
      // some models think aloud in the answer itself
      const text = typeof content === "string" ? content.replace(/^\s*<think>[\s\S]*?<\/think>/, "").trim() : "";
      // half a sentence is worse than the glosses
      if (!text || choice?.finish_reason === "length") throw new ProviderError("invalid", spent(res.headers));
      return { text, retryAfterMs: spent(res.headers) };
    },
  };
}

/** The enabled providers of a catalog, in its order. */
export function fromCatalog(catalog: Catalog, options: Pick<ProviderOptions, "fetch"> = {}): Provider[] {
  return catalog.providers.filter((p) => p.enabled).map((p) => openAICompatible(p, options));
}
