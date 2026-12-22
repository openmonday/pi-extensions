import test from "node:test";
import assert from "node:assert/strict";
import { buildModel, looksLikeChatModel, mergeExisting } from "../src/build.ts";
import { type CatalogModel, findOfficial, normalizeId, prepareCatalog, scaleCost } from "../src/catalog.ts";
import { parsePresets, parseProviders, PRESETS_TEXT, PROVIDERS_TEXT } from "../src/config.ts";
import { currentMultiplier, withPresets } from "../src/flow.ts";
import { siteRoot } from "../src/discover.ts";

const cost = (input: number, output: number) => ({ input, output, cacheRead: input / 10, cacheWrite: input * 1.25 });
const ALL: CatalogModel[] = [
  { provider: "openrouter", id: "anthropic/claude-opus-5-5", api: "openai-completions", cost: cost(5, 25) },
  { provider: "amazon-bedrock", id: "anthropic.claude-opus-5-5", api: "bedrock-converse-stream", cost: cost(4.4, 22) },
  {
    provider: "anthropic",
    id: "claude-opus-5-5",
    api: "anthropic-messages",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1000000,
    maxTokens: 128000,
    cost: cost(4, 20),
    thinkingLevelMap: { off: null, xhigh: "xhigh", max: "max" },
    compat: { forceAdaptiveThinking: true, supportsStrictTools: true },
  },
  { provider: "anthropic", id: "claude-sonnet-5-5", api: "anthropic-messages", reasoning: true, contextWindow: 1000000, maxTokens: 128000, cost: cost(2, 10) },
  {
    provider: "openai",
    id: "gpt-6.2-sol",
    api: "openai-responses",
    reasoning: true,
    contextWindow: 272000,
    maxTokens: 128000,
    cost: { ...cost(2, 10), tiers: [{ inputTokensAbove: 272000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }] },
    compat: { supportsMidConvoEffort: true },
  },
  { provider: "google", id: "gemini-4-hydrogen", api: "google-generative-ai", reasoning: true, contextWindow: 1048576, maxTokens: 65536, cost: cost(1.5, 7.5) },
  { provider: "deepseek", id: "deepseek-flash", api: "openai-completions", reasoning: true, contextWindow: 1000000, maxTokens: 384000, cost: cost(0.3, 1.2) },
  { provider: "mine", id: "claude-opus-5-5", api: "anthropic-messages", cost: cost(1, 1) },
];
const catalog = prepareCatalog(ALL, new Set(["mine"]));

test("findOfficial prefers first-party providers and normalizes ids", () => {
  assert.equal(findOfficial(catalog, "claude-opus-5-5")?.provider, "anthropic");
  assert.equal(findOfficial(catalog, "anthropic/claude-opus-5-5")?.provider, "anthropic");
  assert.equal(findOfficial(catalog, "claude-sonnet-5-5-20260101")?.id, "claude-sonnet-5-5");
  assert.equal(findOfficial(catalog, "[官转] gpt-6.2-sol")?.id, "gpt-6.2-sol");
  assert.equal(findOfficial(catalog, "nothing-like-it"), undefined);
  assert.equal(normalizeId("~deepseek/deepseek-flash:free"), "deepseek-flash");
});

test("providers.json parses and validates", () => {
  assert.deepEqual(parseProviders(PROVIDERS_TEXT), []);
  assert.deepEqual(parseProviders(`{ "fan-claude": { "name": "Fan", "baseUrl": "https://api.fan/", "api": "anthropic-messages" } }`), [
    { id: "fan-claude", name: "Fan", baseUrl: "https://api.fan", api: "anthropic-messages" },
  ]);
  assert.throws(() => parseProviders(`{ "x": { "baseUrl": "api.fan", "api": "openai-completions" } }`), /"x" needs "baseUrl"/);
  assert.throws(() => parseProviders(`{ "x": { "baseUrl": "https://a" } }`), /"x" needs "api"/);
});

