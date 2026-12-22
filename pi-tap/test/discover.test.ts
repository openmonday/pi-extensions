import test from "node:test";
import assert from "node:assert/strict";
import { fetchRemoteModels } from "../src/discover.ts";
import { ChecklistState } from "../src/ui.ts";

type Route = (url: string, init: RequestInit) => { status?: number; body: unknown } | undefined;
function fakeFetch(route: Route) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const impl = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, headers: (init.headers ?? {}) as Record<string, string> });
    const r = route(url, init);
    if (!r) return new Response("not found", { status: 404 });
    return new Response(typeof r.body === "string" ? r.body : JSON.stringify(r.body), { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

test("fetchRemoteModels uses the provider's protocol: Gemini", async () => {
  const { impl, calls } = fakeFetch((url) => {
    if (url === "https://g.example/v1beta/models?pageSize=1000")
      return {
        body: {
          models: [
            { name: "models/gemini-4-hydrogen", inputTokenLimit: 1048576, outputTokenLimit: 65536, supportedGenerationMethods: ["generateContent"] },
            { name: "models/text-embedding-9", supportedGenerationMethods: ["embedContent"] },
          ],
        },
      };
  });
  const list = await fetchRemoteModels("https://g.example/v1beta", "google-generative-ai", "k", { fetchImpl: impl });
  assert.equal(list.via, "google");
  assert.deepEqual(list.models, [{ id: "gemini-4-hydrogen", contextWindow: 1048576, maxTokens: 65536 }]);
  assert.equal(calls[0].headers["x-goog-api-key"], "k");
});

test("fetchRemoteModels reads OpenAI-style lists and dedupes", async () => {
  const { impl } = fakeFetch((url) => (url === "https://r.example/v1/models" ? { body: { data: [{ id: "b", context_length: 1000 }, { id: "a" }, { id: "b" }] } } : undefined));
  const list = await fetchRemoteModels("https://r.example/v1", "openai-responses", "k", { fetchImpl: impl });
  assert.deepEqual(
    list.models.map((m) => [m.id, m.contextWindow]),
    [
      ["a", undefined],
      ["b", 1000],
    ],
  );
});

test("fetchRemoteModels falls back to the site's OpenAI list, and reports both failures", async () => {
  const { impl } = fakeFetch((url) => (url === "https://r.example/v1/models" ? { body: { data: [{ id: "claude-x" }] } } : undefined));
  const list = await fetchRemoteModels("https://r.example", "anthropic-messages", "k", { fetchImpl: impl });
  assert.equal(list.via, "openai");
  const bad = fakeFetch(() => ({ status: 401, body: { error: "no" } }));
  await assert.rejects(fetchRemoteModels("https://r.example", "anthropic-messages", "k", { fetchImpl: bad.impl }), /anthropic-messages: HTTP 401[\s\S]*openai: HTTP 401/);
  const imgList = await fetchRemoteModels("https://r.example/v1beta", "google-gemini-images", "k", { fetchImpl: impl });
  assert.equal(imgList.via, "openai");
  assert.equal(imgList.models[0].id, "claude-x");
});

test("ChecklistState filters, toggles and selects", () => {
  const s = new ChecklistState([
    { id: "claude-a", label: "claude-a", checked: false },
    { id: "gpt-a", label: "gpt-a", checked: true },
    { id: "claude-b", label: "claude-b", checked: false, tag: { text: "known", color: "success" } },
  ]);
  s.setFilter("claude");
  assert.equal(s.visible().length, 2);
  s.toggleAll();
  assert.deepEqual(s.selected().sort(), ["claude-a", "claude-b", "gpt-a"]);
  s.toggleAll();
  assert.deepEqual(s.selected(), ["gpt-a"]);
  s.setFilter("known");
  s.toggle();
  assert.deepEqual(s.selected().sort(), ["claude-b", "gpt-a"]);
});
