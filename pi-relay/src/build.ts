// Build models.json entries: API detection, endpoint layout and the
// defaults → remote → catalog → price → rules layering. Pure.
import type { CatalogCost, CatalogModel } from "./catalog.ts";
import type { ApiKind, Rule, Settings } from "./config.ts";

export type ModelEntry = { id: string; [key: string]: unknown };

export interface RemoteMeta {
  contextWindow?: number;
  maxTokens?: number;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Objects merge recursively; arrays, scalars and null replace. */
export function deepMerge<T extends Record<string, unknown>>(base: T, patch: Record<string, unknown>): T {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    out[k] = isObject(v) && isObject(out[k]) ? deepMerge(out[k] as Record<string, unknown>, v) : structuredClone(v);
  }
  return out as T;
}

/** Case-insensitive glob: `*` any run of characters (including `/`), `?` one character. */
export function globMatch(pattern: string, text: string): boolean {
  const re = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${re}$`, "i").test(text);
}

export function matchesAny(patterns: string | string[] | undefined, text: string): boolean {
  if (patterns === undefined) return true;
  return (Array.isArray(patterns) ? patterns : [patterns]).some((p) => globMatch(p, text));
}

/** Protocol for a model: settings.protocols (first glob match), then pi's catalog, then openai-completions. */
export function guessApi(id: string, protocols: Record<string, ApiKind>, official?: CatalogModel): ApiKind {
  for (const [glob, api] of Object.entries(protocols)) if (globMatch(glob, id)) return api;
  if (official?.api === "anthropic-messages" || official?.api === "openai-responses" || official?.api === "google-generative-ai") return official.api;
  return "openai-completions";
}

/** Site root from whatever URL the user pasted (strips /v1, /v1beta and endpoint paths). */
export function deriveOrigin(url: string): string {
  let u = url.trim();
  if (!/^https?:\/\//i.test(u)) u = `https://${u}`;
  u = u.replace(/[?#].*$/, "").replace(/\/+$/, "");
  u = u.replace(/\/(chat\/completions|completions|responses|messages|models)$/i, "");
  u = u.replace(/\/(v1beta|v1)$/i, "");
  return u;
}

export function endpointFor(origin: string, api: ApiKind, endpoints?: Partial<Record<ApiKind, string>>): string {
  const override = endpoints?.[api];
  if (override) return override.replace(/\/+$/, "");
  if (api === "anthropic-messages") return origin;
  if (api === "google-generative-ai") return `${origin}/v1beta`;
  return `${origin}/v1`;
}

/** Provider id suggestion from a URL: api.tokenflux.com → tokenflux. */
export function suggestProviderId(origin: string, taken: Set<string>): string {
  let host = "custom";
  try {
    host = new URL(origin).hostname;
  } catch {}
  const parts = host.split(".").filter((p) => !["api", "www", "openai", "gateway", "llm", "ai"].includes(p));
  let base = (parts.length >= 2 ? parts[parts.length - 2] : parts[0] || host).toLowerCase().replace(/[^a-z0-9-]/g, "-");
  if (!base) base = "custom";
  let id = base;
  for (let i = 2; taken.has(id); i++) id = `${base}-${i}`;
  return id;
}

function catalogFields(official: CatalogModel, api: ApiKind): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (official.reasoning !== undefined) out.reasoning = official.reasoning;
  if (official.input) out.input = [...official.input];
  if (official.contextWindow) out.contextWindow = official.contextWindow;
  if (official.maxTokens) out.maxTokens = official.maxTokens;
  if (official.api === api && official.thinkingLevelMap) out.thinkingLevelMap = { ...official.thinkingLevelMap };
  if (api === "anthropic-messages" && official.compat?.forceAdaptiveThinking === true) out.compat = { forceAdaptiveThinking: true };
  return out;
}

export function applyRules(entry: ModelEntry, rules: Rule[], api: string): ModelEntry {
  let out = entry;
  for (const rule of rules) {
    if (!matchesAny(rule.match, entry.id)) continue;
    if (rule.api !== undefined && !(Array.isArray(rule.api) ? rule.api : [rule.api]).includes(api)) continue;
    out = deepMerge(out, rule.set);
  }
  return out;
}

export interface BuildInput {
  id: string;
  api: ApiKind;
  settings: Settings;
  official?: CatalogModel;
  remote?: RemoteMeta;
  /** Final price (already multiplied). */
  cost?: CatalogCost;
}

/** Computed fields for one model: defaults < remote list metadata < catalog < price < rules. */
export function buildModel(i: BuildInput): ModelEntry {
  let e: ModelEntry = { id: i.id, name: i.id };
  e = deepMerge(e, i.settings.defaults);
  if (i.remote?.contextWindow) e.contextWindow = i.remote.contextWindow;
  if (i.remote?.maxTokens) e.maxTokens = i.remote.maxTokens;
  if (i.settings.catalog && i.official) e = deepMerge(e, catalogFields(i.official, i.api));
  if (i.cost) e.cost = i.cost;
  e = applyRules(e, i.settings.rules, i.api);
  e.id = i.id;
  return e;
}

/** Put id/name/api/baseUrl first so entries read like hand-written ones. */
export function orderKeys(entry: ModelEntry): ModelEntry {
  const head = ["id", "name", "api", "baseUrl"];
  const out: Record<string, unknown> = {};
  for (const k of head) if (entry[k] !== undefined) out[k] = entry[k];
  for (const [k, v] of Object.entries(entry)) if (!head.includes(k) && v !== undefined) out[k] = v;
  return out as ModelEntry;
}

/** Give a model its own api/baseUrl when it differs from the provider's. */
export function placeModel(entry: ModelEntry, api: ApiKind, providerApi: string | undefined, baseUrl: string): ModelEntry {
  const e = { ...entry };
  delete e.api;
  delete e.baseUrl;
  if (api !== providerApi) {
    e.api = api;
    e.baseUrl = baseUrl;
  }
  return orderKeys(e);
}

/** Choose the provider-level API (the most common one) and place each model. */
export function layoutProvider(
  items: Array<{ entry: ModelEntry; api: ApiKind }>,
  origin: string,
  endpoints?: Partial<Record<ApiKind, string>>,
): { api: ApiKind; baseUrl: string; models: ModelEntry[] } {
  const counts = new Map<ApiKind, number>();
  for (const { api } of items) counts.set(api, (counts.get(api) ?? 0) + 1);
  let api: ApiKind = items[0]?.api ?? "openai-completions";
  for (const [k, n] of counts) if (n > (counts.get(api) ?? 0)) api = k;
  return {
    api,
    baseUrl: endpointFor(origin, api, endpoints),
    models: items.map((it) => placeModel(it.entry, it.api, api, endpointFor(origin, it.api, endpoints))),
  };
}

/** Merge computed fields into an existing entry. `fill` keeps existing values, `overwrite` replaces them. */
export function mergeExisting(existing: ModelEntry, computed: ModelEntry, mode: "fill" | "overwrite"): ModelEntry {
  const { api: _a, baseUrl: _b, ...rest } = computed;
  const merged = mode === "fill" ? deepMerge(rest as ModelEntry, existing) : deepMerge(existing, rest);
  return orderKeys(merged);
}

/** Chat-model heuristic used to skip embeddings, TTS, image and video models in model lists. */
export function looksLikeChatModel(id: string): boolean {
  return !/(embed|embedding|whisper|tts|speech|dall-e|dalle|moderation|rerank|midjourney|mj[_-]|suno|flux|stable-diffusion|sdxl|imagen|image-gen|gpt-image|sora|veo|kling|audio|realtime|transcribe|ocr)/i.test(id);
}
