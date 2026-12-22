import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { Type, type Static } from "typebox";
import type { ImageInputBlock, ImageModelLike } from "./providers.ts";

const Params = Type.Object({
  prompt: Type.String({
    description: "Detailed text description of the image to generate, or editing instructions when input_images is provided.",
  }),
  model: Type.Optional(
    Type.String({
      description:
        'Optional image model id or "provider/model-id" (e.g. "nano-banana-3", "gpt-image-2.6-sunburst"). Defaults to the first available image model.',
    }),
  ),
  aspect_ratio: Type.Optional(
    Type.String({
      description: 'Aspect ratio such as "1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3". Default: "1:1".',
    }),
  ),
  size: Type.Optional(
    Type.String({
      description: 'Output resolution tier for models that support it (e.g. "1K", "2K", "4K"). Default: "1K".',
    }),
  ),
  input_images: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "Optional local file paths of reference images or images to edit (PNG, JPEG, WebP, GIF). Requires a model that supports image input (e.g. nano-banana-3; GPT Image models are text-to-image only).",
    }),
  ),
  output_path: Type.Optional(
    Type.String({
      description:
        "Optional file path to save the generated image (relative to cwd or absolute). If omitted, saves to a temporary file and returns its path.",
    }),
  ),
});

type GenerateImageParams = Static<typeof Params>;

const EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

function mimeFromPath(filePath: string): string {
  const mime = EXT_TO_MIME[extname(filePath).toLowerCase()];
  if (!mime) {
    throw new Error(`Unsupported image extension for "${filePath}". Supported: .png, .jpg, .jpeg, .webp, .gif`);
  }
  return mime;
}

function extFromMime(mimeType: string): string {
  return MIME_TO_EXT[mimeType.toLowerCase()] ?? ".png";
}

function resolveFilePath(filePath: string, cwd: string): string {
  return isAbsolute(filePath) ? filePath : resolve(cwd, filePath);
}

function buildOutputPath(
  outputPath: string | undefined,
  cwd: string,
  mimeType: string,
  index: number,
  total: number,
): string {
  const ext = extFromMime(mimeType);
  if (!outputPath) {
    const suffix = total > 1 ? `-${index + 1}` : "";
    return join(tmpdir(), `pi-image-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${suffix}${ext}`);
  }
  const abs = resolveFilePath(outputPath, cwd);
  const existingExt = extname(abs);
  const base = existingExt ? abs.slice(0, -existingExt.length) : abs;
  const finalExt = existingExt || ext;
  return total > 1 ? `${base}-${index + 1}${finalExt}` : `${base}${finalExt}`;
}

export function selectImageModel<T extends ImageModelLike>(
  available: readonly T[],
  requested?: string,
): { model?: T; error?: string } {
  if (!available.length) {
    return {
      error: "No available image models with configured credentials. Check models.json and provider API keys.",
    };
  }
  if (!requested?.trim()) {
    return { model: available[0] };
  }
  const needle = requested.trim().toLowerCase();
  const exact = available.find(
    (m) =>
      `${m.provider}/${m.id}`.toLowerCase() === needle ||
      m.id.toLowerCase() === needle ||
      (m.name && m.name.toLowerCase() === needle),
  );
  if (exact) return { model: exact };

  const partial = available.filter(
    (m) => `${m.provider}/${m.id}`.toLowerCase().includes(needle) || m.id.toLowerCase().includes(needle),
  );
  if (partial.length === 1) return { model: partial[0] };

  const list = available.map((m) => `${m.provider}/${m.id}`).join(", ");
  if (partial.length > 1) {
    return { error: `Ambiguous image model "${requested}". Matching models: ${partial.map((m) => `${m.provider}/${m.id}`).join(", ")}` };
  }
  return { error: `Unknown image model "${requested}". Available image models: ${list}` };
}

export function createGenerateImageTool() {
  return {
    name: "generate_image",
    label: "Generate Image",
    promptSnippet: "Generate or edit images using configured image models and save them to disk.",
    promptGuidelines: [
      "Use generate_image directly for image generation or editing requests instead of writing custom API scripts.",
    ],
    description:
      "Generate an image from a text prompt, or edit existing images by passing local file paths in input_images. " +
      "Uses Pi's configured image models (e.g. nano-banana-3 for text-to-image and image editing; GPT Image models for text-to-image only). " +
      "Saves the generated image(s) to output_path (or a temp file if omitted) and returns both the saved path(s) and image preview.",
    parameters: Params,

    async execute(
      _toolCallId: string,
      params: GenerateImageParams,
      signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: { cwd: string; modelRegistry: any },
    ) {
      const registry = ctx.modelRegistry;
      const available: ImageModelLike[] = (await registry?.getAvailableOfType?.("image")) ?? [];
      const { model, error } = selectImageModel(available, params.model);
      if (!model) {
        return {
          content: [{ type: "text" as const, text: error! }],
          isError: true,
        };
      }

      const input: ImageInputBlock[] = [{ type: "text", text: params.prompt }];
      if (params.input_images?.length) {
        for (const rawPath of params.input_images) {
          const absPath = resolveFilePath(rawPath, ctx.cwd);
          try {
            const mimeType = mimeFromPath(absPath);
            const data = readFileSync(absPath).toString("base64");
            input.push({ type: "image", data, mimeType });
          } catch (err) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Failed to read input image "${rawPath}": ${err instanceof Error ? err.message : String(err)}`,
                },
              ],
              isError: true,
            };
          }
        }
      }

      const res = await registry.generateImages(
        model,
        { input },
        {
          size: params.size ?? "1K",
          aspectRatio: params.aspect_ratio ?? "1:1",
          signal,
        },
      );

      if (res?.errorMessage || !res?.output?.length) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Image generation failed (${model.provider}/${model.id}): ${res?.errorMessage ?? "No image returned"}`,
            },
          ],
          isError: true,
        };
      }

      const savedPaths: string[] = [];
      const imageBlocks: Array<{ type: "image"; data: string; mimeType: string }> = [];
      const total = res.output.length;

      for (let i = 0; i < total; i++) {
        const block = res.output[i];
        if (block?.type !== "image" || !block.data) continue;
        const mimeType = block.mimeType ?? "image/png";
        const target = buildOutputPath(params.output_path, ctx.cwd, mimeType, i, total);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, Buffer.from(block.data, "base64"));
        savedPaths.push(target);
        imageBlocks.push({ type: "image", data: block.data, mimeType });
      }

      if (!savedPaths.length) {
        return {
          content: [{ type: "text" as const, text: `Image generation returned no image blocks (${model.provider}/${model.id}).` }],
          isError: true,
        };
      }

      const summary = [
        `Generated ${savedPaths.length} image(s) with ${model.provider}/${model.id}:`,
        ...savedPaths.map((p) => `- ${p}`),
      ].join("\n");

      return {
        content: [{ type: "text" as const, text: summary }, ...imageBlocks],
        details: {
          provider: model.provider,
          model: model.id,
          paths: savedPaths,
        },
      };
    },
  };
}
