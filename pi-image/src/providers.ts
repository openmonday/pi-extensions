import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface ImageInputBlock {
  type: "text" | "image";
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface ImageModelLike {
  api: string;
  provider: string;
  id: string;
  name?: string;
  baseUrl?: string;
  type?: string;
  input?: string[];
  output?: string[];
}

export interface ImageGenerationResult {
  api: string;
  provider: string;
  model: string;
  output: Array<{ type: "image"; data: string; mimeType: string }>;
  stopReason: "stop" | "aborted" | "error";
  errorMessage?: string;
  timestamp: number;
}

export interface GenerateImagesOptions {
  size?: string;
  aspectRatio?: string;
  apiKey?: string;
  signal?: AbortSignal;
}

export const SUPPORTED_IMAGE_APIS = ["google-gemini-images", "openai-images"] as const;
const LEGACY_TOKENFLUX_PROVIDERS = new Set(["TokenFlux · Nano Banana", "TokenFlux · GPT Image"]);

/**
 * Strip JSONC comments (// and /* *\/) and trailing commas outside strings.
 */
export function stripJsonc(text: string): string {
  let out = "";
  let inString = false;
  let escape = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];

    if (inLineComment) {
      if (c === "\n" || c === "\r") {
        inLineComment = false;
        out += c;
      }
      continue;
    }

    if (inBlockComment) {
      if (c === "*" && next === "/") {
        inBlockComment = false;
        i++;
      } else if (c === "\n" || c === "\r") {
        out += c;
      }
      continue;
    }

    if (inString) {
      out += c;
      if (escape) {
        escape = false;
      } else if (c === "\\") {
        escape = true;
      } else if (c === '"') {
        inString = false;
      }
      continue;
    }

    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }

    if (c === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }

    if (c === "/" && next === "*") {
      inBlockComment = true;
      out += " ";
      i++;
      continue;
    }

    out += c;
  }

  if (inBlockComment) {
    throw new SyntaxError("Unterminated block comment in JSONC");
  }

  // Remove trailing commas before } or ] outside strings
  let cleaned = "";
  inString = false;
  escape = false;
  for (let i = 0; i < out.length; i++) {
    const c = out[i];
    if (inString) {
      cleaned += c;
      if (escape) escape = false;
      else if (c === "\\") escape = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      cleaned += c;
      continue;
    }
    if (c === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === "}" || out[j] === "]") {
        continue;
      }
    }
    cleaned += c;
  }
  return cleaned;
}

function isSupportedImageApi(api: unknown, providerName: string): api is string {
  if (typeof api !== "string") return false;
  if ((SUPPORTED_IMAGE_APIS as readonly string[]).includes(api)) return true;
  return api === "openrouter-images" && LEGACY_TOKENFLUX_PROVIDERS.has(providerName);
}

function resolveProtocol(api: string, provider: string): "gemini" | "openai" {
  if (api === "google-gemini-images") return "gemini";
  if (api === "openai-images") return "openai";
  if (api === "openrouter-images") {
    if (provider === "TokenFlux · Nano Banana") return "gemini";
    if (provider === "TokenFlux · GPT Image") return "openai";
  }
  throw new Error(`Unsupported image API "${api}" for ${provider}`);
}

function mapOpenAiSize(aspectRatio: string): string {
  if (aspectRatio === "1:1") return "1024x1024";
  const [w, h] = aspectRatio.split(":").map(Number);
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
    return w > h ? "1536x1024" : "1024x1536";
  }
  return "1024x1024";
}

