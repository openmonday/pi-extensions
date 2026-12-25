import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateRelayImages, registerImageProviders, stripJsonc } from "../src/providers.ts";
import { createGenerateImageTool, detectImageMime, selectImageModel } from "../src/tool.ts";

const PNG_1X1_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("stripJsonc removes comments and trailing commas while preserving strings", () => {
  const raw = `{
    // line comment
    "url": "https://example.com/v1/*not-a-comment*/", /* block
    comment */
    "items": [1, 2,],
  }`;
  assert.deepEqual(JSON.parse(stripJsonc(raw)), {
    url: "https://example.com/v1/*not-a-comment*/",
    items: [1, 2],
  });
  assert.throws(() => JSON.parse(stripJsonc("1/**/2")), SyntaxError);
  assert.throws(() => stripJsonc('{"a": 1 /* unterminated'), /Unterminated block comment/);
});

test("registerImageProviders registers protocol-based image providers from JSONC models.json", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-image-agent-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "models.json"),
    `{
      // comments and trailing commas allowed
      "providers": {
        "Malformed Models": {
          "baseUrl": "https://relay.example/v1",
          "apiKey": "sk-bad",
          "models": "bad",
        },
        "My Gemini Images": {
          "baseUrl": "https://relay.example/v1beta",
          "apiKey": "sk-gem",
          "models": [{ "id": "nano-banana-3", "type": "image", "api": "google-gemini-images", "input": ["text", "image"] },],
        },
        "My OpenAI Images": {
          "baseUrl": "https://relay.example/v1",
          "apiKey": "sk-oai",
          "models": [{ "id": "gpt-image-2", "type": "image", "api": "openai-images", "input": ["text"] }],
        },
        "TokenFlux · Nano Banana": {
          "baseUrl": "https://tokenflux.com/v1",
          "apiKey": "sk-legacy",
          "models": [{ "id": "nano-banana-3", "type": "image", "api": "openrouter-images" }],
        },
        "Mixed Provider": {
          "baseUrl": "https://relay.example/v1",
          "apiKey": "sk-mix",
          "models": [
            { "id": "gpt-image-2", "type": "image", "api": "openai-images" },
            { "id": "gpt-6", "type": "chat" }
          ],
        },
        "Unsupported Image API": {
          "baseUrl": "https://relay.example/v1",
          "apiKey": "sk-other",
          "models": [{ "id": "other", "type": "image", "api": "openrouter-images" }],
        },
        "Chat Only": {
          "baseUrl": "https://relay.example",
          "apiKey": "sk-chat",
          "models": [{ "id": "claude-opus-5-5", "type": "chat" }],
        },
      },
    }`,
  );

  const registered = new Map();
  registerImageProviders({ registerProvider: (name, cfg) => registered.set(name, cfg) }, dir);
  assert.deepEqual([...registered.keys()], ["My Gemini Images", "My OpenAI Images", "TokenFlux · Nano Banana"]);
  assert.equal(registered.get("My Gemini Images").models[0].baseUrl, "https://relay.example/v1beta");
  assert.equal(typeof registered.get("My Gemini Images").images["google-gemini-images"].generateImages, "function");
  assert.equal(typeof registered.get("My OpenAI Images").images["openai-images"].generateImages, "function");
  assert.equal(typeof registered.get("TokenFlux · Nano Banana").images["openrouter-images"].generateImages, "function");
});

