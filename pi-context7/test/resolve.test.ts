import test from "node:test";
import assert from "node:assert/strict";
import { isLibraryId, pickBestMatch, rankResults } from "../src/lib/resolve.ts";
import type { SearchResult } from "../src/lib/types.ts";

function lib(id: string, title: string, extra: Partial<SearchResult> = {}): SearchResult {
  return {
    id,
    title,
    description: "",
    branch: "main",
    lastUpdateDate: "",
    state: "finalized",
    totalTokens: 0,
    totalSnippets: 0,
    ...extra,
  };
}

test("recognizes Context7 IDs but not names", () => {
  assert.ok(isLibraryId("/vercel/next.js"));
  assert.ok(isLibraryId("/vercel/next.js/v16.2.9"));
  assert.ok(!isLibraryId("next.js"));
  assert.ok(!isLibraryId("Next.js"));
  assert.ok(!isLibraryId("/react"));
});

test("prefers the exact name match over higher-reputation partial matches", () => {
  const results = [
    lib("/vercel/next-learn", "Next.js Learn", { trustScore: 10, totalSnippets: 5000 }),
    lib("/vercel/next.js", "Next.js", { trustScore: 9, totalSnippets: 3000 }),
  ];
  assert.equal(pickBestMatch(results, "next.js")?.id, "/vercel/next.js");
  assert.equal(pickBestMatch(results, "nextjs")?.id, "/vercel/next.js");
});

test("breaks name ties by reputation, then snippets, then benchmark", () => {
  const results = [
    lib("/fork/react", "React", { trustScore: 3, totalSnippets: 9000 }),
    lib("/facebook/react", "React", { trustScore: 9, totalSnippets: 100 }),
    lib("/mirror/react", "React", { trustScore: 9, totalSnippets: 100, benchmarkScore: 50 }),
  ];
  assert.equal(pickBestMatch(results, "react")?.id, "/mirror/react");
});

test("skips errored libraries and handles empty results", () => {
  const results = [lib("/a/react", "React", { state: "error", trustScore: 10 }), lib("/b/react", "React")];
  assert.equal(pickBestMatch(results, "react")?.id, "/b/react");
  assert.equal(pickBestMatch([], "react"), undefined);
});

test("does not guess when no result's name matches (jsonc-parser case)", () => {
  const results = [
    lib("/expressjs/body-parser", "Body Parser", { trustScore: 9.3 }),
    lib("/rexxars/eventsource-parser", "Eventsource Parser", { trustScore: 10 }),
    lib("/some/json", "JSON", { trustScore: 10 }),
  ];
  assert.equal(pickBestMatch(results, "jsonc-parser"), undefined);
  assert.equal(rankResults(results, "jsonc-parser")[0].id, "/some/json");
});

test("accepts a result whose name extends the requested name", () => {
  const results = [
    lib("/other/css", "CSS Tools", { trustScore: 10 }),
    lib("/tailwindlabs/tailwindcss", "Tailwind CSS"),
  ];
  assert.equal(pickBestMatch(results, "tailwind")?.id, "/tailwindlabs/tailwindcss");
});
