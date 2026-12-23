import json from "./catalog.json" with { type: "json" };

/** One model of a provider, and what its requests need. */
export interface CatalogModel {
  id: string;
  /** requests a minute the provider documents, per model */
  rpm?: number;
  /** extra fields of the request body, such as `reasoning_effort` */
  params?: Record<string, unknown>;
}

export interface CatalogProvider {
  id: string;
  /** the OpenAI-compatible root, up to and including `/v1` */
  baseUrl: string;
  enabled: boolean;
  /** whether the provider trains on, or records, what it is sent. Only `false` may be enabled. */
  trainsOnInput: boolean | "unknown";
  /** where that was read, and when (YYYY-MM-DD) */
  policy: { source: string; checked: string };
  models: CatalogModel[];
}

/** Which models to try, most preferred first. Plain JSON, so a newer one can be fetched and parsed the same way. */
export interface Catalog {
  version: 1;
  updated: string;
  providers: CatalogProvider[];
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Check a catalog that came from outside; throws naming the first thing wrong. Fields it does not
 * know are dropped, so a fetched catalog cannot add headers or credentials.
 */
export function parseCatalog(input: unknown): Catalog {
  const bad = (at: string, want: string): never => {
    throw new TypeError(`catalog: ${at} must be ${want}`);
  };
  const object = (v: unknown, at: string) =>
    typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : bad(at, "an object");
  const list = (v: unknown, at: string) => (Array.isArray(v) && v.length ? (v as unknown[]) : bad(at, "a list with something in it"));
  const string = (v: unknown, at: string) => (typeof v === "string" && v.trim() ? v : bad(at, "a string"));
  const date = (v: unknown, at: string) =>
    /^\d{4}-\d\d-\d\d$/.test(string(v, at)) && !Number.isNaN(Date.parse(v as string)) ? (v as string) : bad(at, "a date, YYYY-MM-DD");
  const url = (v: unknown, at: string, loopback: boolean) => {
    const u = URL.canParse(string(v, at)) ? new URL(v as string) : bad(at, "a URL");
    if (u.protocol !== "https:" && !(loopback && u.protocol === "http:" && LOOPBACK.has(u.hostname))) bad(at, "an https URL");
    if (u.username || u.password || u.search) bad(at, "a URL without credentials or a query");
    return v as string;
  };
  const unique = (ids: string[], at: string) => new Set(ids).size === ids.length || bad(at, "a list without repeated ids");

  const root = object(input, "the catalog");
  if (root.version !== 1) bad("version", "1");
  const providers = list(root.providers, "providers").map((entry, i): CatalogProvider => {
    const at = `providers[${i}]`;
    const p = object(entry, at);
    const policy = object(p.policy, `${at}.policy`);
    const { enabled, trainsOnInput } = p;
    if (typeof enabled !== "boolean") return bad(`${at}.enabled`, "true or false");
    if (typeof trainsOnInput !== "boolean" && trainsOnInput !== "unknown") return bad(`${at}.trainsOnInput`, 'true, false or "unknown"');
    if (enabled && trainsOnInput !== false) bad(`${at}.enabled`, "false unless trainsOnInput is false");
    const models = list(p.models, `${at}.models`).map((model, k): CatalogModel => {
      const where = `${at}.models[${k}]`;
      const m = object(model, where);
      const out: CatalogModel = { id: string(m.id, `${where}.id`) };
      if (m.rpm !== undefined) out.rpm = typeof m.rpm === "number" && m.rpm > 0 ? m.rpm : bad(`${where}.rpm`, "a number above 0");
      if (m.params !== undefined) out.params = object(m.params, `${where}.params`);
      return out;
    });
    unique(models.map((m) => m.id), `${at}.models`);
    return {
      id: string(p.id, `${at}.id`),
      baseUrl: url(p.baseUrl, `${at}.baseUrl`, true),
      enabled,
      trainsOnInput,
      policy: { source: url(policy.source, `${at}.policy.source`, false), checked: date(policy.checked, `${at}.policy.checked`) },
      models,
    };
  });
  unique(providers.map((p) => p.id), "providers");
  return { version: 1, updated: date(root.updated, "updated"), providers };
}

/** The catalog this version ships with. */
export const defaultCatalog: Catalog = parseCatalog(json);
