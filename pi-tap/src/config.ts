// pi-tap's own files in ~/.pi/agent/extensions/pi-tap/ (JSON with comments,
// created on first use, re-read on every command):
//   providers.json      relays: pi provider id → baseUrl and protocol
//   model-presets.json  models: official parameters and price, by model id
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CatalogCost, CatalogModel } from "./catalog.ts";
import { parseJsonc } from "./jsonc.ts";

export type ModelType = "chat" | "image";
export type ChatApiKind = "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai";
export type ImageApiKind = "google-gemini-images" | "openai-images" | "openrouter-images" | "openrouter-chat-images";
export type ApiKind = ChatApiKind | ImageApiKind | (string & {});

export const CHAT_API_KINDS: readonly ChatApiKind[] = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"];
export const IMAGE_API_KINDS: readonly ImageApiKind[] = ["google-gemini-images", "openai-images", "openrouter-images", "openrouter-chat-images"];
export const API_KINDS = CHAT_API_KINDS;

/** Source name shown for models from model-presets.json. */
export const PRESETS = "model-presets.json";

/** Fields every imported chat model starts with when nothing is known about it. */
export const DEFAULTS: Record<string, unknown> = {
  reasoning: true,
  input: ["text", "image"],
  contextWindow: 1048576,
  maxTokens: 65536,
};

/** Fields every imported image model starts with when nothing is known about it. */
export const IMAGE_DEFAULTS: Record<string, unknown> = {
  input: ["text"],
  output: ["image"],
};

export interface ProviderDef {
  /** Provider id in pi's models.json (the key). */
  id: string;
  name?: string;
  baseUrl: string;
  api: ApiKind;
  type: ModelType;
}

export const PROVIDERS_TEXT = `// Relays you can import with /tap. Each entry becomes one provider in ~/.pi/agent/models.json.
// Key: the provider id in pi. "baseUrl" and "api" are written to pi as they are, so use the URL
// the relay documents for that protocol:
//   openai-completions / openai-responses   usually https://host/v1
//   anthropic-messages                      usually https://host
//   google-generative-ai                    usually https://host/v1beta
//   google-gemini-images / openai-images    image relays (type: "image" is inferred automatically)
// A relay that speaks several protocols gets one entry per protocol.
//
// Example:
//   "fan-claude": { "name": "apikey.fan Claude", "baseUrl": "https://api.apikey.fan", "api": "anthropic-messages" },
//   "fan-gpt": { "name": "apikey.fan GPT", "baseUrl": "https://api.apikey.fan/v1", "api": "openai-responses" },
//   "fan-images": { "name": "apikey.fan Images", "baseUrl": "https://api.apikey.fan/v1beta", "api": "google-gemini-images" }
{
}
`;

export const PRESETS_TEXT = `// Model parameters and OFFICIAL prices, used by /tap and /price.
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
//   },
//   "nano-banana-3": {
//     "type": "image",
//     "input": ["text", "image"],
//     "output": ["image"],
//     "cost": { "input": 2, "output": 12, "imageOutput": 120 }
//   }
{
}
`;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isValidRate = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isChatApi = (api: string): api is ChatApiKind => (CHAT_API_KINDS as readonly string[]).includes(api);
const isImageApi = (api: string): api is ImageApiKind => (IMAGE_API_KINDS as readonly string[]).includes(api);

function parseCost(raw: unknown, where: string, type: ModelType): CatalogCost {
  if (!isObject(raw)) throw new Error(`${where}: "cost" must be an object`);
  const hasInput = raw.input !== undefined;
  const hasOutput = raw.output !== undefined;
  const hasImageOutput = raw.imageOutput !== undefined;
  if (type === "chat") {
    if (!(hasInput && hasOutput)) {
      throw new Error(`${where}: "cost" needs numeric "input" and "output"`);
    }
  } else if (!((hasInput && hasOutput) || hasImageOutput)) {
    throw new Error(`${where}: "cost" needs numeric "input" and "output", or "imageOutput"`);
  }
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "imageOutput"] as const) {
    if (raw[key] !== undefined && !isValidRate(raw[key])) {
      throw new Error(`${where}: "cost.${key}" must be a finite number >= 0`);
    }
  }
  const out: CatalogCost = {
    input: (raw.input as number | undefined) ?? 0,
    output: (raw.output as number | undefined) ?? 0,
    cacheRead: (raw.cacheRead as number | undefined) ?? 0,
    cacheWrite: (raw.cacheWrite as number | undefined) ?? 0,
  };
  if (hasImageOutput) out.imageOutput = raw.imageOutput as number;
  if (raw.tiers !== undefined) {
    if (!Array.isArray(raw.tiers)) throw new Error(`${where}: "cost.tiers" must be an array`);
    out.tiers = raw.tiers.map((t, idx) => {
      if (!isObject(t)) throw new Error(`${where}: "cost.tiers[${idx}]" must be an object`);
      for (const key of ["inputTokensAbove", "input", "output", "cacheRead", "cacheWrite"] as const) {
        if (!isValidRate(t[key])) {
          throw new Error(`${where}: "cost.tiers[${idx}].${key}" must be a finite number >= 0`);
        }
      }
      return {
        inputTokensAbove: t.inputTokensAbove as number,
        input: t.input as number,
        output: t.output as number,
        cacheRead: t.cacheRead as number,
        cacheWrite: t.cacheWrite as number,
      };
    });
  }
  return out;
}

