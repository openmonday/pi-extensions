import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJsonc, setJsonValue, stringifyCompact } from "../src/jsonc.ts";
import { parseMultiplier } from "../src/flow.ts";
import { Store } from "../src/store.ts";

test("setJsonValue keeps comments and formatting of untouched parts", () => {
  const text = `{
  // my providers
  "providers": {
    "a": { "baseUrl": "https://a", "models": [{ "id": "x", "input": ["text", "image"] }] }
  }
}
`;
  const out = setJsonValue(text, ["providers", "b"], { baseUrl: "https://b", models: [{ id: "y", input: ["text"], contextWindow: 1000 }] });
  assert.match(out, /\/\/ my providers/);
  assert.match(out, /"a": \{ "baseUrl": "https:\/\/a", "models": \[\{ "id": "x", "input": \["text", "image"\] \}\] \}/);
  assert.match(out, /"input": \["text"\]/);
  const data = parseJsonc<any>(out);
  assert.equal(data.providers.b.models[0].contextWindow, 1000);
  assert.equal(data.providers.a.models[0].id, "x");
});

test("setJsonValue removes with undefined and creates missing parents", () => {
  const text = `{ "providers": { "a": {}, "b": {} } }`;
  assert.deepEqual(parseJsonc(setJsonValue(text, ["providers", "a"], undefined)), { providers: { b: {} } });
  assert.deepEqual(parseJsonc(setJsonValue("{}", ["providers", "x", "origin"], "https://x")), { providers: { x: { origin: "https://x" } } });
});

test("stringifyCompact keeps null values in thinking maps", () => {
  const s = stringifyCompact({ thinkingLevelMap: { off: null, xhigh: "xhigh", max: "max" } });
  assert.deepEqual(JSON.parse(s), { thinkingLevelMap: { off: null, xhigh: "xhigh", max: "max" } });
});

test("parseJsonc reports the line of a syntax error", () => {
  assert.throws(() => parseJsonc(`{\n  "a": 1,\n  "b": \n}`, "models.json"), /models\.json: .* line 4/);
});

test("parseMultiplier accepts numbers and percents", () => {
  assert.equal(parseMultiplier("0.5"), 0.5);
  assert.equal(parseMultiplier("50%"), 0.5);
  assert.equal(parseMultiplier("x0.8"), 0.8);
  assert.equal(parseMultiplier(""), undefined);
  assert.equal(parseMultiplier("abc"), null);
});

test("Store backs up before writing and restores", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-relay-"));
  const store = new Store(dir);
  writeFileSync(store.modelsPath, `{ "providers": { "a": { "models": [] } } }\n`);
  store.editModels([[["providers", "b"], { baseUrl: "https://b", models: [{ id: "m" }] }]]);
  assert.ok(store.readModels().providers.b);
  const backups = store.listBackups();
  assert.equal(backups.length, 1);
  store.restore(backups[0]);
  assert.equal(store.readModels().providers.b, undefined);
  assert.equal(store.listBackups().length, 0);
});

test("Store refuses to edit a broken models.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-relay-"));
  const store = new Store(dir);
  writeFileSync(store.modelsPath, `{ "providers": `);
  assert.throws(() => store.editModels([[["providers", "x"], {}]]));
});

test("Store creates models.json when missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-relay-"));
  const store = new Store(dir);
  assert.equal(store.editModels([[["providers", "x"], { models: [] }]]), undefined);
  const data = parseJsonc<any>(readFileSync(store.modelsPath, "utf8"));
  assert.equal(data.$schema, "https://pi.dev/schemas/models.schema.json");
  assert.deepEqual(data.providers.x, { models: [] });
});

test("setJsonValue inserts into multi-line objects without reformatting siblings", () => {
  const text = `{\n  "providers": {\n    "a": {\n      "models": [{ "id": "x" }]\n    }\n  }\n}\n`;
  const out = setJsonValue(text, ["providers", "a", "apiKey"], "k");
  assert.equal(out, `{\n  "providers": {\n    "a": {\n      "models": [{ "id": "x" }],\n      "apiKey": "k"\n    }\n  }\n}\n`);
  const empty = setJsonValue(`{\n  "providers": {}\n}\n`, ["providers", "p"], { models: [] });
  assert.equal(empty, `{\n  "providers": {\n    "p": {\n      "models": []\n    }\n  }\n}\n`);
  const inline = setJsonValue(`{ "a": { "x": 1 } }`, ["a", "y"], 2);
  assert.deepEqual(parseJsonc(inline), { a: { x: 1, y: 2 } });
});

test("setJsonValue re-prints inline containers as a unit", () => {
  const text = `{\n  "models": [{ "id": "a" }]\n}\n`;
  const out = setJsonValue(text, ["models", 0, "cost"], { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 });
  assert.equal(out, `{\n  "models": [\n    {\n      "id": "a",\n      "cost": {\n        "input": 1,\n        "output": 2,\n        "cacheRead": 0,\n        "cacheWrite": 0\n      }\n    }\n  ]\n}\n`);
});
