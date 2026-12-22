import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { SettingsDir } from "../src/config.ts";
import { addRelay, removeRelay, repriceRelay } from "../src/flow.ts";
import { Store } from "../src/store.ts";
import { Checklist } from "../src/ui.ts";
import { GOOD_KEY, startRelay } from "./relay.ts";

const cost = (input: number, output: number) => ({ input, output, cacheRead: input / 10, cacheWrite: input * 1.25 });
const CATALOG = [
  { provider: "anthropic", id: "claude-opus-5-5", api: "anthropic-messages", reasoning: true, input: ["text", "image"], contextWindow: 1000000, maxTokens: 128000, cost: cost(4, 20), thinkingLevelMap: { off: null, xhigh: "xhigh", max: "max" }, compat: { forceAdaptiveThinking: true } },
  { provider: "openai", id: "gpt-6.2-sol", api: "openai-responses", reasoning: true, input: ["text", "image"], contextWindow: 272000, maxTokens: 128000, cost: cost(2, 10) },
  { provider: "google", id: "gemini-4-hydrogen", api: "google-generative-ai", reasoning: true, input: ["text", "image"], contextWindow: 1048576, maxTokens: 65536, cost: cost(1.5, 7.5) },
  { provider: "deepseek", id: "deepseek-flash", api: "openai-completions", reasoning: true, input: ["text"], contextWindow: 1000000, maxTokens: 384000, cost: cost(0.3, 1.2) },
];
const ENTER = "\r";
const CTRL_A = "\x01";
const theme = { fg: (_c: string, s: string) => s, bg: (_c: string, s: string) => s, bold: (s: string) => s } as any;
const tui = { requestRender() {}, terminal: { rows: 40, columns: 100 } } as any;

function makeCtx(script: { select: string[]; input: string[]; keys: string[]; confirm?: boolean[] }) {
  const notes: Array<[string, string]> = [];
  const confirms: string[] = [];
  const ctx: any = {
    mode: "tui",
    hasUI: true,
    ui: {
      theme,
      notify: (msg: string, level: string) => notes.push([level, msg]),
      setStatus() {},
      select: async (_t: string, options: string[]) => {
        const want = script.select.shift() ?? "\0";
        return options.find((o) => o.startsWith(want));
      },
      input: async () => script.input.shift(),
      confirm: async (_t: string, msg: string) => (confirms.push(msg), script.confirm?.shift() ?? true),
      custom: (factory: any) =>
        new Promise((resolve) => {
          let comp: any;
          comp = factory(tui, theme, {}, (v: unknown) => (comp?.dispose?.(), resolve(v)));
          if (comp instanceof Checklist) for (const k of script.keys) comp.handleInput(k);
        }),
    },
    modelRegistry: { getAll: () => CATALOG, refresh: async () => {}, getError: () => undefined },
  };
  return { ctx, notes, confirms };
}

let relay: Awaited<ReturnType<typeof startRelay>>;
before(async () => {
  initTheme();
  relay = await startRelay();
});
after(() => {
  relay.server.closeAllConnections();
  relay.server.close();
});

function setup(providers: string, presets?: string) {
  const root = mkdtempSync(join(tmpdir(), "pi-tap-"));
  const store = new Store(root);
  const dir = new SettingsDir(join(root, "extensions", "pi-tap"));
  dir.providers(); // seed both files
  dir.presets();
  writeFileSync(dir.providersPath, providers);
  if (presets) writeFileSync(dir.presetsPath, presets);
  return { store, dir };
}

test("tap: provider → key → models → presets → multiplier → models.json", async () => {
  const { store, dir } = setup(
    `{ "fan": { "name": "Fan", "baseUrl": "${relay.url}/v1", "api": "openai-completions" } }`,
    `{ "deepseek-flash": { "maxTokens": 8000, "cost": { "input": 1, "output": 4 } } }`,
  );
  const { ctx, notes, confirms } = makeCtx({ select: ["fan"], input: [GOOD_KEY, "50%"], keys: [CTRL_A, ENTER] });
  await addRelay(store, dir, ctx);
  assert.deepEqual(notes.filter(([l]) => l === "error"), []);
  assert.match(confirms[0], /claude-opus-5-5: \$4 \/ \$20 \(anthropic\) → \$2 \/ \$10/);
  assert.match(confirms[0], /deepseek-flash: \$1 \/ \$4 \(model-presets.json\) → \$0.5 \/ \$2/);
  assert.match(confirms[0], /text-embedding-3-large: no official price/);

  const p = store.readModels().providers.fan;
  assert.deepEqual([p.name, p.baseUrl, p.api, p.apiKey], ["Fan", `${relay.url}/v1`, "openai-completions", GOOD_KEY]);
  const byId = Object.fromEntries(p.models!.map((m: any) => [m.id, m]));
  assert.equal(byId["claude-opus-5-5"].api, undefined); // the provider's protocol applies to every model
  assert.equal(byId["claude-opus-5-5"].contextWindow, 1000000);
  assert.equal(byId["claude-opus-5-5"].thinkingLevelMap, undefined); // Anthropic levels do not apply over openai-completions
  assert.deepEqual(byId["claude-opus-5-5"].cost, { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 });
  assert.deepEqual(byId["deepseek-flash"], { id: "deepseek-flash", name: "deepseek-flash", reasoning: true, input: ["text"], contextWindow: 1000000, maxTokens: 8000, cost: { input: 0.5, output: 2, cacheRead: 0, cacheWrite: 0 } });
  assert.deepEqual(byId["text-embedding-3-large"], { id: "text-embedding-3-large", name: "text-embedding-3-large", reasoning: true, input: ["text", "image"], contextWindow: 1048576, maxTokens: 65536 });
});

