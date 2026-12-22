// Fetch the model list a key can see: first in the provider's own protocol, then
// the OpenAI format at the site's /v1 (what new-api / one-api / sub2api relays expose).
import type { RemoteMeta } from "./build.ts";

export interface RemoteModel extends RemoteMeta {
  id: string;
  ownedBy?: string;
}

export interface RemoteList {
  models: RemoteModel[];
  via: "openai" | "anthropic" | "google";
  url: string;
}

type Fetch = typeof fetch;

export interface DiscoverOptions {
  signal?: AbortSignal;
  fetchImpl?: Fetch;
  timeoutMs?: number;
}

const num = (v: unknown) => (typeof v === "number" && v > 0 ? v : undefined);

async function getJson(url: string, headers: Record<string, string>, opts: DiscoverOptions): Promise<any> {
  const signals = [AbortSignal.timeout(opts.timeoutMs ?? 15000)];
  if (opts.signal) signals.push(opts.signal);
  const res = await (opts.fetchImpl ?? fetch)(url, { headers: { accept: "application/json", ...headers }, signal: AbortSignal.any(signals) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}${text ? `: ${text.replace(/\s+/g, " ").slice(0, 160)}` : ""}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`not JSON: ${text.replace(/\s+/g, " ").slice(0, 80)}`);
  }
}

export function parseOpenAIList(body: any): RemoteModel[] {
  const data = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : undefined;
  if (!data) throw new Error("no data[] in response");
  return data
    .filter((m: any) => typeof m?.id === "string")
    .map((m: any) => ({
      id: m.id,
      ownedBy: typeof m.owned_by === "string" ? m.owned_by : undefined,
      contextWindow: num(m.context_length) ?? num(m.context_window) ?? num(m.max_context_length),
      maxTokens: num(m.top_provider?.max_completion_tokens) ?? num(m.max_output_tokens),
    }));
}

export function parseGoogleList(body: any): RemoteModel[] {
  if (!Array.isArray(body?.models)) throw new Error("no models[] in response");
  return body.models
    .filter((m: any) => typeof m?.name === "string" && (!m.supportedGenerationMethods || m.supportedGenerationMethods.includes("generateContent")))
    .map((m: any) => ({ id: m.name.replace(/^models\//, ""), contextWindow: num(m.inputTokenLimit), maxTokens: num(m.outputTokenLimit) }));
}

/** Site root: baseUrl without a trailing /v1 or /v1beta. */
export const siteRoot = (baseUrl: string) => baseUrl.replace(/\/+$/, "").replace(/\/(v1beta|v1)$/i, "");

export async function fetchRemoteModels(baseUrl: string, api: string, apiKey: string, opts: DiscoverOptions = {}): Promise<RemoteList> {
  const base = baseUrl.replace(/\/+$/, "");
  const openai = async (url: string): Promise<RemoteList> => ({ models: parseOpenAIList(await getJson(url, { authorization: `Bearer ${apiKey}` }, opts)), via: "openai", url });
  const primary = (): Promise<RemoteList> => {
    if (api === "anthropic-messages") {
      return (async () => {
        const url = `${base}/v1/models?limit=1000`;
        const body = await getJson(url, { "x-api-key": apiKey, authorization: `Bearer ${apiKey}`, "anthropic-version": "2023-06-01" }, opts);
        return { models: parseOpenAIList(body), via: "anthropic", url };
      })();
    }
    if (api === "google-generative-ai") {
      return (async () => {
        const url = `${base}/models?pageSize=1000`;
        return { models: parseGoogleList(await getJson(url, { "x-goog-api-key": apiKey }, opts)), via: "google", url };
      })();
    }
    return openai(`${base}/models`);
  };
  const attempts: Array<[string, () => Promise<RemoteList>]> = [[api, primary]];
  const fallback = `${siteRoot(base)}/v1/models`;
  if (fallback !== `${base}/models` || api === "anthropic-messages" || api === "google-generative-ai") {
    attempts.push(["openai", () => openai(fallback)]);
  }

  const errors: string[] = [];
  for (const [via, attempt] of attempts) {
    opts.signal?.throwIfAborted();
    try {
      const list = await attempt();
      if (list.models.length) {
        const seen = new Set<string>();
        list.models = list.models.filter((m) => !seen.has(m.id) && seen.add(m.id)).sort((a, b) => a.id.localeCompare(b.id));
        return list;
      }
      errors.push(`${via}: empty list`);
    } catch (error) {
      if (opts.signal?.aborted) throw error;
      errors.push(`${via}: ${(error as Error).message}`);
    }
  }
  throw new Error(`Could not list models at ${base}\n${errors.map((e) => `  ${e}`).join("\n")}`);
}