export function parseProviders(text: string): ProviderDef[] {
  const raw = parseJsonc<unknown>(text, "providers.json");
  if (!isObject(raw)) throw new Error(`providers.json must be an object of { "provider id": { "baseUrl", "api" } }`);
  return Object.entries(raw).map(([id, p]) => {
    const where = `providers.json: "${id}"`;
    if (!isObject(p)) throw new Error(`${where} must be an object`);
    if (typeof p.baseUrl !== "string" || !/^https?:\/\//i.test(p.baseUrl)) throw new Error(`${where} needs "baseUrl": "https://..."`);
    if (typeof p.api !== "string" || !p.api.trim()) {
      throw new Error(`${where} needs "api": one of ${[...CHAT_API_KINDS, ...IMAGE_API_KINDS].join(", ")}`);
    }
    const api = p.api.trim();
    let type: ModelType;
    if (p.type !== undefined) {
      if (p.type !== "chat" && p.type !== "image") throw new Error(`${where}: "type" must be "chat" or "image"`);
      type = p.type;
    } else {
      type = isImageApi(api) ? "image" : "chat";
    }
    if (type === "chat" && !isChatApi(api)) {
      throw new Error(`${where} needs "api": one of ${CHAT_API_KINDS.join(", ")} (or set "type": "image" for custom image APIs)`);
    }
    if (type === "image" && isChatApi(api)) {
      throw new Error(`${where}: image relay cannot use chat "api" "${api}"`);
    }
    if (p.name !== undefined && typeof p.name !== "string") throw new Error(`${where}: "name" must be a string`);
    return { id, name: p.name as string | undefined, baseUrl: p.baseUrl.replace(/\/+$/, ""), api, type };
  });
}

export function parsePresets(text: string): CatalogModel[] {
  const raw = parseJsonc<unknown>(text, "model-presets.json");
  if (!isObject(raw)) throw new Error(`model-presets.json must be an object of { "model id": { parameters } }`);
  return Object.entries(raw).map(([id, m]) => {
    const where = `model-presets.json: "${id}"`;
    if (!isObject(m)) throw new Error(`${where} must be an object`);
    if ("baseUrl" in m) throw new Error(`${where}: "baseUrl" belongs in providers.json`);
    let type: ModelType = "chat";
    if (m.type !== undefined) {
      if (m.type !== "chat" && m.type !== "image") throw new Error(`${where}: "type" must be "chat" or "image"`);
      type = m.type;
    }
    if (m.api !== undefined) {
      if (typeof m.api !== "string" || !m.api.trim()) throw new Error(`${where}: "api" must be a non-empty string`);
      const api = m.api.trim();
      if (type === "chat" && !isChatApi(api)) {
        throw new Error(`${where}: "api" must be one of ${CHAT_API_KINDS.join(", ")}`);
      }
      if (type === "image" && isChatApi(api)) {
        throw new Error(`${where}: image preset cannot use chat "api" "${api}"`);
      }
    }
    if (m.input !== undefined) {
      if (
        !Array.isArray(m.input) ||
        m.input.length === 0 ||
        !m.input.every((v) => v === "text" || v === "image")
      ) {
        throw new Error(`${where}: "input" must be a non-empty array of "text" | "image"`);
      }
    }
    if (m.output !== undefined) {
      if (
        !Array.isArray(m.output) ||
        m.output.length === 0 ||
        !m.output.every((v) => v === "text" || v === "image") ||
        !m.output.includes("image")
      ) {
        throw new Error(`${where}: "output" must be a non-empty array of "text" | "image" containing "image"`);
      }
    }
    const cost = m.cost !== undefined ? parseCost(m.cost, where, type) : undefined;
    return { ...(m as object), provider: PRESETS, id, type, cost } as CatalogModel;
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