test("generateRelayImages dispatches by api and normalizes baseUrl cleanly", async () => {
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

  for (const baseUrl of ["https://relay.example", "https://relay.example/v1", "https://relay.example/v1beta", "https://relay.example/v1beta/"]) {
    const res = await generateRelayImages(
      { api: "google-gemini-images", provider: "Any Relay", id: "nano-banana-3", baseUrl },
      { input: [{ type: "text", text: "a red cat" }, { type: "image", data: PNG_1X1_B64, mimeType: "image/png" }] },
      { apiKey: "sk-gem", aspectRatio: "16:9", size: "2K" },
      fakeFetch,
    );
    assert.equal(res.stopReason, "stop");
    assert.equal(res.output.length, 1);
    assert.equal(calls.at(-1).url, "https://relay.example/v1beta/models/nano-banana-3:generateContent");
    assert.deepEqual(calls.at(-1).body.generationConfig.imageConfig, { aspectRatio: "16:9", imageSize: "2K" });
  }

  const oaiModel = {
    api: "openai-images",
    provider: "Any OpenAI Relay",
    id: "gpt-image-2",
    baseUrl: "https://relay.example/v1/",
  };
  const oaiErr = await generateRelayImages(
    oaiModel,
    { input: [{ type: "text", text: "edit" }, { type: "image", data: PNG_1X1_B64, mimeType: "image/png" }] },
    { apiKey: "sk-oai" },
    fakeFetch,
  );
  assert.equal(oaiErr.stopReason, "error");
  assert.match(oaiErr.errorMessage, /text-to-image/);

  const oaiRes = await generateRelayImages(
    oaiModel,
    { input: [{ type: "text", text: "sunset" }] },
    { apiKey: "sk-oai", aspectRatio: "16:9" },
    fakeFetch,
  );
  assert.equal(oaiRes.stopReason, "stop");
  assert.equal(calls.at(-1).url, "https://relay.example/v1/images/generations");
  assert.equal(calls.at(-1).body.size, "1536x1024");
});

test("selectImageModel matches default, exact id, provider/id, and reports unknown models", () => {
  const models = [
    { api: "google-gemini-images", provider: "Relay · Gemini Images", id: "nano-banana-3" },
    { api: "openai-images", provider: "Relay · GPT Image", id: "gpt-image-2" },
  ];
  assert.equal(selectImageModel(models).model.id, "nano-banana-3");
  assert.equal(selectImageModel(models, "gpt-image-2").model.id, "gpt-image-2");
  assert.equal(selectImageModel(models, "Relay · Gemini Images/nano-banana-3").model.id, "nano-banana-3");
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
          { api: "google-gemini-images", provider: "Relay · Gemini Images", id: "nano-banana-3" },
          { api: "openai-images", provider: "Relay · GPT Image", id: "gpt-image-2" },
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

test("detectImageMime sniffs PNG, JPEG, and WebP magic bytes and rejects unsupported formats", () => {
  assert.equal(detectImageMime(Buffer.from(PNG_1X1_B64, "base64")), "image/png");
  assert.equal(detectImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])), "image/jpeg");
  assert.equal(detectImageMime(Buffer.from("RIFF\x00\x00\x00\x00WEBP", "latin1")), "image/webp");
  assert.equal(detectImageMime(Buffer.from("GIF89a\x01\x00", "latin1")), null);
  assert.equal(detectImageMime(Buffer.from("not an image")), null);
});

test("generate_image sniffs input_images MIME type regardless of extension and aligns output extension", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-image-mime-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  // Save JPEG bytes with a .png extension (the common mismatch case)
  writeFileSync(join(cwd, "mislabeled.png"), jpegBytes);
  writeFileSync(join(cwd, "anim.gif"), Buffer.from("GIF89a\x01\x00", "latin1"));

  const seenCalls = [];
  const tool = createGenerateImageTool();
  const ctx = {
    cwd,
    modelRegistry: {
      getAvailableOfType: async () => [
        { api: "google-gemini-images", provider: "TokenFlux · Nano Banana", id: "nano-banana-3" },
      ],
      generateImages: async (model, context) => {
        seenCalls.push(context);
        return {
          api: model.api,
          provider: model.provider,
          model: model.id,
          output: [{ type: "image", data: jpegBytes.toString("base64"), mimeType: "image/jpeg" }],
          stopReason: "stop",
          timestamp: Date.now(),
        };
      },
    },
  };

  const res = await tool.execute(
    "call-mime",
    {
      prompt: "restyle",
      input_images: ["mislabeled.png"],
      output_path: "out/result.png",
    },
    undefined,
    undefined,
    ctx,
  );

  assert.equal(res.isError, undefined);
  assert.equal(seenCalls[0].input[1].mimeType, "image/jpeg");
  assert.ok(existsSync(join(cwd, "out/result.jpg")));
  assert.equal(existsSync(join(cwd, "out/result.png")), false);
  assert.equal(res.content[1].mimeType, "image/jpeg");

  const gifRes = await tool.execute(
    "call-gif",
    { prompt: "restyle", input_images: ["anim.gif"] },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(gifRes.isError, true);
  assert.match(gifRes.content[0].text, /Only PNG, JPEG, and WebP are supported/);
});
