import test from "node:test";
import assert from "node:assert/strict";
import { isLibraryId, pickBestMatch } from "../src/lib/resolve.ts";
import type { SearchResult } from "../src/lib/types.ts";

function lib(id: string, title: string, extra: Partial<SearchResult> = {}): SearchResult {
  return { id, title, description: "", branch: "main", lastUpdateDate: "", state: "finalized", totalTokens: 0, totalSnippets: 0, ...extra };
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
