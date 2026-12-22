import test from "node:test";
import assert from "node:assert/strict";
import { buildModel, looksLikeChatModel, looksLikeImageModel, mergeExisting } from "../src/build.ts";
import { type CatalogModel, findOfficial, formatPrice, normalizeId, prepareCatalog, scaleCost } from "../src/catalog.ts";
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
    { id: "fan-claude", name: "Fan", baseUrl: "https://api.fan", api: "anthropic-messages", type: "chat" },
  ]);
  assert.deepEqual(parseProviders(`{ "fan-img": { "baseUrl": "https://api.fan/v1beta/", "api": "google-gemini-images" } }`), [
    { id: "fan-img", name: undefined, baseUrl: "https://api.fan/v1beta", api: "google-gemini-images", type: "image" },
  ]);
  assert.deepEqual(parseProviders(`{ "custom-img": { "baseUrl": "https://api.fan/v1", "api": "my-custom-image-api", "type": "image" } }`), [
    { id: "custom-img", name: undefined, baseUrl: "https://api.fan/v1", api: "my-custom-image-api", type: "image" },
  ]);
  assert.throws(() => parseProviders(`{ "x": { "baseUrl": "https://a", "api": "my-custom-image-api" } }`), /"x" needs "api"/);
  assert.throws(() => parseProviders(`{ "x": { "baseUrl": "https://a", "api": "pi-image" } }`), /"x" needs "api"/);
  assert.throws(() => parseProviders(`{ "x": { "baseUrl": "https://a", "api": "openai-completions", "type": "image" } }`), /cannot use chat/);
  assert.throws(() => parseProviders(`{ "x": { "baseUrl": "api.fan", "api": "openai-completions" } }`), /"x" needs "baseUrl"/);
  assert.throws(() => parseProviders(`{ "x": { "baseUrl": "https://a" } }`), /"x" needs "api"/);
});

test("model-presets.json parses, validates and sits on top of pi's config", () => {
  assert.deepEqual(parsePresets(PRESETS_TEXT), []);
  assert.throws(() => parsePresets(`{ "x": { "api": "bogus" } }`), /"x": "api"/);
  assert.throws(() => parsePresets(`{ "x": { "baseUrl": "https://a" } }`), /providers.json/);
  assert.throws(() => parsePresets(`{ "x": { "cost": { "input": 1 } } }`), /"x": "cost"/);
  assert.throws(() => parsePresets(`{ "x": { "cost": { "imageOutput": 40 } } }`), /"x": "cost"/);
  assert.throws(() => parsePresets(`{ "x": { "type": "chat", "cost": { "imageOutput": 40 } } }`), /"x": "cost"/);
  assert.throws(() => parsePresets(`{ "x": { "input": {} } }`), /"input"/);
  assert.throws(() => parsePresets(`{ "x": { "cost": { "input": -1, "output": 2 } } }`), /finite number >= 0/);
  assert.throws(() => parsePresets(`{ "x": { "type": "image", "output": ["text"] } }`), /"output"/);
  const imgPresets = parsePresets(`{ "nano-banana-3": { "type": "image", "input": ["text", "image"], "output": ["image"], "cost": { "imageOutput": 40 } } }`);
  assert.deepEqual(imgPresets[0].cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, imageOutput: 40 });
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
  const off = (id: string, type: "chat" | "image" = "chat") => findOfficial(catalog, id, type)?.cost;
  assert.equal(currentMultiplier([{ id: "claude-opus-5-5", cost: { input: 2, output: 10 } }, { id: "gpt-6.2-sol", cost: { input: 1, output: 5 } }, { id: "x" }], off), 0.5);
  assert.equal(currentMultiplier([{ id: "claude-opus-5-5", cost: { input: 2, output: 10 } }, { id: "gpt-6.2-sol", cost: { input: 2, output: 5 } }], off), undefined);
  const imgOff = (_id: string, type: "chat" | "image") => (type === "image" ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, imageOutput: 40 } : undefined);
  assert.equal(currentMultiplier([{ id: "gpt-image-2", type: "image", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, imageOutput: 20 } }], imgOff), 0.5);
  const equalOff = () => ({ input: 100, output: 100, cacheRead: 0, cacheWrite: 0 });
  assert.equal(
    currentMultiplier([
      { id: "a", cost: { input: 100, output: 100 } },
      { id: "b", cost: { input: 100.01, output: 100.01 } },
    ], equalOff),
    undefined,
  );
  assert.equal(
    currentMultiplier([
      { id: "a", cost: scaleCost({ input: 100, output: 100, cacheRead: 0, cacheWrite: 0 }, 1 / 3) },
      { id: "b", cost: scaleCost({ input: 100, output: 100, cacheRead: 0, cacheWrite: 0 }, 1 / 3) },
    ], equalOff),
    0.3333,
  );
  assert.equal(siteRoot("https://a.b/v1beta/"), "https://a.b");
});

test("image models: buildModel, formatPrice, findOfficial type isolation, looksLikeImageModel", () => {
  const imgCatalog = prepareCatalog(
    [
      ...ALL,
      {
        provider: "google",
        id: "nano-banana-3",
        type: "image",
        api: "google-gemini-images",
        input: ["text", "image"],
        output: ["image"],
        inputLimits: { maxImages: 4 },
        cost: { input: 2, output: 12, cacheRead: 0, cacheWrite: 0, imageOutput: 120 },
      },
    ],
    new Set(["mine"]),
  );
  assert.equal(findOfficial(imgCatalog, "nano-banana-3", "chat"), undefined);
  const off = findOfficial(imgCatalog, "nano-banana-3", "image")!;
  assert.equal(off.provider, "google");
  const built = buildModel({
    id: "nano-banana-3",
    api: "openai-images",
    type: "image",
    official: off,
    remote: { contextWindow: 999999, maxTokens: 99999 },
    cost: scaleCost(off.cost!, 0.5),
  });
  assert.deepEqual(Object.keys(built).slice(0, 4), ["id", "name", "type", "api"]);
  assert.equal(built.type, "image");
  assert.equal(built.api, "openai-images"); // relay api wins
  assert.deepEqual(built.input, ["text", "image"]);
  assert.deepEqual(built.output, ["image"]);
  assert.deepEqual(built.inputLimits, { maxImages: 4 });
  assert.equal(built.contextWindow, undefined);
  assert.equal(built.maxTokens, undefined);
  assert.equal(built.reasoning, undefined);
  assert.equal(formatPrice({ input: 5, output: 25 }), "$5 / $25");
  assert.equal(formatPrice({ input: 0, output: 0, imageOutput: 40 }), "$40 img");
  assert.equal(formatPrice({ input: 2, output: 12, imageOutput: 120 }), "$2 / $12 / $120 img");
  assert.equal(looksLikeImageModel("nano-banana-3"), true);
  assert.equal(looksLikeImageModel("gemini-2.5-flash-image"), true);
  assert.equal(looksLikeImageModel("gpt-image-2"), true);
  assert.equal(looksLikeImageModel("text-image-embedding"), false);
  assert.equal(looksLikeImageModel("claude-opus-5-5"), false);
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
  for (const id of ["text-embedding-3-large", "whisper-1", "dall-e-3", "gpt-image-2", "nano-banana-3", "gemini-2.5-flash-image", "text-image-embedding", "tts-1", "sora-2"]) assert.equal(looksLikeChatModel(id), false, id);
  for (const id of ["gpt-6.2-sol", "claude-opus-5-5", "gemini-4-hydrogen", "deepseek-flash"]) assert.equal(looksLikeChatModel(id), true, id);
});
