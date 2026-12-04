import test from "node:test";
import assert from "node:assert/strict";
import { buildModel, deriveOrigin, endpointFor, globMatch, guessApi, layoutProvider, looksLikeChatModel, mergeExisting, suggestProviderId } from "../src/build.ts";
import { type CatalogModel, findOfficial, normalizeId, prepareCatalog, scaleCost } from "../src/catalog.ts";
import { parseSettings, parsePrices, type Settings, SETTINGS_TEXT, PRICES_TEXT } from "../src/config.ts";
import { findPrice } from "../src/catalog.ts";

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

test("guessApi uses settings.protocols, then the catalog", () => {
  const { protocols } = parseSettings(SETTINGS_TEXT);
  assert.equal(guessApi("claude-opus-5-5", protocols, findOfficial(catalog, "claude-opus-5-5")), "anthropic-messages");
  assert.equal(guessApi("deepseek-flash", protocols, findOfficial(catalog, "deepseek-flash")), "openai-completions");
  assert.equal(guessApi("claude-x", protocols), "anthropic-messages");
  assert.equal(guessApi("gpt-9", protocols), "openai-responses");
  assert.equal(guessApi("gemini-9-pro", protocols), "google-generative-ai");
  assert.equal(guessApi("qwen3-coder", protocols), "openai-completions");
  assert.equal(guessApi("anthropic/claude-x", protocols), "openai-completions");
  assert.equal(guessApi("gpt-9", {}, findOfficial(catalog, "gpt-6.2-sol")), "openai-responses");
  assert.equal(guessApi("gpt-9", { "gpt-*": "openai-completions" }), "openai-completions");
});

test("settings and prices parse and validate", () => {
  const s = parseSettings(SETTINGS_TEXT);
  assert.equal(s.catalog, true);
  assert.equal(s.defaults.contextWindow, 1048576);
  assert.equal(s.rules[0].match, "*opus*");
  assert.throws(() => parseSettings(`{ "protocols": { "x": "bogus" } }`), /protocols\["x"\]/);
  assert.throws(() => parseSettings(`{ "rules": [{ "set": {} }] }`), /rules\[0\]/);
  assert.deepEqual(parsePrices(PRICES_TEXT), {});
  assert.throws(() => parsePrices(`{ "a": { "input": 1 } }`), /"a"/);
  const prices = parsePrices(`{ "claude-opus-5-5": { "input": 3, "output": 15 }, "qwen*": { "input": 1, "output": 2 } }`);
  assert.deepEqual(findPrice(prices, "[官转]claude-opus-5-5", globMatch), { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 });
  assert.equal(findPrice(prices, "qwen3-max", globMatch)?.input, 1);
  assert.equal(findPrice(prices, "other", globMatch), undefined);
});

test("deriveOrigin and endpointFor", () => {
  assert.equal(deriveOrigin("https://api.x.com/v1/"), "https://api.x.com");
  assert.equal(deriveOrigin("api.x.com/v1beta"), "https://api.x.com");
  assert.equal(deriveOrigin("https://api.x.com/v1/chat/completions"), "https://api.x.com");
  assert.equal(deriveOrigin("https://openrouter.ai/api/v1"), "https://openrouter.ai/api");
  assert.equal(endpointFor("https://x", "anthropic-messages"), "https://x");
  assert.equal(endpointFor("https://x", "openai-responses"), "https://x/v1");
  assert.equal(endpointFor("https://x", "google-generative-ai"), "https://x/v1beta");
  assert.equal(endpointFor("https://x", "anthropic-messages", { "anthropic-messages": "https://x/claude/" }), "https://x/claude");
});

test("suggestProviderId uses the domain name and avoids clashes", () => {
  assert.equal(suggestProviderId("https://api.tokenflux.com", new Set()), "tokenflux");
  assert.equal(suggestProviderId("https://api.apikey.fan", new Set(["apikey"])), "apikey-2");
  assert.equal(suggestProviderId("https://9527.codes", new Set()), "9527");
});

test("glob helper", () => {
  assert.ok(globMatch("claude-*", "Claude-Opus"));
  assert.ok(globMatch("*opus*", "anthropic/claude-opus-5"));
  assert.ok(!globMatch("gpt-?", "gpt-10"));
});

