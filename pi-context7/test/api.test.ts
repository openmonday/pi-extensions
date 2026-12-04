import test from "node:test";
import assert from "node:assert/strict";
import { request } from "../src/lib/api.ts";

const url = new URL("https://context7.example/x");

function mockFetch(steps: Array<() => Response>): () => number {
  let calls = 0;
  globalThis.fetch = (async () => steps[calls++]()) as typeof fetch;
  return () => calls;
}

const networkError = () => {
  throw new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
};

test("retries once after a network error, then succeeds", async () => {
  const calls = mockFetch([networkError, () => new Response("ok")]);
  const out = await request(url);
  assert.ok(out.ok);
  assert.equal(calls(), 2);
});

test("reports the network cause instead of a bare 'fetch failed'", async () => {
  mockFetch([networkError, networkError]);
  const out = await request(url);
  assert.ok(!out.ok);
  assert.match(out.error, /fetch failed \(ECONNRESET\)/);
});

test("retries 5xx once but not 4xx", async () => {
  let calls = mockFetch([() => new Response("", { status: 503 }), () => new Response("ok")]);
  assert.ok((await request(url)).ok);
  assert.equal(calls(), 2);
  calls = mockFetch([() => new Response("", { status: 429 })]);
  const out = await request(url);
  assert.ok(out.ok && out.response.status === 429);
  assert.equal(calls(), 1);
});
