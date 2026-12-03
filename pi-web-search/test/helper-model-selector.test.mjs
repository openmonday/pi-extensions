import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const previousEnv = { ...process.env };
const originalFetch = globalThis.fetch;
const root = await mkdtemp(join(tmpdir(), "pi-helper-model-selector-"));
process.env.PI_CODING_AGENT_DIR = root;
process.env.PI_WEB_SEARCH_CACHE_ROOT = root;
process.env.BRAVE_API_KEY = "fixture-key";
delete process.env.BRAVE_BASE_URL;
const configPath = join(root, "web-search.json");
const contractError = key => `${key} in ${configPath} must be "current", "current:<level>", or "provider/model-id[:<level>]"`;

const { default: initializeExtension } = await import("../src/index.ts");
const { resolveHelperModelSelector } = await import("../src/summary/summary-model-scope.ts");
const { generateSummaryDraft } = await import("../src/summary/summary-review.ts");

after(async () => {
	globalThis.fetch = originalFetch;
	process.env = previousEnv;
	await rm(root, { recursive: true, force: true });
});

const local = { provider: "strata", id: "strata", api: "fixture-api", reasoning: true, contextWindow: 32000, input: ["text"] };
const haiku = { provider: "anthropic", id: "claude-haiku-4-5", api: "fixture-api", reasoning: true, contextWindow: 32000, input: ["text"] };
const results = [{ query: "q", answer: "A.", results: [{ title: "S", url: "https://example.com" }], error: null, provider: "test" }];

function registry(models, calls, failing) {
	return {
		find: (provider, id) => models.find(model => model.provider === provider && model.id === id),
		getAvailable: () => models,
		getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "key" }),
		complete: async (model, _request, options) => {
			calls.push({ model: `${model.provider}/${model.id}`, reasoning: options.reasoning });
			if (model === failing) throw new Error("local server down");
			return { stopReason: "stop", content: [{ type: "text", text: "SUMMARY" }] };
		},
	};
}

test("helper model selectors accept current, thinking suffixes, and provider/model-id", () => {
	assert.deepEqual(resolveHelperModelSelector(" current:low ", "summary model", local), { provider: "strata", id: "strata", thinkingLevel: "low" });
	assert.equal(resolveHelperModelSelector("current", "summary model"), undefined);
	assert.deepEqual(resolveHelperModelSelector("openrouter/x/y:free", "summary model"), { provider: "openrouter", id: "x/y:free", thinkingLevel: undefined });
	for (const value of ["foo", "/x", "x/", "current:bogus", ""]) {
		assert.throws(() => resolveHelperModelSelector(value, "summary model"), /^Error: Invalid summary model: .*Use provider\/model-id or current\.$/);
	}
});

test("summary drafts try only the given model unless preferredFallback is on", async () => {
	const draft = async (override, { scopedModels = [], failing, options } = {}) => {
		const calls = [];
		const ctx = { model: local, modelRegistry: registry([haiku, local], calls, failing), scopedModels };
		const { meta } = await generateSummaryDraft(results, ctx, undefined, override, undefined, undefined, 1000, undefined, options);
		return { calls, reason: meta.fallbackReason };
	};
	const strict = { preferredFallback: false };
	assert.deepEqual(await draft("strata/strata", { failing: local, options: strict }), { calls: [{ model: "strata/strata", reasoning: undefined }], reason: "summary-model-unavailable: local server down" });
	assert.deepEqual(await draft("current", { scopedModels: [{ model: haiku }], options: strict }), { calls: [], reason: "summary-model-unavailable: Summary model is not enabled: strata/strata" });
	assert.deepEqual(await draft("ollama/missing"), { calls: [{ model: "anthropic/claude-haiku-4-5", reasoning: undefined }], reason: undefined });
});

async function searchTool(config) {
	await writeFile(configPath, JSON.stringify({ workflow: "none", ...config }));
	const tools = [];
	initializeExtension({ registerTool(tool) { tools.push(tool); }, registerCommand() {}, registerShortcut() {}, on() {}, appendEntry() {} });
	globalThis.fetch = async (url, init) => String(url).startsWith("https://api.search.brave.com/")
		? Response.json({ web: { results: [{ title: "Source", url: "http://93.184.216.34/", description: "snippet" }] } })
		: originalFetch(url, init);
	return tools.find(tool => tool.name === "web_search");
}

async function autoSummary(summaryModel) {
	const search = await searchTool(summaryModel === undefined ? {} : { summaryModel });
	const calls = [];
	const ctx = { model: local, scopedModels: [], modelRegistry: registry([haiku, local], calls) };
	const result = await search.execute("s", { query: "q", provider: "brave", workflow: "auto-summary" }, undefined, undefined, ctx);
	return { calls, fallbackReason: result.details.summary.fallbackReason };
}

test("auto-summary follows summaryModel without falling back, and keeps the default chain when unset", async () => {
	assert.deepEqual(await autoSummary("current:low"), { calls: [{ model: "strata/strata", reasoning: "low" }], fallbackReason: undefined });
	assert.deepEqual(await autoSummary("ollama/missing"), { calls: [], fallbackReason: "summary-model-unavailable: Summary model not found: ollama/missing" });
	assert.deepEqual(await autoSummary(undefined), { calls: [{ model: "anthropic/claude-haiku-4-5", reasoning: undefined }], fallbackReason: undefined });
});

test("malformed summaryModel fails auto-summary with the config path", async () => {
	for (const value of ["nope", 42, ""]) {
		await assert.rejects(autoSummary(value), error => error.message.includes(contractError("summaryModel")));
	}
});