test("model-presets.json parses, validates and sits on top of pi's config", () => {
  assert.deepEqual(parsePresets(PRESETS_TEXT), []);
  assert.throws(() => parsePresets(`{ "x": { "api": "bogus" } }`), /"x": "api"/);
  assert.throws(() => parsePresets(`{ "x": { "baseUrl": "https://a" } }`), /providers.json/);
  assert.throws(() => parsePresets(`{ "x": { "cost": { "input": 1 } } }`), /"x": "cost"/);
  const all = withPresets(parsePresets(`{ "claude-opus-5-5": { "maxTokens": 1, "cost": { "input": 1, "output": 2 } }, "new-model": { "contextWindow": 5 } }`), catalog);
  const o = findOfficial(all, "[官转]claude-opus-5-5")!;
  assert.equal(o.provider, "model-presets.json");
  assert.equal(o.contextWindow, 1000000); // from pi
  assert.equal(o.maxTokens, 1); // from the preset
  assert.deepEqual(o.cost, { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 });
  const e = buildModel({ id: "claude-opus-5-5", api: "anthropic-messages", official: o });
  assert.deepEqual(e.thinkingLevelMap, { off: null, xhigh: "xhigh", max: "max" });
  assert.deepEqual(e.compat, { forceAdaptiveThinking: true }); // unset in the preset → pi's safe compat
  assert.equal(buildModel({ id: "new-model", api: "openai-completions", official: findOfficial(all, "new-model") }).contextWindow, 5);
});

test("currentMultiplier reads the ratio when all priced models agree", () => {
  const off = (id: string) => findOfficial(catalog, id)?.cost;
  assert.equal(currentMultiplier([{ id: "claude-opus-5-5", cost: { input: 2, output: 10 } }, { id: "gpt-6.2-sol", cost: { input: 1, output: 5 } }, { id: "x" }], off), 0.5);
  assert.equal(currentMultiplier([{ id: "claude-opus-5-5", cost: { input: 2, output: 10 } }, { id: "gpt-6.2-sol", cost: { input: 2, output: 5 } }], off), undefined);
  assert.equal(siteRoot("https://a.b/v1beta/"), "https://a.b");
});

test("buildModel layers defaults, catalog and price", () => {
  const official = findOfficial(catalog, "claude-opus-5-5");
  const e = buildModel({ id: "claude-opus-5-5", api: "anthropic-messages", official, cost: scaleCost(official!.cost!, 0.5) });
  assert.equal(e.contextWindow, 1000000);
  assert.equal(e.maxTokens, 128000);
  assert.deepEqual(e.thinkingLevelMap, { off: null, xhigh: "xhigh", max: "max" });
  assert.deepEqual(e.compat, { forceAdaptiveThinking: true }); // only safe compat copied
  assert.deepEqual(e.cost, { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 });

  const g = buildModel({ id: "gpt-6.2-sol", api: "openai-responses", official: findOfficial(catalog, "gpt-6.2-sol") });
  assert.equal(g.maxTokens, 128000);
  assert.equal(g.compat, undefined); // OpenAI-specific compat is not copied to relays
  assert.equal(g.cost, undefined); // no cost given → no price

  const u = buildModel({ id: "mystery-1", api: "openai-completions", remote: { contextWindow: 32000 } });
  assert.deepEqual(u, { id: "mystery-1", name: "mystery-1", reasoning: true, input: ["text", "image"], contextWindow: 32000, maxTokens: 65536 });
});

test("thinkingLevelMap is only copied when the API matches the catalog's", () => {
  const e = buildModel({ id: "claude-opus-5-5", api: "openai-completions", official: findOfficial(catalog, "claude-opus-5-5") });
  assert.equal(e.thinkingLevelMap, undefined);
  assert.equal(e.compat, undefined);
});

test("mergeExisting refreshes computed fields, keeps the name and extra fields", () => {
  const existing = { id: "m", name: "My M", contextWindow: 1, custom: true };
  const computed = { id: "m", name: "m", contextWindow: 2, maxTokens: 3 };
  assert.deepEqual(mergeExisting(existing, computed), { id: "m", name: "My M", contextWindow: 2, custom: true, maxTokens: 3 });
});

test("looksLikeChatModel filters obvious non-chat models", () => {
  for (const id of ["text-embedding-3-large", "whisper-1", "dall-e-3", "gpt-image-2", "tts-1", "sora-2"]) assert.equal(looksLikeChatModel(id), false, id);
  for (const id of ["gpt-6.2-sol", "claude-opus-5-5", "gemini-4-hydrogen", "deepseek-flash"]) assert.equal(looksLikeChatModel(id), true, id);
});
