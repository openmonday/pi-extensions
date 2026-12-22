import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateTokenFluxImages, registerTokenFluxImageProviders } from "../src/providers.ts";
import { createGenerateImageTool, selectImageModel } from "../src/tool.ts";

const PNG_1X1_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("registerTokenFluxImageProviders registers only image-only TokenFlux providers", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-image-agent-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "models.json"),
    JSON.stringify({
      providers: {
        "TokenFlux · Nano Banana": {
          baseUrl: "https://tokenflux.com/v1",
          apiKey: "sk-nano",
          models: [{ id: "nano-banana-3", type: "image", api: "openrouter-images", input: ["text", "image"] }],
        },
        "TokenFlux · GPT Image": {
          baseUrl: "https://tokenflux.com/v1",
          apiKey: "sk-gpt",
          models: [{ id: "gpt-image-2.6-sunburst", type: "image", api: "openrouter-images", input: ["text"] }],
        },
        "TokenFlux · Claude": {
          baseUrl: "https://tokenflux.com",
          apiKey: "sk-claude",
          models: [{ id: "claude-opus-5-5", type: "chat" }],
        },
      },
    }),
  );

  const registered = new Map();
  registerTokenFluxImageProviders({ registerProvider: (name, cfg) => registered.set(name, cfg) }, dir);
  assert.deepEqual([...registered.keys()], ["TokenFlux · Nano Banana", "TokenFlux · GPT Image"]);
  assert.equal(registered.get("TokenFlux · Nano Banana").models[0].baseUrl, "https://tokenflux.com/v1");
  assert.equal(typeof registered.get("TokenFlux · Nano Banana").images["openrouter-images"].generateImages, "function");
});

test("generateTokenFluxImages routes Nano Banana to Gemini endpoint and GPT Image to OpenAI endpoint", async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url.includes(":generateContent")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ inlineData: { data: PNG_1X1_B64, mimeType: "image/png" } }] } }],
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        output_format: "png",
        data: [{ b64_json: PNG_1X1_B64 }],
      }),
    };
  };

  const nanoModel = {
    api: "openrouter-images",
    provider: "TokenFlux · Nano Banana",
    id: "nano-banana-3",
    baseUrl: "https://tokenflux.com/v1",
  };
  const nanoRes = await generateTokenFluxImages(
    nanoModel,
    { input: [{ type: "text", text: "a red cat" }, { type: "image", data: PNG_1X1_B64, mimeType: "image/png" }] },
    { apiKey: "sk-nano", aspectRatio: "16:9", size: "2K" },
    fakeFetch,
  );
  assert.equal(nanoRes.stopReason, "stop");
  assert.equal(nanoRes.output.length, 1);
  assert.equal(calls[0].url, "https://tokenflux.com/v1beta/models/nano-banana-3:generateContent");
  assert.deepEqual(calls[0].body.generationConfig.imageConfig, { aspectRatio: "16:9", imageSize: "2K" });

  const gptModel = {
    api: "openrouter-images",
    provider: "TokenFlux · GPT Image",
    id: "gpt-image-2.6-sunburst",
    baseUrl: "https://tokenflux.com/v1",
  };
  const gptErr = await generateTokenFluxImages(
    gptModel,
    { input: [{ type: "text", text: "edit" }, { type: "image", data: PNG_1X1_B64, mimeType: "image/png" }] },
    { apiKey: "sk-gpt" },
    fakeFetch,
  );
  assert.equal(gptErr.stopReason, "error");
  assert.match(gptErr.errorMessage, /text-to-image/);

  const gptRes = await generateTokenFluxImages(
    gptModel,
    { input: [{ type: "text", text: "sunset" }] },
    { apiKey: "sk-gpt", aspectRatio: "16:9" },
    fakeFetch,
  );
  assert.equal(gptRes.stopReason, "stop");
  assert.equal(calls[1].url, "https://tokenflux.com/v1/images/generations");
  assert.equal(calls[1].body.size, "1536x1024");
});

test("selectImageModel matches default, exact id, provider/id, and reports unknown models", () => {
  const models = [
    { api: "openrouter-images", provider: "TokenFlux · Nano Banana", id: "nano-banana-3" },
    { api: "openrouter-images", provider: "TokenFlux · GPT Image", id: "gpt-image-2.6-sunburst" },
  ];
  assert.equal(selectImageModel(models).model.id, "nano-banana-3");
  assert.equal(selectImageModel(models, "gpt-image-2.6-sunburst").model.id, "gpt-image-2.6-sunburst");
  assert.equal(selectImageModel(models, "TokenFlux · Nano Banana/nano-banana-3").model.id, "nano-banana-3");
  assert.match(selectImageModel(models, "nonexistent").error, /Available image models/);
  assert.match(selectImageModel([]).error, /No available image models/);
});

test("generate_image tool saves output to output_path, reads input_images, and returns image block", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-image-cwd-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const refPath = join(cwd, "ref.png");
  writeFileSync(refPath, Buffer.from(PNG_1X1_B64, "base64"));

  const seenCalls = [];
  const tool = createGenerateImageTool();
  const ctx = {
    cwd,
    modelRegistry: {
      getAvailableOfType: async (type) => {
        assert.equal(type, "image");
        return [
          { api: "openrouter-images", provider: "TokenFlux · Nano Banana", id: "nano-banana-3" },
          { api: "openrouter-images", provider: "TokenFlux · GPT Image", id: "gpt-image-2.6-sunburst" },
        ];
      },
      generateImages: async (model, context, options) => {
        seenCalls.push({ model, context, options });
        return {
          api: model.api,
          provider: model.provider,
          model: model.id,
          output: [{ type: "image", data: PNG_1X1_B64, mimeType: "image/png" }],
          stopReason: "stop",
          timestamp: Date.now(),
        };
      },
    },
  };

  const res = await tool.execute(
    "call-1",
    {
      prompt: "make it blue",
      input_images: ["ref.png"],
      aspect_ratio: "4:3",
      size: "2K",
      output_path: "out/result.png",
    },
    undefined,
    undefined,
    ctx,
  );

  assert.equal(res.isError, undefined);
  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].model.id, "nano-banana-3");
  assert.equal(seenCalls[0].context.input.length, 2);
  assert.equal(seenCalls[0].context.input[1].mimeType, "image/png");
  assert.equal(seenCalls[0].options.aspectRatio, "4:3");
  assert.equal(seenCalls[0].options.size, "2K");

  const expectedOut = join(cwd, "out/result.png");
  assert.ok(existsSync(expectedOut));
  assert.equal(readFileSync(expectedOut).toString("base64"), PNG_1X1_B64);
  assert.equal(res.content[0].type, "text");
  assert.match(res.content[0].text, /out\/result\.png/);
  assert.equal(res.content[1].type, "image");
  assert.equal(res.content[1].data, PNG_1X1_B64);
});
