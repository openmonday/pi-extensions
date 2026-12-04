import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { parsePrices, SettingsDir } from "../src/config.ts";
import { relayFlow } from "../src/flow.ts";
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

test("new relay: key → models → discount → per-model protocol, specs and prices", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-relay-"));
  const store = new Store(root);
  const dir = new SettingsDir(join(root, "extensions", "pi-relay"));
  const { ctx, notes, confirms } = makeCtx({ select: ["+ Add"], input: [`${relay.url}/v1`, "relay", GOOD_KEY, "50%"], keys: [CTRL_A, ENTER] });
  await relayFlow(store, dir, ctx);
  assert.deepEqual(notes.filter(([l]) => l === "error"), []);
  assert.match(confirms[0], /claude-opus-5-5: \$4 \/ \$20 \(anthropic\) → \$2 \/ \$10/);

  const p = store.readModels().providers.relay;
  const byId = Object.fromEntries(p.models!.map((m: any) => [m.id, m]));
  assert.equal(p.apiKey, GOOD_KEY);
  assert.equal(p.api, "openai-completions");
  assert.equal(p.baseUrl, `${relay.url}/v1`);
  assert.equal(byId["claude-opus-5-5"].api, "anthropic-messages");
  assert.equal(byId["claude-opus-5-5"].baseUrl, relay.url);
  assert.equal(byId["claude-opus-5-5"].contextWindow, 1000000);
  assert.deepEqual(byId["claude-opus-5-5"].thinkingLevelMap, { off: null, xhigh: "xhigh", max: "max" });
  assert.deepEqual(byId["claude-opus-5-5"].cost, { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 });
  assert.equal(byId["gpt-6.2-sol"].api, "openai-responses");
  assert.equal(byId["gemini-4-hydrogen"].baseUrl, `${relay.url}/v1beta`);
  assert.equal(byId["deepseek-flash"].api, undefined);
  const recorded = parsePrices(readFileSync(dir.pricesPath, "utf8"));
  assert.deepEqual(Object.keys(recorded).sort(), ["claude-opus-5-5", "deepseek-flash", "gemini-4-hydrogen", "gpt-6.2-sol"]);
  assert.match(readFileSync(dir.pricesPath, "utf8"), /^\/\/ Official prices/);
  assert.deepEqual(byId["text-embedding-3-large"], { id: "text-embedding-3-large", name: "text-embedding-3-large", reasoning: true, input: ["text", "image"], contextWindow: 1048576, maxTokens: 65536 });
});

test("existing relay: keeps the key and user edits, removes unticked models", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-relay-"));
  const store = new Store(root);
  const dir = new SettingsDir(join(root, "extensions", "pi-relay"));
  store.editModels([[["providers", "relay"], { baseUrl: `${relay.url}/v1`, api: "openai-completions", apiKey: GOOD_KEY, models: [{ id: "deepseek-flash", name: "My DS", maxTokens: 1000 }, { id: "retired" }] }]]);
  // List: remote models first, then "retired" (not offered). Untick retired via the filter.
  const { ctx, notes } = makeCtx({ select: ["relay"], input: ["", ""], keys: [..."retired", " ", ENTER] });
  await relayFlow(store, dir, ctx);
  assert.deepEqual(notes, [["info", "relay: 1 models configured (0 new, 1 removed). Use /model to switch."]]);
  const p = store.readModels().providers.relay;
  assert.equal(p.apiKey, GOOD_KEY);
  assert.deepEqual(p.models!.map((m) => [m.id, m.name, m.maxTokens, m.cost]), [["deepseek-flash", "My DS", 1000, undefined]]);
});

test("settings folder drives protocols, rules and prices", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-relay-"));
  const store = new Store(root);
  const dir = new SettingsDir(join(root, "extensions", "pi-relay"));
  dir.load(); // seed
  writeFileSync(dir.settingsPath, `{ "protocols": { "*": "openai-completions" }, "catalog": false, "defaults": { "maxTokens": 8000 }, "rules": [{ "match": "deepseek-*", "set": { "reasoning": false } }] }`);
  writeFileSync(dir.pricesPath, `// mine\n{ "deepseek-*": { "input": 1, "output": 4 } }\n`);
  const { ctx, confirms } = makeCtx({ select: ["+ Add"], input: [relay.url, "r2", GOOD_KEY, "0.5"], keys: [CTRL_A, CTRL_A, ..."deepseek", " ", ENTER] });
  await relayFlow(store, dir, ctx);
  assert.match(confirms[0], /deepseek-flash: \$1 \/ \$4 \(prices.json\) → \$0.5 \/ \$2/);
  const p = store.readModels().providers.r2;
  assert.equal(p.api, "openai-completions");
  assert.deepEqual(p.models, [{ id: "deepseek-flash", name: "deepseek-flash", maxTokens: 8000, cost: { input: 0.5, output: 2, cacheRead: 0, cacheWrite: 0 }, reasoning: false }]);
  assert.equal(readFileSync(dir.pricesPath, "utf8"), `// mine\n{ "deepseek-*": { "input": 1, "output": 4 } }\n`);
});

test("a broken settings.json stops the flow with a clear message", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-relay-"));
  const dir = new SettingsDir(join(root, "extensions", "pi-relay"));
  dir.load();
  writeFileSync(dir.settingsPath, `{ "protocols": `);
  const { ctx, notes } = makeCtx({ select: [], input: [], keys: [] });
  await relayFlow(new Store(root), dir, ctx);
  assert.match(notes[0][1], /settings.json: .* at line 1/);
});