export async function generateRelayImages(
  model: ImageModelLike,
  context: { input: ImageInputBlock[] },
  options: GenerateImagesOptions = {},
  fetchImpl: typeof fetch = fetch,
): Promise<ImageGenerationResult> {
  const result: ImageGenerationResult = {
    api: model.api,
    provider: model.provider,
    model: model.id,
    output: [],
    stopReason: "stop",
    timestamp: Date.now(),
  };

  try {
    const { size = "1K", aspectRatio = "1:1", apiKey, signal } = options;
    if (!apiKey) throw new Error(`Missing API key for ${model.provider}`);
    if (!model.baseUrl) throw new Error(`Missing baseUrl for ${model.provider}/${model.id}`);

    const protocol = resolveProtocol(model.api, model.provider);
    const gemini = protocol === "gemini";
    const base = model.baseUrl.replace(/\/+$/, "");
    const url = gemini
      ? `${base.replace(/\/(v1|v1beta)$/i, "")}/v1beta/models/${encodeURIComponent(model.id)}:generateContent`
      : `${base}/images/generations`;

    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` };
    const parts = context.input.map((b) =>
      b.type === "text"
        ? { text: b.text ?? "" }
        : { inlineData: { mimeType: b.mimeType ?? "image/png", data: b.data ?? "" } },
    );

    if (!gemini && parts.some((p) => "inlineData" in p)) {
      throw new Error(
        `Model "${model.id}" (${model.provider}) only supports text-to-image input. Use a model that supports reference images.`,
      );
    }

    const body = gemini
      ? {
          contents: [{ role: "user", parts }],
          generationConfig: {
            responseModalities: ["TEXT", "IMAGE"],
            imageConfig: { aspectRatio, imageSize: size },
          },
        }
      : {
          model: model.id,
          prompt: parts
            .filter((p): p is { text: string } => "text" in p)
            .map((p) => p.text)
            .join("\n"),
          n: 1,
          size: mapOpenAiSize(aspectRatio),
        };

    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
      redirect: "error",
    });
    const data: any = await res.json().catch(() => null);
    if (!res.ok || !data || data.error) {
      throw new Error(`${res.status}: ${data?.error?.message ?? "Unexpected image response"}`);
    }

    const images = gemini
      ? (data.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.inlineData ?? p.inline_data)
      : (data.data ?? []).map((i: any) => ({
          data: i.b64_json,
          mimeType: `image/${data.output_format ?? "png"}`,
        }));

    for (const img of images) {
      if (img?.data) {
        result.output.push({
          type: "image",
          data: img.data,
          mimeType: img.mimeType ?? img.mime_type ?? "image/png",
        });
      }
    }

    if (!result.output.length) {
      throw new Error(
        `No inline image: ${data.candidates?.[0]?.finishReason ?? Object.keys(data).join(",")}`,
      );
    }
  } catch (err) {
    result.stopReason = options.signal?.aborted ? "aborted" : "error";
    result.errorMessage = err instanceof Error ? err.message : String(err);
  }

  return result;
}

/**
 * Register image-only providers from models.json via Pi's typed extension API.
 */
export function registerImageProviders(pi: any, agentDir: string): void {
  const modelsPath = join(agentDir, "models.json");
  if (!existsSync(modelsPath)) return;

  let providers: Record<string, any> | undefined;
  try {
    providers = JSON.parse(stripJsonc(readFileSync(modelsPath, "utf8")))?.providers;
  } catch {
    return;
  }
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) return;

  for (const [name, p] of Object.entries(providers)) {
    if (!p || typeof p !== "object" || !Array.isArray(p.models) || p.models.length === 0) continue;
    if (!p.models.every((m: any) => m && typeof m === "object" && m.type === "image" && isSupportedImageApi(m.api ?? p.api, name))) {
      continue;
    }

    const apis = new Set<string>(p.models.map((m: any) => (m.api ?? p.api) as string));
    const images: Record<string, { generateImages: typeof generateRelayImages }> = {};
    for (const api of apis) {
      images[api] = { generateImages: generateRelayImages };
    }

    pi.registerProvider(name, {
      baseUrl: p.baseUrl,
      apiKey: p.apiKey,
      images,
      models: p.models.map((m: any) => ({
        baseUrl: p.baseUrl,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        ...m,
        api: m.api ?? p.api,
      })),
    });
  }
}
