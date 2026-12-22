// The three commands:
//   /tap    providers.json → API key → fetch models → tick models → model presets → multiplier → pi's models.json
//   /untap  remove a relay provider from pi's models.json
//   /price  re-price a provider in pi's models.json with a new multiplier
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { buildModel, looksLikeChatModel, looksLikeImageModel, mergeExisting, type ModelEntry, safeCompat } from "./build.ts";
import { type CatalogCost, type CatalogModel, findOfficial, formatPrice, prepareCatalog, scaleCost } from "./catalog.ts";
import { type ModelType, PRESETS, type ProviderDef, type SettingsDir } from "./config.ts";
import { fetchRemoteModels } from "./discover.ts";
import type { JSONPath } from "./jsonc.ts";
import type { ModelsDoc, Store } from "./store.ts";
import { pickMany, withLoader } from "./ui.ts";

const COST_DIMS = ["input", "output", "cacheRead", "cacheWrite", "imageOutput"] as const;

/** Write models.json, let pi reload it, and roll back if pi rejects the result. */
export async function commit(store: Store, ctx: ExtensionContext, edits: Array<[JSONPath, unknown]>) {
  const before = ctx.modelRegistry.getError();
  const backup = store.editModels(edits);
  await ctx.modelRegistry.refresh();
  const after = ctx.modelRegistry.getError();
  if (after && after !== before) {
    if (backup) {
      store.restore(backup);
      await ctx.modelRegistry.refresh();
    }
    throw new Error(`pi rejected the new models.json${backup ? " (rolled back)" : ""}:\n${after}`);
  }
}

