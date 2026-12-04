// pi-relay's own files in ~/.pi/agent/extensions/pi-relay/ (JSON with comments,
// created on first use, re-read on every command):
//   providers.json      relays: pi provider id → baseUrl and protocol
//   model-presets.json  models: official parameters and price, by model id
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CatalogModel } from "./catalog.ts";
import { parseJsonc } from "./jsonc.ts";

export type ApiKind = "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai";
export const API_KINDS: readonly ApiKind[] = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"];

/** Source name shown for models from model-presets.json. */
export const PRESETS = "model-presets.json";

/** Fields every imported model starts with when nothing is known about it. */
export const DEFAULTS: Record<string, unknown> = {
  reasoning: true,
  input: ["text", "image"],
  contextWindow: 1048576,
  maxTokens: 65536,
};

export interface ProviderDef {
  /** Provider id in pi's models.json (the key). */
  id: string;
  name?: string;
  baseUrl: string;
  api: ApiKind;
}

export const PROVIDERS_TEXT = `// Relays you can import with /add-relay. Each entry becomes one provider in ~/.pi/agent/models.json.
// Key: the provider id in pi. "baseUrl" and "api" are written to pi as they are, so use the URL
// the relay documents for that protocol:
//   openai-completions / openai-responses   usually https://host/v1
//   anthropic-messages                      usually https://host
//   google-generative-ai                    usually https://host/v1beta
// A relay that speaks several protocols gets one entry per protocol.
//
// Example:
//   "fan-claude": { "name": "apikey.fan Claude", "baseUrl": "https://api.apikey.fan", "api": "anthropic-messages" },
//   "fan-gpt": { "name": "apikey.fan GPT", "baseUrl": "https://api.apikey.fan/v1", "api": "openai-responses" }
{
}
`;

export const PRESETS_TEXT = `// Model parameters and OFFICIAL prices, used by /add-relay and /reprice-relay.
// Key: the exact model id. Value: written like a model in ~/.pi/agent/models.json, without baseUrl
// (it comes from providers.json). "cost" is the official price in USD per 1M tokens; the relay's
// multiplier is applied to it. Models not listed here use pi's built-in config and price when pi
// knows them. For such a model, write only the fields that should differ.
//
// Example:
//   "claude-opus-5.5": {
//     "reasoning": true,
//     "input": ["text", "image"],
//     "contextWindow": 1000000,
//     "maxTokens": 128000,
//     "cost": { "input": 5, "output": 25, "cacheRead": 0.5, "cacheWrite": 6.25 },
//     "thinkingLevelMap": { "off": null, "xhigh": "xhigh", "max": "max" },
//     "compat": { "forceAdaptiveThinking": true }
//   }
{
}
`;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function parseProviders(text: string): ProviderDef[] {
  const raw = parseJsonc<unknown>(text, "providers.json");
  if (!isObject(raw)) throw new Error(`providers.json must be an object of { "provider id": { "baseUrl", "api" } }`);
  return Object.entries(raw).map(([id, p]) => {
    const where = `providers.json: "${id}"`;
    if (!isObject(p)) throw new Error(`${where} must be an object`);
    if (typeof p.baseUrl !== "string" || !/^https?:\/\//i.test(p.baseUrl)) throw new Error(`${where} needs "baseUrl": "https://..."`);
    if (typeof p.api !== "string" || !API_KINDS.includes(p.api as ApiKind)) throw new Error(`${where} needs "api": one of ${API_KINDS.join(", ")}`);
    if (p.name !== undefined && typeof p.name !== "string") throw new Error(`${where}: "name" must be a string`);
    return { id, name: p.name as string | undefined, baseUrl: p.baseUrl.replace(/\/+$/, ""), api: p.api as ApiKind };
  });
}

export function parsePresets(text: string): CatalogModel[] {
  const raw = parseJsonc<unknown>(text, "model-presets.json");
  if (!isObject(raw)) throw new Error(`model-presets.json must be an object of { "model id": { parameters } }`);
  return Object.entries(raw).map(([id, m]) => {
    const where = `model-presets.json: "${id}"`;
    if (!isObject(m)) throw new Error(`${where} must be an object`);
    if (m.api !== undefined && !API_KINDS.includes(m.api as ApiKind)) throw new Error(`${where}: "api" must be one of ${API_KINDS.join(", ")}`);
    if ("baseUrl" in m) throw new Error(`${where}: "baseUrl" belongs in providers.json`);
    if (m.cost !== undefined && !(isObject(m.cost) && typeof m.cost.input === "number" && typeof m.cost.output === "number")) {
      throw new Error(`${where}: "cost" needs numeric "input" and "output"`);
    }
    const cost = m.cost ? { cacheRead: 0, cacheWrite: 0, ...(m.cost as object) } : undefined;
    return { ...(m as object), provider: PRESETS, id, cost } as CatalogModel;
  });
}

export class SettingsDir {
  readonly dir: string;
  readonly providersPath: string;
  readonly presetsPath: string;

  constructor(dir: string) {
    this.dir = dir;
    this.providersPath = join(dir, "providers.json");
    this.presetsPath = join(dir, "model-presets.json");
  }

  private read(path: string, seed: string): string {
    if (!existsSync(path)) {
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(path, seed);
    }
    return readFileSync(path, "utf8");
  }

  providers(): ProviderDef[] {
    return parseProviders(this.read(this.providersPath, PROVIDERS_TEXT));
  }

  presets(): CatalogModel[] {
    return parsePresets(this.read(this.presetsPath, PRESETS_TEXT));
  }
}
