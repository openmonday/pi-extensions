// /relay: a /login-style flow for third-party relays.
// Pick (or add) a provider → paste the key → tick models → confirm prices → write models.json.
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { buildModel, deriveOrigin, globMatch, guessApi, layoutProvider, looksLikeChatModel, mergeExisting, type ModelEntry, suggestProviderId } from "./build.ts";
import { type CatalogCost, type CatalogModel, findOfficial, findPrice, formatPrice, prepareCatalog, scaleCost } from "./catalog.ts";
import type { SettingsDir } from "./config.ts";
import { fetchRemoteModels } from "./discover.ts";
import type { JSONPath } from "./jsonc.ts";
import type { ModelsDoc, Store } from "./store.ts";
import { pickMany, withLoader } from "./ui.ts";

const NEW = "+ Add a relay (enter its URL)";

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

/** Parse "0.5", "50%", "x0.5". Empty means "no price". */
export function parseDiscount(input: string): number | undefined | null {
  const s = input.trim().replace(/^[x×*]/i, "");
  if (!s) return undefined;
  const n = s.endsWith("%") ? Number(s.slice(0, -1)) / 100 : Number(s);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Existing relay-like providers: custom entries in models.json that have a baseUrl and models. */
function relays(doc: ModelsDoc): string[] {
  return Object.entries(doc.providers)
    .filter(([, p]) => p.baseUrl && Array.isArray(p.models))
    .map(([id]) => id)
    .sort();
}

export async function relayFlow(store: Store, dir: SettingsDir, ctx: ExtensionCommandContext) {
  if (ctx.mode !== "tui") return ctx.ui.notify("/relay needs the interactive TUI", "error");
  let loaded;
  try {
    loaded = dir.load();
  } catch (e) {
    return ctx.ui.notify(`${(e as Error).message}\nFix it in ${dir.dir}`, "error");
  }
  const { settings, prices } = loaded;
  const doc = store.readModels();
  const existingIds = relays(doc);

  // 1. Provider
  const labels = existingIds.map((id) => `${id}  ${doc.providers[id].baseUrl}  (${doc.providers[id].models!.length} models)`);
  const picked = await ctx.ui.select("Select a provider", [NEW, ...labels]);
  if (!picked) return;
  let id: string;
  let origin: string;
  const existing = picked === NEW ? undefined : existingIds[labels.indexOf(picked)];
  if (existing) {
    id = existing;
    origin = deriveOrigin(doc.providers[id].baseUrl!);
  } else {
    const url = (await ctx.ui.input("Relay URL", "https://api.example.com"))?.trim();
    if (!url) return;
    try {
      origin = deriveOrigin(url);
    } catch {
      return ctx.ui.notify(`Not a URL: ${url}`, "error");
    }
    const suggested = suggestProviderId(origin, new Set(Object.keys(doc.providers)));
    id = (await ctx.ui.input("Provider name", suggested))?.trim() || suggested;
    if (doc.providers[id]) return ctx.ui.notify(`"${id}" already exists in models.json; pick it from the list instead.`, "error");
  }

  // 2. API key
  const oldKey = existing ? doc.providers[id].apiKey : undefined;
  const key = (await ctx.ui.input(`API key for ${id}`, oldKey ? "leave empty to keep the current key" : "sk-..."))?.trim() || oldKey;
  if (!key) return;

  // 3. Models
  let remote;
  try {
    remote = await withLoader(ctx, `Fetching models from ${origin}`, (signal) => fetchRemoteModels(origin, key, { signal }));
  } catch (e) {
    return ctx.ui.notify(`Could not list models: ${(e as Error).message}`, "error");
  }
  if (!remote) return;
  const catalog = prepareCatalog(ctx.modelRegistry.getAll() as unknown as CatalogModel[], new Set(existingIds));
  const current = new Set((existing ? doc.providers[id].models! : []).map((m) => m.id));
  const remoteIds = new Set(remote.models.map((m) => m.id));
  const preselect = (mid: string) => (existing ? current.has(mid) : remote.models.length <= 12 && looksLikeChatModel(mid));
  const items = [
    ...remote.models.map((m) => ({
      id: m.id,
      label: m.id,
      checked: preselect(m.id),
      tag: findOfficial(catalog, m.id) ? { text: "known", color: "success" as const } : undefined,
    })),
    ...[...current].filter((mid) => !remoteIds.has(mid)).map((mid) => ({ id: mid, label: mid, checked: true, tag: { text: "not offered", color: "warning" as const } })),
  ];
  const selected = await pickMany(ctx, `Models to import into ${id}`, items, `${remote.models.length} models · "known" = specs and price found in pi's catalog`);
  if (!selected?.length) return;

  // 4. Price: prices.json first, then pi's catalog
  const officials = new Map(selected.map((mid) => [mid, findOfficial(catalog, mid)]));
  const basePrice = new Map<string, { cost: CatalogCost; from: string }>();
  for (const mid of selected) {
    const own = findPrice(prices, mid, globMatch);
    const cat = officials.get(mid)?.cost;
    if (own) basePrice.set(mid, { cost: own, from: "prices.json" });
    else if (cat) basePrice.set(mid, { cost: cat, from: officials.get(mid)!.provider });
  }
  let k: number | undefined;
  for (;;) {
    const raw = await ctx.ui.input("Price multiplier of the official price (0.5 = 50%; empty = no price)", "e.g. 0.5");
    if (raw === undefined) return;
    const parsed = parseDiscount(raw);
    if (parsed === null) {
      ctx.ui.notify(`Not a multiplier: ${raw}`, "warning");
      continue;
    }
    k = parsed;
    if (k === undefined) break;
    const lines = selected.map((mid) => {
      const b = basePrice.get(mid);
      if (!b) return `${mid}: no official price, left unpriced (add it to prices.json)`;
      return `${mid}: ${formatPrice(b.cost)} (${b.from}) → ${formatPrice(scaleCost(b.cost, k!))}`;
    });
    if (await ctx.ui.confirm("Confirm prices (USD per 1M tokens, input / output)", lines.join("\n"))) break;
  }

  // 5. Build and write
  const remoteMeta = new Map(remote.models.map((m) => [m.id, m]));
  const oldEntries = new Map((existing ? doc.providers[id].models! : []).map((m) => [m.id, m]));
  const layout = layoutProvider(
    selected.map((mid) => {
      const official = officials.get(mid);
      const api = guessApi(mid, settings.protocols, official);
      const base = basePrice.get(mid)?.cost;
      const cost = k !== undefined && base ? scaleCost(base, k) : undefined;
      let entry: ModelEntry = buildModel({ id: mid, api, settings, official, remote: remoteMeta.get(mid), cost });
      const old = oldEntries.get(mid);
      if (old) {
        entry = mergeExisting(old, entry, "fill");
        if (cost) entry.cost = cost;
      }
      return { entry, api };
    }),
    origin,
  );
  const provider = existing
    ? { ...doc.providers[id], baseUrl: layout.baseUrl, api: layout.api, apiKey: key, models: layout.models }
    : { name: id, baseUrl: layout.baseUrl, api: layout.api, apiKey: key, models: layout.models };
  try {
    await commit(store, ctx, [[["providers", id], provider]]);
  } catch (e) {
    return ctx.ui.notify((e as Error).message, "error");
  }
  // Record the catalog prices used so they can be corrected in prices.json later.
  if (k !== undefined) {
    const fromCatalog = Object.fromEntries([...basePrice].filter(([, b]) => b.from !== "prices.json").map(([mid, b]) => [mid, b.cost]));
    try {
      dir.addPrices(fromCatalog);
    } catch (e) {
      ctx.ui.notify(`Could not update prices.json: ${(e as Error).message}`, "warning");
    }
  }
  const added = selected.filter((m) => !current.has(m)).length;
  const removed = [...current].filter((m) => !selected.includes(m)).length;
  ctx.ui.notify(`${id}: ${selected.length} models configured (${added} new, ${removed} removed). Use /model to switch.`, "info");
}