test("tap again: keeps the key, name and current multiplier, removes unticked models", async () => {
  const { store, dir } = setup(`{ "fan": { "baseUrl": "${relay.url}/v1", "api": "openai-completions" } }`);
  store.editModels([[["providers", "fan"], { baseUrl: `${relay.url}/v1`, api: "openai-completions", apiKey: GOOD_KEY, models: [{ id: "deepseek-flash", name: "My DS", cost: { input: 0.15, output: 0.6 } }, { id: "retired" }] }]]);
  // List: remote models first, then "retired" (not offered). Untick retired via the filter.
  const { ctx, notes } = makeCtx({ select: ["fan"], input: ["", ""], keys: [..."retired", " ", ENTER] });
  await addRelay(store, dir, ctx);
  assert.deepEqual(notes, [["info", "fan: 1 models configured (0 new, 1 removed). Use /model to switch."]]);
  const p = store.readModels().providers.fan;
  assert.equal(p.apiKey, GOOD_KEY);
  assert.deepEqual(p.models!.map((m) => [m.id, m.name, m.maxTokens, m.cost]), [["deepseek-flash", "My DS", 384000, { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0.1875 }]]);
});

test("tap points to providers.json when it is empty, and reports broken files", async () => {
  const { store, dir } = setup(`{}`);
  const a = makeCtx({ select: [], input: [], keys: [] });
  await addRelay(store, dir, a.ctx);
  assert.match(a.notes[0][1], /No relays yet\. Add them to .*providers\.json/);
  writeFileSync(dir.providersPath, `{ "x": `);
  const b = makeCtx({ select: [], input: [], keys: [] });
  await addRelay(store, dir, b.ctx);
  assert.match(b.notes[0][1], /providers.json: .* at line 1/);
});

test("price re-prices from official prices and leaves unknown models alone", async () => {
  const { store, dir } = setup(`{}`);
  store.editModels([[["providers", "fan"], { baseUrl: "https://x/v1", api: "openai-completions", apiKey: "k", models: [{ id: "claude-opus-5-5", cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 } }, { id: "mystery", cost: { input: 9, output: 9 } }] }]]);
  const { ctx, confirms, notes } = makeCtx({ select: ["fan"], input: ["0.8"], keys: [] });
  await repriceRelay(store, dir, ctx);
  assert.match(confirms[0], /claude-opus-5-5: \$2 \/ \$10 → \$3.2 \/ \$16/);
  assert.match(confirms[0], /mystery: no official price, unchanged/);
  assert.deepEqual(notes.at(-1), ["info", "fan: prices updated to ×0.8."]);
  const models = store.readModels().providers.fan.models!;
  assert.deepEqual(models[0].cost, { input: 3.2, output: 16, cacheRead: 0.32, cacheWrite: 4 });
  assert.deepEqual(models[1].cost, { input: 9, output: 9 });
});

test("untap removes the provider after confirmation", async () => {
  const { store } = setup(`{}`);
  store.editModels([[["providers", "fan"], { baseUrl: "https://x/v1", api: "openai-completions", apiKey: "k", models: [{ id: "m" }] }]]);
  const { ctx } = makeCtx({ select: ["fan"], input: [], keys: [], confirm: [true] });
  await removeRelay(store, ctx);
  assert.equal(store.readModels().providers.fan, undefined);
});

test("tap image relay: strips provider api, writes model type/api, omits /model hint, guards mixed type", async () => {
  const { store, dir } = setup(
    `{ "fan-img": { "name": "Fan Images", "baseUrl": "${relay.url}/v1beta", "api": "google-gemini-images" } }`,
    `{ "gpt-6.2-sol": { "type": "image", "input": ["text", "image"], "output": ["image"], "cost": { "imageOutput": 40 } } }`,
  );
  const { ctx, notes, confirms } = makeCtx({ select: ["fan-img"], input: [GOOD_KEY, "0.5"], keys: [ENTER] });
  await addRelay(store, dir, ctx);
  assert.deepEqual(notes.filter(([l]) => l === "error"), []);
  assert.match(confirms[0], /gpt-6.2-sol: \$40 img \(model-presets.json\) → \$20 img/);
  assert.doesNotMatch(notes.at(-1)![1], /Use \/model to switch/);
  const p = store.readModels().providers["fan-img"];
  assert.equal(p.api, undefined);
  assert.equal(p.models!.length, 1);
  assert.equal(p.models![0].type, "image");
  assert.equal(p.models![0].api, "google-gemini-images");
  assert.deepEqual(p.models![0].cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, imageOutput: 20 });

  // Guard: trying to tap a chat relay over an existing image provider fails
  writeFileSync(dir.providersPath, `{ "fan-img": { "baseUrl": "${relay.url}/v1", "api": "openai-completions" } }`);
  const guard = makeCtx({ select: ["fan-img"], input: [], keys: [] });
  await addRelay(store, dir, guard.ctx);
  assert.equal(guard.notes[0][0], "error");
  assert.match(guard.notes[0][1], /different type/);
});
