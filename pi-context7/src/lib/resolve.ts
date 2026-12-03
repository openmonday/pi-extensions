// Turns the `library` argument of query-docs into a Context7 library ID.
// Accepts an ID (/org/project or /org/project/version) as-is; otherwise
// searches Context7 and picks the best match by name, then Source Reputation,
// Code Snippets, and Benchmark Score (the order the old resolve tool asked
// the model to apply).

import type { SearchResult } from "./types";

const LIBRARY_ID = /^\/[^/\s]+\/[^/\s]+(\/[^/\s]+)?$/;

export function isLibraryId(library: string): boolean {
  return LIBRARY_ID.test(library.trim());
}

function normalize(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** 3 exact title/project match, 2 prefix, 1 contains, 0 none. */
function nameScore(result: SearchResult, wanted: string): number {
  const target = normalize(wanted);
  if (!target) return 0;
  const project = result.id.split("/").filter(Boolean)[1] ?? "";
  const names = [normalize(result.title), normalize(project)];
  if (names.includes(target)) return 3;
  if (names.some((n) => n.startsWith(target) || target.startsWith(n))) return 2;
  if (names.some((n) => n.includes(target))) return 1;
  return 0;
}

const num = (value: number | undefined) => (value === undefined || value < 0 ? 0 : value);

export function pickBestMatch(results: SearchResult[], libraryName: string): SearchResult | undefined {
  const usable = results.filter((r) => r.state !== "error" && r.state !== "delete");
  const pool = usable.length > 0 ? usable : results;
  // Array.prototype.sort is stable, so the API's own order breaks full ties.
  return [...pool].sort(
    (a, b) =>
      nameScore(b, libraryName) - nameScore(a, libraryName) ||
      num(b.trustScore) - num(a.trustScore) ||
      num(b.totalSnippets) - num(a.totalSnippets) ||
      num(b.benchmarkScore) - num(a.benchmarkScore)
  )[0];
}
