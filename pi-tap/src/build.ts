// Build pi models.json entries: defaults → relay-reported limits → official config → price. Pure.
import type { CatalogCost, CatalogModel } from "./catalog.ts";
import { type ApiKind, DEFAULTS, IMAGE_DEFAULTS, type ModelType, PRESETS } from "./config.ts";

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

/** The part of pi's compat that is safe on a relay (vendor-specific flags are not). */
export function safeCompat(official: CatalogModel, api: string): Record<string, unknown> | undefined {
  return api === "anthropic-messages" && official.compat?.forceAdaptiveThinking === true ? { forceAdaptiveThinking: true } : undefined;
}

/** Fields of the official config that apply when the relay speaks `api`. */
function officialFields(official: CatalogModel, api: ApiKind, type: ModelType): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (type === "image") {
    if (official.input) out.input = [...official.input];
    if (official.output) out.output = [...official.output];
    if (official.inputLimits) out.inputLimits = structuredClone(official.inputLimits);
    return out;
  }
  if (official.reasoning !== undefined) out.reasoning = official.reasoning;
  if (official.input) out.input = [...official.input];
  if (official.contextWindow) out.contextWindow = official.contextWindow;
  if (official.maxTokens) out.maxTokens = official.maxTokens;
  const sameApi = official.api === undefined || official.api === api;
  if (sameApi && official.thinkingLevelMap) out.thinkingLevelMap = { ...official.thinkingLevelMap };
  const compat = official.provider === PRESETS ? (sameApi ? official.compat : undefined) : safeCompat(official, api); // presets: copied as written
  if (compat) out.compat = structuredClone(compat);
  return out;
}

export interface BuildInput {
  id: string;
  /** The relay's protocol (from providers.json). */
  api: ApiKind;
  type?: ModelType;
  official?: CatalogModel;
  remote?: RemoteMeta;
  /** Final price (already multiplied). */
  cost?: CatalogCost;
}

export function buildModel(i: BuildInput): ModelEntry {
  const type: ModelType = i.type ?? "chat";
  if (type === "image") {
    let e: ModelEntry = { id: i.id, name: i.id, type: "image", api: i.api };
    e = deepMerge(e, IMAGE_DEFAULTS);
    if (i.official) e = deepMerge(e, officialFields(i.official, i.api, "image"));
    e.type = "image";
    e.api = i.api;
    if (i.cost) e.cost = i.cost;
    return orderKeys(e);
  }
  let e: ModelEntry = { id: i.id, name: i.id };
  e = deepMerge(e, DEFAULTS);
  if (i.remote?.contextWindow) e.contextWindow = i.remote.contextWindow;
  if (i.remote?.maxTokens) e.maxTokens = i.remote.maxTokens;
  if (i.official) e = deepMerge(e, officialFields(i.official, i.api, "chat"));
  if (i.cost) e.cost = i.cost;
  return orderKeys(e);
}

/** Put id/name/type/api/baseUrl first so entries read like hand-written ones. */
export function orderKeys(entry: ModelEntry): ModelEntry {
  const head = ["id", "name", "type", "api", "baseUrl"];
  const out: Record<string, unknown> = {};
  for (const k of head) if (entry[k] !== undefined) out[k] = entry[k];
  for (const [k, v] of Object.entries(entry)) if (!head.includes(k) && v !== undefined) out[k] = v;
  return out as ModelEntry;
}

/** Update an existing entry with freshly computed fields. Its name and fields only it has are kept. */
export function mergeExisting(existing: ModelEntry, computed: ModelEntry): ModelEntry {
  const { name, ...rest } = computed;
  return orderKeys(deepMerge({ name, ...existing }, rest));
}

/** Chat-model heuristic used to skip embeddings, TTS, image and video models in model lists. */
export function looksLikeChatModel(id: string): boolean {
  if (looksLikeImageModel(id)) return false;
  return !/(embed|embedding|whisper|tts|speech|dall-e|dalle|moderation|rerank|midjourney|mj[_-]|suno|flux|stable-diffusion|sdxl|imagen|image-gen|gpt-image|sora|veo|kling|audio|realtime|transcribe|ocr)/i.test(id);
}

/** High-signal image-model heuristic for conservative auto-selection on fresh image relays. */
export function looksLikeImageModel(id: string): boolean {
  if (/(embed|embedding|rerank|moderation|ocr|whisper|tts|speech|transcribe|audio)/i.test(id)) return false;
  return /\b(dall-e|dalle|gpt-image|imagen|flux|sdxl|stable-diffusion|nano-banana)\b|image-gen|-image(?:$|-(?:preview|exp|latest|gen|v?\d))/i.test(id);
}