test("scaleCost scales tiers and rounds", () => {
  const c = scaleCost(findOfficial(catalog, "gpt-6.2-sol")!.cost!, 0.3);
  assert.deepEqual(c, { input: 0.6, output: 3, cacheRead: 0.06, cacheWrite: 0.75, tiers: [{ inputTokensAbove: 272000, input: 1.2, output: 4.5, cacheRead: 0.06, cacheWrite: 1.5 }] });
});

const settings: Settings = {
  protocols: {},
  catalog: true,
  defaults: { reasoning: true, input: ["text", "image"], contextWindow: 1048576, maxTokens: 65536 },
  rules: [
    { match: "*opus*", api: "anthropic-messages", set: { compat: { supportsTemperature: false } } },
    { match: "gpt-*", set: { maxTokens: 64000 } },
  ],
};

test("buildModel layers defaults, catalog, price and rules", () => {
  const official = findOfficial(catalog, "claude-opus-5-5");
  const e = buildModel({ id: "claude-opus-5-5", api: "anthropic-messages", settings, official, cost: scaleCost(official!.cost!, 0.5) });
  assert.equal(e.contextWindow, 1000000);
  assert.equal(e.maxTokens, 128000);
  assert.deepEqual(e.thinkingLevelMap, { off: null, xhigh: "xhigh", max: "max" });
  assert.deepEqual(e.compat, { forceAdaptiveThinking: true, supportsTemperature: false }); // only safe compat copied, rule merged in
  assert.deepEqual(e.cost, { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 });

  const g = buildModel({ id: "gpt-6.2-sol", api: "openai-responses", settings, official: findOfficial(catalog, "gpt-6.2-sol") });
  assert.equal(g.maxTokens, 64000); // rule beats catalog
  assert.equal(g.compat, undefined); // OpenAI-specific compat is not copied to relays
  assert.equal(g.cost, undefined); // no cost given → no price

  const u = buildModel({ id: "mystery-1", api: "openai-completions", settings, remote: { contextWindow: 32000 } });
  assert.deepEqual(u, { id: "mystery-1", name: "mystery-1", reasoning: true, input: ["text", "image"], contextWindow: 32000, maxTokens: 65536 });
});

test("thinkingLevelMap is only copied when the API matches the catalog's", () => {
  const e = buildModel({ id: "claude-opus-5-5", api: "openai-completions", settings: { protocols: {}, catalog: true, defaults: {}, rules: [] }, official: findOfficial(catalog, "claude-opus-5-5") });
  assert.equal(e.thinkingLevelMap, undefined);
  assert.equal(e.compat, undefined);
});

test("layoutProvider uses the most common API and overrides the rest per model", () => {
  const l = layoutProvider(
    [
      { entry: { id: "claude-a" }, api: "anthropic-messages" },
      { entry: { id: "claude-b" }, api: "anthropic-messages" },
      { entry: { id: "gpt-a", reasoning: true }, api: "openai-responses" },
    ],
    "https://relay",
  );
  assert.equal(l.api, "anthropic-messages");
  assert.equal(l.baseUrl, "https://relay");
  assert.deepEqual(l.models[0], { id: "claude-a" });
  assert.deepEqual(l.models[2], { id: "gpt-a", api: "openai-responses", baseUrl: "https://relay/v1", reasoning: true });
  assert.deepEqual(Object.keys(l.models[2]), ["id", "api", "baseUrl", "reasoning"]);
});

test("mergeExisting fill keeps user values, overwrite replaces them", () => {
  const existing = { id: "m", name: "My M", api: "openai-completions", contextWindow: 1, custom: true };
  const computed = { id: "m", name: "m", api: "x", contextWindow: 2, maxTokens: 3 };
  assert.deepEqual(mergeExisting(existing, computed, "fill"), { id: "m", name: "My M", api: "openai-completions", contextWindow: 1, maxTokens: 3, custom: true });
  assert.deepEqual(mergeExisting(existing, computed, "overwrite"), { id: "m", name: "m", api: "openai-completions", contextWindow: 2, custom: true, maxTokens: 3 });
});

test("looksLikeChatModel filters obvious non-chat models", () => {
  for (const id of ["text-embedding-3-large", "whisper-1", "dall-e-3", "gpt-image-2", "tts-1", "sora-2"]) assert.equal(looksLikeChatModel(id), false, id);
  for (const id of ["gpt-6.2-sol", "claude-opus-5-5", "gemini-4-hydrogen", "deepseek-flash"]) assert.equal(looksLikeChatModel(id), true, id);
});
