// The three commands:
//   /add-relay      providers.json → API key → fetch models → tick models → model presets → multiplier → pi's models.json
//   /remove-relay   remove a relay provider from pi's models.json
//   /reprice-relay  re-price a provider in pi's models.json with a new multiplier
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { buildModel, looksLikeChatModel, safeCompat, mergeExisting, type ModelEntry } from "./build.ts";
import { type CatalogCost, type CatalogModel, findOfficial, formatPrice, prepareCatalog, scaleCost } from "./catalog.ts";
import { PRESETS, type ProviderDef, type SettingsDir } from "./config.ts";
import { fetchRemoteModels } from "./discover.ts";
import type { JSONPath } from "./jsonc.ts";
import type { ModelsDoc, Store } from "./store.ts";
import { pickMany, withLoader } from "./ui.ts";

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
    const base = findOfficial(builtin, p.id);
    if (!base) return p;
    const api = p.api ?? base.api;
    const compat = p.compat ?? safeCompat(base, api);
    return { ...base, ...p, api, cost: p.cost ?? base.cost, compat, thinkingLevelMap: p.thinkingLevelMap ?? (api === base.api ? base.thinkingLevelMap : undefined) };
  });
  return [...merged, ...builtin];
}

/** Official configs: model-presets.json first, then pi's catalog (minus the user's own providers). */
function officialCatalog(dir: SettingsDir, ctx: ExtensionContext, store: Store): CatalogModel[] {
  const own = new Set(listedProviders(store.readModels()));
  return withPresets(dir.presets(), prepareCatalog(ctx.modelRegistry.getAll() as unknown as CatalogModel[], own));
}

/** Current multiplier of priced models, when they all agree (rounded to 4 digits). */
export function currentMultiplier(models: ModelEntry[], official: (id: string) => CatalogCost | undefined): number | undefined {
  const ks = new Set<number>();
  for (const m of models) {
    const cur = m.cost as CatalogCost | undefined;
    const off = official(m.id);
    if (cur && off?.input) ks.add(Math.round((cur.input / off.input) * 1e4) / 1e4);
  }
  return ks.size === 1 ? [...ks][0] : undefined;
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
  if (ctx.mode !== "tui") return ctx.ui.notify("/add-relay needs the interactive TUI", "error");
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
  const preselect = (mid: string) => (current.size ? current.has(mid) : remote.models.length <= 12 && looksLikeChatModel(mid));
  const tagFor = (mid: string) => {
    const o = findOfficial(catalog, mid);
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
  const officials = new Map(selected.map((mid) => [mid, findOfficial(catalog, mid)]));
  const officialCost = (mid: string) => officials.get(mid)?.cost;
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
    if (await ctx.ui.confirm("Confirm prices (USD per 1M tokens, input / output)", lines.join("\n"))) break;
  }

  // 6. Write pi's models.json
  const remoteMeta = new Map(remote.models.map((m) => [m.id, m]));
  const oldEntries = new Map((existing?.models ?? []).map((m) => [m.id, m]));
  const models = selected.map((mid) => {
    const base = officialCost(mid);
    const cost = typeof k === "number" && base ? scaleCost(base, k) : undefined;
    const entry = buildModel({ id: mid, api: def.api, official: officials.get(mid), remote: remoteMeta.get(mid), cost });
    const old = oldEntries.get(mid);
    return old ? mergeExisting(old, entry) : entry;
  });
  const provider = { ...existing, ...(def.name ? { name: def.name } : {}), baseUrl: def.baseUrl, api: def.api, apiKey: key, models };
  try {
    await commit(store, ctx, [[["providers", def.id], provider]]);
  } catch (e) {
    return ctx.ui.notify((e as Error).message, "error");
  }
  const added = selected.filter((m) => !current.has(m)).length;
  const removed = [...current].filter((m) => !selected.includes(m)).length;
  ctx.ui.notify(`${def.id}: ${selected.length} models configured (${added} new, ${removed} removed). Use /model to switch.`, "info");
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
  const officialCost = (mid: string) => findOfficial(catalog, mid)?.cost;
  const labels = ids.map((id) => {
    const k = currentMultiplier(doc.providers[id].models!, officialCost);
    return `${id}  (${doc.providers[id].models!.length} models${k !== undefined ? `, ×${k}` : ""})`;
  });
  const picked = await ctx.ui.select("Provider to re-price", labels);
  if (!picked) return;
  const id = ids[labels.indexOf(picked)];
  const models = doc.providers[id].models!;

  let k: number | "none" | undefined;
  for (;;) {
    k = await askMultiplier(ctx, currentMultiplier(models, officialCost));
    if (k === undefined) return;
    const lines = models.map((m) => {
      const off = officialCost(m.id);
      const cur = m.cost as CatalogCost | undefined;
      if (!off) return `${m.id}: no official price, unchanged (${formatPrice(cur)})`;
      return `${m.id}: ${formatPrice(cur)} → ${k === "none" ? "no price" : formatPrice(scaleCost(off, k as number))}`;
    });
    if (await ctx.ui.confirm(`New prices for ${id} (USD per 1M tokens, input / output)`, lines.join("\n"))) break;
  }

  const next = models.map((m) => {
    const off = officialCost(m.id);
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
