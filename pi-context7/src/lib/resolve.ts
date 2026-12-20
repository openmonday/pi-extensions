// Turns the `library` argument into a Context7 library ID. Accepts an ID
// (/org/project or /org/project/version) as-is; otherwise searches Context7
// and ranks by name match, then Source Reputation, Code Snippets, and
// Benchmark Score. Context7 search is fuzzy and always returns something, so
// a result is only used automatically when its name clearly matches; otherwise
// the caller lists candidates and lets the model decide.

import type { SearchResult } from "./types";

const LIBRARY_ID = /^\/[^/\s]+\/[^/\s]+(\/[^/\s]+)?$/;

export function isLibraryId(library: string): boolean {
  return LIBRARY_ID.test(library.trim());
}

function normalize(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * 3 exact title/project match; 2 the result's name starts with the request
 * ("tailwind" -> "Tailwind CSS"); 1 weaker overlap; 0 none.
 * Only 2+ is trusted: "jsonc-parser" must not resolve to "json" or "eventsource-parser".
 */
export function nameScore(result: SearchResult, wanted: string): number {
  const target = normalize(wanted);
  if (!target) return 0;
  const project = result.id.split("/").filter(Boolean)[1] ?? "";
  const names = [normalize(result.title), normalize(project)].filter(Boolean);
  if (names.includes(target)) return 3;
  if (names.some((n) => n.startsWith(target))) return 2;
  if (names.some((n) => n.includes(target) || target.includes(n))) return 1;
  return 0;
}

const CONFIDENT_SCORE = 2;
const num = (value: number | undefined) => (value === undefined || value < 0 ? 0 : value);

/** Results ranked best first, skipping errored/deleted libraries when possible. */
export function rankResults(results: SearchResult[], libraryName: string): SearchResult[] {
  const usable = results.filter((r) => r.state !== "error" && r.state !== "delete");
  const pool = usable.length > 0 ? usable : results;
  // Array.prototype.sort is stable, so the API's own order breaks full ties.
  return [...pool].sort(
    (a, b) =>
      nameScore(b, libraryName) - nameScore(a, libraryName) ||
      num(b.trustScore) - num(a.trustScore) ||
      num(b.totalSnippets) - num(a.totalSnippets) ||
      num(b.benchmarkScore) - num(a.benchmarkScore),
  );
}

/** The best result if its name clearly matches, else undefined (caller should list candidates). */
export function pickBestMatch(results: SearchResult[], libraryName: string): SearchResult | undefined {
  const best = rankResults(results, libraryName)[0];
  return best && nameScore(best, libraryName) >= CONFIDENT_SCORE ? best : undefined;
}
