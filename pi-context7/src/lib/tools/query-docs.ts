import { Type, type Static } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { fetchLibraryContext, searchLibraries } from "../api";
import { isLibraryId, pickBestMatch } from "../resolve";
import { toToolResult } from "../result";
import {
  QUERY_DOCS_TITLE,
  QUERY_DOCS_SNIPPET,
  QUERY_DOCS_DESCRIPTION,
  QUERY_DOCS_LIBRARY_DESCRIPTION,
  QUERY_DOCS_QUERY_DESCRIPTION,
} from "../prompts";

const Params = Type.Object({
  library: Type.String({ description: QUERY_DOCS_LIBRARY_DESCRIPTION }),
  query: Type.String({ description: QUERY_DOCS_QUERY_DESCRIPTION }),
});

export async function queryDocs(library: string, query: string): Promise<string> {
  const name = library.trim();
  if (isLibraryId(name)) {
    return `Library ID: ${name}\n\n${await fetchLibraryContext(query, name)}`;
  }

  const search = await searchLibraries(query, name);
  const best = pickBestMatch(search.results ?? [], name);
  if (!best) {
    return search.error ?? `No Context7 library found for "${name}". Try the official name, e.g. 'Next.js'.`;
  }

  const header = [`Library ID: ${best.id} (resolved from "${name}"; pass it as library in follow-ups)`];
  if (best.versions?.length) {
    header.push(`Versions: ${best.versions.join(", ")} (use ${best.id}/<version> for a specific one)`);
  }
  const others = (search.results ?? []).filter((r) => r.id !== best.id).slice(0, 4);
  if (others.length) {
    header.push(`Other matches: ${others.map((r) => `${r.id} (${r.title})`).join(", ")}`);
  }
  return `${header.join("\n")}\n\n${await fetchLibraryContext(query, best.id)}`;
}

export const queryDocsTool: ToolDefinition<typeof Params, undefined> = {
  name: "query-docs",
  label: QUERY_DOCS_TITLE,
  description: QUERY_DOCS_DESCRIPTION,
  promptSnippet: QUERY_DOCS_SNIPPET,
  parameters: Params,
  // Older sessions called this tool with `libraryId`.
  prepareArguments(args) {
    const a = (args ?? {}) as Record<string, unknown>;
    return { library: String(a.library ?? a.libraryId ?? ""), query: String(a.query ?? "") };
  },
  async execute(_toolCallId: string, params: Static<typeof Params>) {
    return toToolResult(await queryDocs(params.library, params.query));
  },
};
