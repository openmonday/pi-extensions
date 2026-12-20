// Adapted from @upstash/context7-mcp (packages/mcp/src/lib/api.ts) — kept
// minimal for pi: no proxy/CA-cert handling (pi controls the HTTP runtime),
// no per-request client context (pi passes through env). Keep wire format
// and error messages aligned with MCP. Network failures are returned as text
// (with the underlying cause) instead of thrown, and retried once.

import type { SearchResponse } from "./types";

const BASE_URL = "https://context7.com/api";
const TIMEOUT_MS = 30_000;
const RETRY_DELAY_MS = 1_000;

function authHeaders(): Record<string, string> {
  const apiKey = process.env.CONTEXT7_API_KEY;
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
}

async function parseErrorResponse(response: Response): Promise<string> {
  try {
    const json = (await response.json()) as { message?: string };
    if (json.message) return json.message;
  } catch {
    // JSON parsing failed, fall through to status-based message
  }

  const hasKey = Boolean(process.env.CONTEXT7_API_KEY);
  if (response.status === 429) {
    return hasKey
      ? "Rate limited or quota exceeded. Upgrade your plan at https://context7.com/plans for higher limits."
      : "Rate limited or quota exceeded. Create a free API key at https://context7.com/dashboard for higher limits.";
  }
  if (response.status === 404) {
    return "The library you are trying to access does not exist. Please try with a different library ID.";
  }
  if (response.status === 401) {
    return "Invalid API key. Please check your API key. API keys should start with 'ctx7sk' prefix.";
  }
  return `Request failed with status ${response.status}. Please try again later.`;
}

/** "fetch failed" alone is useless; surface the undici cause (e.g. ECONNRESET). */
export function describeNetworkError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (error.name === "TimeoutError") return `timed out after ${TIMEOUT_MS / 1000}s`;
  const cause = error.cause as { code?: string; message?: string } | undefined;
  const detail = cause?.code ?? cause?.message;
  return detail ? `${error.message} (${detail})` : error.message;
}

export type FetchOutcome = { ok: true; response: Response } | { ok: false; error: string };

/** GET with a timeout; retries once on network errors and 5xx. Never throws unless the caller aborts. */
export async function request(url: URL, signal?: AbortSignal): Promise<FetchOutcome> {
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    signal?.throwIfAborted();
    try {
      const timeout = AbortSignal.timeout(TIMEOUT_MS);
      const response = await fetch(url, {
        headers: authHeaders(),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (response.status >= 500 && attempt === 0) {
        lastError = `status ${response.status}`;
        continue;
      }
      return { ok: true, response };
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = describeNetworkError(error);
    }
  }
  return {
    ok: false,
    error: `Could not reach Context7 (${lastError}); retried once. This is a network/service problem, not a bad query: retry later or use another documentation source.`,
  };
}

export async function searchLibraries(
  query: string,
  libraryName: string,
  signal?: AbortSignal,
): Promise<SearchResponse> {
  const url = new URL(`${BASE_URL}/v2/libs/search`);
  url.searchParams.set("query", query);
  url.searchParams.set("libraryName", libraryName);

  const outcome = await request(url, signal);
  if (!outcome.ok) return { results: [], error: outcome.error };
  if (!outcome.response.ok) return { results: [], error: await parseErrorResponse(outcome.response) };
  return (await outcome.response.json()) as SearchResponse;
}

export async function fetchLibraryContext(query: string, libraryId: string, signal?: AbortSignal): Promise<string> {
  const url = new URL(`${BASE_URL}/v2/context`);
  url.searchParams.set("query", query);
  url.searchParams.set("libraryId", libraryId);

  const outcome = await request(url, signal);
  if (!outcome.ok) return outcome.error;
  if (!outcome.response.ok) return parseErrorResponse(outcome.response);

  const text = await outcome.response.text();
  if (!text) {
    return "Documentation not found or not finalized for this library. This might have happened because you used an invalid Context7-compatible library ID. Try again with the plain library name instead of an ID.";
  }
  return text;
}
