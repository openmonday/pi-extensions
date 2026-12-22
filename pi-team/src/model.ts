import type { Model } from "@earendil-works/pi-ai";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

export interface ModelLookup {
  find(provider: string, modelId: string): Model<any> | undefined;
  getAll(): Model<any>[];
  getAvailable?(): Model<any>[];
}

/**
 * Resolve "provider/modelId" exactly, else fuzzy-match ("haiku", "sonnet 4.5")
 * against models that have auth configured. Returns an error string on failure.
 */
export function resolveModel(input: string, registry: ModelLookup): Model<any> | string {
  const models = registry.getAvailable?.() ?? registry.getAll();
  const query = input.trim().toLowerCase();

  let best: Model<any> | undefined;
  let bestScore = 0;
  for (const m of models) {
    const id = m.id.toLowerCase();
    const name = m.name.toLowerCase();
    const full = `${m.provider}/${m.id}`.toLowerCase();
    let score = 0;
    if (id === query || full === query) score = 100;
    else if (full.includes(query)) score = 60 + (query.length / full.length) * 30;
    else if (name.includes(query)) score = 40 + (query.length / name.length) * 20;
    else if (query.split(/[\s\-/]+/).every((p) => full.includes(p) || name.includes(p))) score = 20;
    if (score > bestScore) {
      bestScore = score;
      best = m;
    }
  }
  if (best) return registry.find(best.provider, best.id) ?? best;

  const list = models
    .map((m) => `  ${m.provider}/${m.id}`)
    .sort()
    .join("\n");
  return `Model not found: "${input}".\n\nAvailable models:\n${list}`;
}
