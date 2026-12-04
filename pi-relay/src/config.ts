// User-editable settings in ~/.pi/agent/extensions/pi-relay/ (JSON with comments):
//   settings.json  protocols, defaults and rules applied to imported models
//   prices.json    official prices the multiplier is applied to
// Both are created with defaults on first use and re-read on every /relay run.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CatalogCost } from "./catalog.ts";
import { applyJsonEdits, parseJsonc } from "./jsonc.ts";

export type ApiKind = "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai";
export const API_KINDS: readonly ApiKind[] = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"];

export interface Rule {
  /** Glob(s) matched against the model id, case-insensitive. */
  match: string | string[];
  /** Only for these APIs. */
  api?: string | string[];
  /** Fields deep-merged into the model entry. */
  set: Record<string, unknown>;
}

export interface Settings {
  /** Model id glob → protocol, first match wins. */
  protocols: Record<string, ApiKind>;
  /** Copy specs (context window, max tokens, thinking levels…) from pi's built-in catalog. */
  catalog: boolean;
  defaults: Record<string, unknown>;
  rules: Rule[];
}

export type Prices = Record<string, CatalogCost>;

export const SETTINGS_TEXT = `// pi-relay settings. Re-read on every /relay run.
// Each model is built as: defaults → pi's catalog (if "catalog") → price → rules.
{
  // Protocol per model id (glob, case-insensitive), first match wins.
  // Unmatched ids use the protocol from pi's catalog, else openai-completions.
  "protocols": {
    "*/*": "openai-completions",
    "*claude*": "anthropic-messages",
    "gpt-*": "openai-responses",
    "codex*": "openai-responses",
    "*gemini*": "google-generative-ai"
  },
  // Take context window, max tokens, input types and thinking levels from pi's catalog when it knows the model.
  "catalog": true,
  // Fields every imported model starts with.
  "defaults": {
    "reasoning": true,
    "input": ["text", "image"],
    "contextWindow": 1048576,
    "maxTokens": 65536
  },
  // Extra fields for matching models: { "match": "glob", "api"?: "...", "set": { ... } }
  "rules": [
    {
      "match": "*opus*",
      "api": "anthropic-messages",
      "set": {
        "compat": { "forceAdaptiveThinking": true },
        "thinkingLevelMap": { "off": null, "xhigh": "xhigh", "max": "max" }
      }
    }
  ]
}
`;

export const PRICES_TEXT = `// Official prices in USD per 1M tokens, keyed by model id (globs allowed).
// /relay applies your multiplier to these. Entries here win over pi's built-in prices;
// models priced from pi's catalog are added here so you can correct them later.
{
}
`;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function parseSettings(text: string): Settings {
  const raw = parseJsonc<Record<string, unknown>>(text, "settings.json");
  if (!isObject(raw)) throw new Error("settings.json must be an object");
  const protocols: Record<string, ApiKind> = {};
  if (raw.protocols !== undefined && !isObject(raw.protocols)) throw new Error(`settings.json: "protocols" must be an object`);
  for (const [glob, api] of Object.entries(raw.protocols ?? {})) {
    if (!API_KINDS.includes(api as ApiKind)) throw new Error(`settings.json: protocols["${glob}"] must be one of ${API_KINDS.join(", ")}`);
    protocols[glob] = api as ApiKind;
  }
  if (raw.defaults !== undefined && !isObject(raw.defaults)) throw new Error(`settings.json: "defaults" must be an object`);
  if (raw.rules !== undefined && !Array.isArray(raw.rules)) throw new Error(`settings.json: "rules" must be an array`);
  const rules = (raw.rules ?? []) as unknown[];
  rules.forEach((r, i) => {
    if (!isObject(r) || !(typeof r.match === "string" || Array.isArray(r.match)) || !isObject(r.set)) {
      throw new Error(`settings.json: rules[${i}] needs "match" (string or array) and "set" (object)`);
    }
  });
  return { protocols, catalog: raw.catalog !== false, defaults: (raw.defaults ?? {}) as Record<string, unknown>, rules: rules as Rule[] };
}

export function parsePrices(text: string): Prices {
  const raw = parseJsonc<unknown>(text, "prices.json");
  if (!isObject(raw)) throw new Error("prices.json must be an object");
  for (const [id, c] of Object.entries(raw)) {
    if (!isObject(c) || typeof c.input !== "number" || typeof c.output !== "number") {
      throw new Error(`prices.json: "${id}" needs numeric "input" and "output"`);
    }
  }
  return Object.fromEntries(
    Object.entries(raw as Record<string, CatalogCost>).map(([id, c]) => [id, { ...c, cacheRead: c.cacheRead ?? 0, cacheWrite: c.cacheWrite ?? 0 }]),
  );
}

export class SettingsDir {
  readonly dir: string;
  readonly settingsPath: string;
  readonly pricesPath: string;

  constructor(dir: string) {
    this.dir = dir;
    this.settingsPath = join(dir, "settings.json");
    this.pricesPath = join(dir, "prices.json");
  }

  private read(path: string, seed: string): string {
    if (!existsSync(path)) {
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(path, seed);
    }
    return readFileSync(path, "utf8");
  }

  load(): { settings: Settings; prices: Prices } {
    return {
      settings: parseSettings(this.read(this.settingsPath, SETTINGS_TEXT)),
      prices: parsePrices(this.read(this.pricesPath, PRICES_TEXT)),
    };
  }

  /** Add prices for ids not in prices.json yet, keeping comments and existing entries. */
  addPrices(entries: Record<string, CatalogCost>) {
    const text = this.read(this.pricesPath, PRICES_TEXT);
    const existing = parsePrices(text);
    const edits = Object.entries(entries)
      .filter(([id]) => !(id in existing))
      .map(([id, cost]) => [[id], cost] as [string[], unknown]);
    if (edits.length) writeFileSync(this.pricesPath, applyJsonEdits(text, edits));
  }
}