/** Parse "0.5", "50%", "x0.5". Empty → undefined, invalid → null. */
export function parseMultiplier(input: string): number | undefined | null {
  const s = input.trim().replace(/^[x×*]/i, "");
  if (!s) return undefined;
  const n = s.endsWith("%") ? Number(s.slice(0, -1)) / 100 : Number(s);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Providers in pi's models.json that list their own models. */
function listedProviders(doc: ModelsDoc): string[] {
  return Object.entries(doc.providers)
    .filter(([, p]) => p.baseUrl && Array.isArray(p.models))
    .map(([id]) => id)
    .sort();
}

/** Presets on top of pi's config for the same model, so a preset only needs the fields that differ. */
export function withPresets(presets: CatalogModel[], builtin: CatalogModel[]): CatalogModel[] {
  const merged = presets.map((p) => {
    const type: ModelType = p.type ?? "chat";
    const base = findOfficial(builtin, p.id, type);
    if (!base) return { ...p, type };
    const api = p.api ?? base.api;
    const compat = p.compat ?? safeCompat(base, api);
    return {
      ...base,
      ...p,
      type,
      api,
      cost: p.cost ?? base.cost,
      compat,
      thinkingLevelMap: p.thinkingLevelMap ?? (api === base.api ? base.thinkingLevelMap : undefined),
    };
  });
  return [...merged, ...builtin];
}

/** Official configs: model-presets.json first, then pi's catalog (minus the user's own providers). */
function officialCatalog(dir: SettingsDir, ctx: ExtensionContext, store: Store): CatalogModel[] {
  const own = new Set(listedProviders(store.readModels()));
  const reg = ctx.modelRegistry as unknown as {
    getAll: () => CatalogModel[];
    getModelsOfType?: (type: string) => CatalogModel[];
  };
  const chat = (reg.getAll() ?? []).map((m) => ({ ...m, type: (m.type ?? "chat") as ModelType }));
  const image = (reg.getModelsOfType?.("image") ?? []).map((m) => ({ ...m, type: "image" as const }));
  return withPresets(dir.presets(), prepareCatalog([...chat, ...image], own));
}

const modelTypeOf = (m: ModelEntry): ModelType => (m.type === "image" ? "image" : "chat");

/** Current multiplier of priced models, when all positive official dimensions agree. */
export function currentMultiplier(
  models: ModelEntry[],
  official: (id: string, type: ModelType) => CatalogCost | undefined,
): number | undefined {
  const priced: Array<{ cur: CatalogCost; off: CatalogCost }> = [];
  let anchor: { curVal: number; offVal: number } | undefined;

  for (const m of models) {
    const cur = m.cost as CatalogCost | undefined;
    const off = official(m.id, modelTypeOf(m));
    if (!cur || !off) continue;
    priced.push({ cur, off });
    for (const dim of COST_DIMS) {
      const offVal = off[dim];
      const curVal = cur[dim];
      if (typeof offVal === "number" && offVal > 0 && typeof curVal === "number" && Number.isFinite(curVal)) {
        if (!anchor || offVal > anchor.offVal) {
          anchor = { curVal, offVal };
        }
      }
    }
  }

  if (!anchor) return undefined;
  const candidate = Math.round((anchor.curVal / anchor.offVal) * 1e4) / 1e4;
  if (!Number.isFinite(candidate) || candidate < 0) return undefined;

  for (const { cur, off } of priced) {
    const expected = scaleCost(off, candidate);
    let compared = 0;
    for (const dim of COST_DIMS) {
      const offVal = off[dim];
      if (typeof offVal !== "number" || offVal <= 0) continue;
      const curVal = cur[dim];
      if (curVal === undefined) continue;
      const expVal = expected[dim];
      if (typeof curVal !== "number" || typeof expVal !== "number") return undefined;
      // Allow tolerance for 4-decimal multiplier half-step rounding plus 6-decimal scaleCost rounding
      const tol = offVal * 5e-5 + 1e-6;
      if (Math.abs(curVal - expVal) > tol) return undefined;
      compared++;
    }
    if (compared === 0) return undefined;
  }

  return candidate;
}

/** Ask for a multiplier until valid. Empty keeps `current`, else means no price. Undefined = cancelled. */
async function askMultiplier(ctx: ExtensionContext, current: number | undefined): Promise<number | "none" | undefined> {
  for (;;) {
    const hint = current !== undefined ? `current ${current}; empty keeps it` : "e.g. 0.5; empty = no price";
    const raw = await ctx.ui.input("Price multiplier of the official price (0.5 = 50%)", hint);
    if (raw === undefined) return undefined;
    const k = parseMultiplier(raw);
    if (k === null) {
      ctx.ui.notify(`Not a multiplier: ${raw}`, "warning");
      continue;
    }
    return k ?? current ?? "none";
  }
}

function load<T>(ctx: ExtensionContext, dir: SettingsDir, read: () => T): T | undefined {
  try {
    return read();
  } catch (e) {
    ctx.ui.notify(`${(e as Error).message}\nFix it in ${dir.dir}`, "error");
    return undefined;
  }
}

export async function addRelay(store: Store, dir: SettingsDir, ctx: ExtensionContext) {
  if (ctx.mode !== "tui") return ctx.ui.notify("/tap needs the interactive TUI", "error");
  const defs = load(ctx, dir, () => dir.providers());
  if (!defs) return;
  if (!defs.length) return ctx.ui.notify(`No relays yet. Add them to ${dir.providersPath} (see the example in the file).`, "warning");
  const doc = store.readModels();

  // 1. Provider
  const labels = defs.map((d) => {
    const have = doc.providers[d.id]?.models?.length;
    return `${d.id}  ${d.baseUrl}  ${d.api}${have ? `  (${have} models)` : ""}`;
  });
  const picked = await ctx.ui.select("Relay to log in to", labels);
  if (!picked) return;
  const def: ProviderDef = defs[labels.indexOf(picked)];
  const existing = doc.providers[def.id];

  // Guard against overwriting a mixed or opposite-type provider
  if (existing?.models?.some((m) => (m.type ?? "chat") !== def.type)) {
    return ctx.ui.notify(
      `Provider "${def.id}" in models.json already contains models of a different type than "${def.type}". Refusing to overwrite a mixed/opposite-type provider.`,
      "error",
    );
  }

  // 2. API key
  const oldKey = existing?.apiKey;
  const key = (await ctx.ui.input(`API key for ${def.id}`, oldKey ? "empty keeps the current key" : "sk-..."))?.trim() || oldKey;
  if (!key) return;

  // 3. Fetch models
  let remote;
  try {
    remote = await withLoader(ctx, `Fetching models from ${def.baseUrl}`, (signal) => fetchRemoteModels(def.baseUrl, def.api, key, { signal }));
  } catch (e) {
    return ctx.ui.notify(`Could not list models: ${(e as Error).message}`, "error");
  }
  if (!remote) return;

  // 4. Pick models
  const catalog = load(ctx, dir, () => officialCatalog(dir, ctx, store));
  if (!catalog) return;
  const current = new Set((existing?.models ?? []).map((m) => m.id));
  const remoteIds = new Set(remote.models.map((m) => m.id));
  const preselect = (mid: string) => {
    if (current.size) return current.has(mid);
    if (remote.models.length > 12) return false;
    if (def.type === "image") {
      const o = findOfficial(catalog, mid, "image");
      return o?.type === "image" || looksLikeImageModel(mid);
    }
    return looksLikeChatModel(mid);
  };
  const tagFor = (mid: string) => {
    const o = findOfficial(catalog, mid, def.type);
    if (!o) return undefined;
    return o.provider === PRESETS ? { text: "preset", color: "success" as const } : { text: "pi", color: "accent" as const };
  };
  const items = [
    ...remote.models.map((m) => ({ id: m.id, label: m.id, checked: preselect(m.id), tag: tagFor(m.id) })),
    ...[...current].filter((mid) => !remoteIds.has(mid)).map((mid) => ({ id: mid, label: mid, checked: true, tag: { text: "not offered", color: "warning" as const } })),
  ];
  const selected = await pickMany(ctx, `Models to import into ${def.id}`, items, `${remote.models.length} models · preset = model-presets.json · pi = pi's built-in config`);
  if (!selected?.length) return;

  // 5. Official config and price for each model, then the multiplier
  const officials = new Map(selected.map((mid) => [mid, findOfficial(catalog, mid, def.type)]));
  const officialCost = (mid: string, type: ModelType = def.type) =>
    type === def.type ? officials.get(mid)?.cost : findOfficial(catalog, mid, type)?.cost;
  const hasImageCost = selected.some((mid) => officials.get(mid)?.cost?.imageOutput !== undefined);
  const confirmTitle = hasImageCost
    ? "Confirm prices (USD per 1M tokens, input / output / image output)"
    : "Confirm prices (USD per 1M tokens, input / output)";
  let k: number | "none" | undefined;
  for (;;) {
    k = await askMultiplier(ctx, currentMultiplier(existing?.models ?? [], officialCost));
    if (k === undefined) return;
    if (k === "none") break;
    const lines = selected.map((mid) => {
      const o = officials.get(mid);
      if (!o?.cost) return `${mid}: no official price, left unpriced (add it to model-presets.json)`;
      return `${mid}: ${formatPrice(o.cost)} (${o.provider}) → ${formatPrice(scaleCost(o.cost, k as number))}`;
    });
    if (await ctx.ui.confirm(confirmTitle, lines.join("\n"))) break;
  }

  // 6. Write pi's models.json
  const remoteMeta = new Map(remote.models.map((m) => [m.id, m]));
  const oldEntries = new Map((existing?.models ?? []).map((m) => [m.id, m]));
  const models = selected.map((mid) => {
    const base = officialCost(mid, def.type);
    const cost = typeof k === "number" && base ? scaleCost(base, k) : undefined;
    const entry = buildModel({ id: mid, api: def.api, type: def.type, official: officials.get(mid), remote: remoteMeta.get(mid), cost });
    const old = oldEntries.get(mid);
    return old ? mergeExisting(old, entry) : entry;
  });
  let provider: Record<string, unknown>;
  if (def.type === "image") {
    const { api: _staleApi, ...restExisting } = existing ?? {};
    provider = { ...restExisting, ...(def.name ? { name: def.name } : {}), baseUrl: def.baseUrl, apiKey: key, models };
  } else {
    provider = { ...existing, ...(def.name ? { name: def.name } : {}), baseUrl: def.baseUrl, api: def.api, apiKey: key, models };
  }
  try {
    await commit(store, ctx, [[["providers", def.id], provider]]);
  } catch (e) {
    return ctx.ui.notify((e as Error).message, "error");
  }
  const added = selected.filter((m) => !current.has(m)).length;
  const removed = [...current].filter((m) => !selected.includes(m)).length;
  const suffix = def.type === "image" ? "" : " Use /model to switch.";
  ctx.ui.notify(`${def.id}: ${selected.length} models configured (${added} new, ${removed} removed).${suffix}`, "info");
}

export async function removeRelay(store: Store, ctx: ExtensionContext) {
  const doc = store.readModels();
  const ids = listedProviders(doc);
  if (!ids.length) return ctx.ui.notify("No relay providers in models.json.", "info");
  const labels = ids.map((id) => `${id}  ${doc.providers[id].baseUrl}  (${doc.providers[id].models!.length} models)`);
  const picked = await ctx.ui.select("Relay to log out of", labels);
  if (!picked) return;
  const id = ids[labels.indexOf(picked)];
  if (!(await ctx.ui.confirm(`Remove ${id}?`, `Deletes the "${id}" provider, its API key and ${doc.providers[id].models!.length} models from models.json.`))) return;
  try {
    await commit(store, ctx, [[["providers", id], undefined]]);
  } catch (e) {
    return ctx.ui.notify((e as Error).message, "error");
  }
  ctx.ui.notify(`${id} removed.`, "info");
}

export async function repriceRelay(store: Store, dir: SettingsDir, ctx: ExtensionContext) {
  const doc = store.readModels();
  const ids = listedProviders(doc);
  if (!ids.length) return ctx.ui.notify("No relay providers in models.json.", "info");
  const catalog = load(ctx, dir, () => officialCatalog(dir, ctx, store));
  if (!catalog) return;
  const officialCost = (mid: string, type: ModelType) => findOfficial(catalog, mid, type)?.cost;
  const labels = ids.map((id) => {
    const k = currentMultiplier(doc.providers[id].models!, officialCost);
    return `${id}  (${doc.providers[id].models!.length} models${k !== undefined ? `, ×${k}` : ""})`;
  });
  const picked = await ctx.ui.select("Provider to re-price", labels);
  if (!picked) return;
  const id = ids[labels.indexOf(picked)];
  const models = doc.providers[id].models!;

  const hasImageCost = models.some((m) => {
    const off = officialCost(m.id, modelTypeOf(m));
    const cur = m.cost as CatalogCost | undefined;
    return off?.imageOutput !== undefined || cur?.imageOutput !== undefined;
  });
  const confirmTitle = hasImageCost
    ? `New prices for ${id} (USD per 1M tokens, input / output / image output)`
    : `New prices for ${id} (USD per 1M tokens, input / output)`;

  let k: number | "none" | undefined;
  for (;;) {
    k = await askMultiplier(ctx, currentMultiplier(models, officialCost));
    if (k === undefined) return;
    const lines = models.map((m) => {
      const off = officialCost(m.id, modelTypeOf(m));
      const cur = m.cost as CatalogCost | undefined;
      if (!off) return `${m.id}: no official price, unchanged (${formatPrice(cur)})`;
      return `${m.id}: ${formatPrice(cur)} → ${k === "none" ? "no price" : formatPrice(scaleCost(off, k as number))}`;
    });
    if (await ctx.ui.confirm(confirmTitle, lines.join("\n"))) break;
  }

  const next = models.map((m) => {
    const off = officialCost(m.id, modelTypeOf(m));
    if (!off) return m;
    const { cost: _old, ...rest } = m;
    return k === "none" ? rest : { ...rest, cost: scaleCost(off, k as number) };
  });
  try {
    await commit(store, ctx, [[["providers", id, "models"], next]]);
  } catch (e) {
    return ctx.ui.notify((e as Error).message, "error");
  }
  ctx.ui.notify(`${id}: prices updated${k === "none" ? " (removed)" : ` to ×${k}`}.`, "info");
}
