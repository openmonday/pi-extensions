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

const TOKENFLUX_IMAGE_PROVIDERS = ["TokenFlux · Nano Banana", "TokenFlux · GPT Image"] as const;

function mapOpenAiSize(aspectRatio: string): string {
  if (aspectRatio === "1:1") return "1024x1024";
  const [w, h] = aspectRatio.split(":").map(Number);
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
    return w > h ? "1536x1024" : "1024x1536";
  }
  return "1024x1024";
}

/**
 * TokenFlux's image groups use native Gemini and OpenAI endpoints respectively.
 */
export async function generateTokenFluxImages(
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
    if (!apiKey) throw new Error("Missing TokenFlux API key");
    if (!model.baseUrl) throw new Error(`Missing baseUrl for ${model.provider}/${model.id}`);

    const base = model.baseUrl.replace(/\/+$/, "");
    const gemini = model.provider === "TokenFlux · Nano Banana";
    const url = gemini
      ? `${base.replace(/\/v1$/, "")}/v1beta/models/${encodeURIComponent(model.id)}:generateContent`
      : `${base}/images/generations`;
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` };
    const parts = context.input.map((b) =>
      b.type === "text"
        ? { text: b.text ?? "" }
        : { inlineData: { mimeType: b.mimeType ?? "image/png", data: b.data ?? "" } },
    );

    if (!gemini && parts.some((p) => "inlineData" in p)) {
      throw new Error(
        `Model "${model.id}" (${model.provider}) only supports text-to-image input. Use a model that supports reference images (e.g. nano-banana-3).`,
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
 * Register TokenFlux image-only providers from models.json via Pi's typed extension API.
 */
export function registerTokenFluxImageProviders(pi: any, agentDir: string): void {
  const modelsPath = join(agentDir, "models.json");
  if (!existsSync(modelsPath)) return;

  let providers: Record<string, any> | undefined;
  try {
    providers = JSON.parse(readFileSync(modelsPath, "utf8"))?.providers;
  } catch {
    return;
  }
  if (!providers || typeof providers !== "object") return;

  for (const name of TOKENFLUX_IMAGE_PROVIDERS) {
    const p = providers[name];
    if (!p?.models?.length || !p.models.every((m: any) => m.type === "image")) continue;
    pi.registerProvider(name, {
      baseUrl: p.baseUrl,
      apiKey: p.apiKey,
      images: { "openrouter-images": { generateImages: generateTokenFluxImages } },
      models: p.models.map((m: any) => ({
        baseUrl: p.baseUrl,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        ...m,
      })),
    });
  }
}
