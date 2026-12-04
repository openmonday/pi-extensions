import { Type, type Static } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { fetchLibraryContext, searchLibraries } from "../api";
import { isLibraryId, pickBestMatch, rankResults } from "../resolve";
import { toToolResult } from "../result";
import type { SearchResult } from "../types";
import { TOOL_TITLE, TOOL_SNIPPET, TOOL_DESCRIPTION, LIBRARY_DESCRIPTION, QUERY_DESCRIPTION } from "../prompts";

export const TOOL_NAME = "use_context7";

const Params = Type.Object({
  library: Type.String({ description: LIBRARY_DESCRIPTION }),
  query: Type.String({ description: QUERY_DESCRIPTION }),
});

function describe(r: SearchResult): string {
  const stats = [
    r.trustScore !== undefined && r.trustScore >= 0 ? `reputation ${r.trustScore}` : "",
    r.totalSnippets ? `${r.totalSnippets} snippets` : "",
    r.versions?.length ? `versions ${r.versions.join(", ")}` : "",
  ].filter(Boolean);
  const desc = r.description ? ` - ${r.description.slice(0, 120)}` : "";
  return `- ${r.id} (${r.title}${stats.length ? `; ${stats.join("; ")}` : ""})${desc}`;
}

export async function queryDocs(library: string, query: string, signal?: AbortSignal): Promise<string> {
  const name = library.trim();
  if (isLibraryId(name)) {
    return `Library ID: ${name}\n\n${await fetchLibraryContext(query, name, signal)}`;
  }

  const search = await searchLibraries(query, name, signal);
  if (search.error) return search.error;
  const results = search.results ?? [];
  const best = pickBestMatch(results, name);

  if (!best) {
    const candidates = rankResults(results, name).slice(0, 5);
    if (!candidates.length) {
      return `No Context7 library found for "${name}". Try the official name (e.g. 'Next.js'), or use another documentation source.`;
    }
    return [
      `No Context7 library clearly matches "${name}"; no docs were fetched. Closest results:`,
      ...candidates.map(describe),
      "",
      "If one of these is the library you meant, call again with its ID as library. Otherwise Context7 does not index it: use another source (official docs, README, or package source).",
    ].join("\n");
  }

  const header = [`Library ID: ${best.id} (resolved from "${name}"; pass it as library in follow-ups)`];
  if (best.versions?.length) {
    header.push(`Versions: ${best.versions.join(", ")} (use ${best.id}/<version> for a specific one)`);
  }
  const others = results.filter((r) => r.id !== best.id).slice(0, 4);
  if (others.length) {
    header.push(`Other matches: ${others.map((r) => `${r.id} (${r.title})`).join(", ")}`);
  }
  return `${header.join("\n")}\n\n${await fetchLibraryContext(query, best.id, signal)}`;
}

export const context7DocsTool: ToolDefinition<typeof Params, undefined> = {
  name: TOOL_NAME,
  label: TOOL_TITLE,
  description: TOOL_DESCRIPTION,
  promptSnippet: TOOL_SNIPPET,
  parameters: Params,
  // Older sessions called query-docs with `libraryId`.
  prepareArguments(args) {
    const a = (args ?? {}) as Record<string, unknown>;
    return { library: String(a.library ?? a.libraryId ?? ""), query: String(a.query ?? "") };
  },
  async execute(_toolCallId: string, params: Static<typeof Params>, signal?: AbortSignal) {
    return toToolResult(await queryDocs(params.library, params.query, signal));
  },
};
