// Look up a third-party model id in pi's built-in catalog to recover the
// official capabilities and price. Pure functions over a plain model list.

export interface CatalogCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  imageOutput?: number;
  tiers?: Array<{ inputTokensAbove: number; input: number; output: number; cacheRead: number; cacheWrite: number }>;
}

export interface CatalogModel {
  provider: string;
  id: string;
  name?: string;
  type?: "chat" | "image";
  api: string;
  reasoning?: boolean;
  input?: string[];
  output?: string[];
  inputLimits?: Record<string, unknown>;
  contextWindow?: number;
  maxTokens?: number;
  cost?: CatalogCost;
  thinkingLevelMap?: Record<string, string | null>;
  compat?: Record<string, unknown>;
}

/** First-party providers, most authoritative first. */
export const OFFICIAL_PROVIDERS = ["anthropic", "openai", "google", "deepseek", "xai", "zai", "moonshotai", "minimax", "mistral", "xiaomi", "meta", "groq", "cerebras"];

/** Resellers and clouds: used only as a last resort (prices can differ from the vendor's). */
export const AGGREGATORS = new Set([
  "openrouter",
  "vercel-ai-gateway",
  "amazon-bedrock",
  "azure",
  "github-copilot",
  "opencode",
  "opencode-go",
  "radius",
  "cloudflare-ai-gateway",
  "cloudflare-workers-ai",
  "huggingface",
  "together",
  "fireworks",
  "baseten",
  "nvidia",
  "google-vertex",
  "openai-codex",
]);

/** Canonical form of a model id for cross-provider matching. */
export function normalizeId(id: string): string {
  let s = id.trim().toLowerCase();
  s = s.replace(/^\[[^\]]*\]\s*/, "").replace(/\s*\[[^\]]*\]$/, ""); // [tag] prefixes / [1m] suffixes
  s = s.replace(/^~/, "");
  s = s.replace(/^.*\//, ""); // vendor/ and accounts/x/models/ prefixes
  s = s.replace(/:[a-z0-9-]+$/, ""); // :free, :batch
  s = s.replace(/[-@]20\d{2}-?\d{2}-?\d{2}$/, ""); // date stamps
  s = s.replace(/-v\d+:\d+$/, "");
  return s;
}

function rank(provider: string): number {
  const i = OFFICIAL_PROVIDERS.indexOf(provider);
  if (i >= 0) return i;
  return AGGREGATORS.has(provider) ? 1000 : 100;
}

/** Catalog entries sorted most authoritative first, excluding the user's own providers. */
export function prepareCatalog(all: CatalogModel[], exclude: Set<string>): CatalogModel[] {
  return all.filter((m) => !exclude.has(m.provider)).sort((a, b) => rank(a.provider) - rank(b.provider));
}

/** Best official match for `id` and `type`, or undefined. `catalog` must come from prepareCatalog. */
export function findOfficial(catalog: CatalogModel[], id: string, type: "chat" | "image" = "chat"): CatalogModel | undefined {
  const typed = catalog.filter((m) => (m.type ?? "chat") === type);
  const exact = typed.find((m) => m.id === id && !AGGREGATORS.has(m.provider));
  if (exact) return exact;
  const norm = normalizeId(id);
  return typed.find((m) => normalizeId(m.id) === norm);
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;

export function scaleCost(cost: CatalogCost, k: number): CatalogCost {
  const out: CatalogCost = {
    input: round(cost.input * k),
    output: round(cost.output * k),
    cacheRead: round(cost.cacheRead * k),
    cacheWrite: round(cost.cacheWrite * k),
  };
  if (cost.imageOutput !== undefined) out.imageOutput = round(cost.imageOutput * k);
  if (cost.tiers?.length)
    out.tiers = cost.tiers.map((t) => ({
      inputTokensAbove: t.inputTokensAbove,
      input: round(t.input * k),
      output: round(t.output * k),
      cacheRead: round(t.cacheRead * k),
      cacheWrite: round(t.cacheWrite * k),
    }));
  return out;
}

export function formatPrice(cost: { input?: number; output?: number; imageOutput?: number } | undefined): string {
  if (!cost) return "—";
  const f = (n: number) => `$${Number(n.toFixed(4))}`;
  const input = cost.input ?? 0;
  const output = cost.output ?? 0;
  if (cost.imageOutput !== undefined) {
    if (input === 0 && output === 0) return `${f(cost.imageOutput)} img`;
    return `${f(input)} / ${f(output)} / ${f(cost.imageOutput)} img`;
  }
  return `${f(input)} / ${f(output)}`;
}
