import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { bodyLines, formatDuration, parseLsappinfoBundle, shouldNotify, terminalBundleId } from "../src/format.ts";
import { onToastClick } from "../src/toast.ts";

test("bodyLines keeps up to 3 non-empty lines and caps length", () => {
  assert.equal(bodyLines("a\n\n  b  c \n```ts\nd\ne"), "a\nb c\nd");
  assert.equal(bodyLines("x".repeat(300)).length, 240);
});

test("terminalBundleId prefers __CFBundleIdentifier, then TERM_PROGRAM", () => {
  assert.equal(terminalBundleId({ __CFBundleIdentifier: "dev.zed.Zed", TERM_PROGRAM: "iTerm.app" }), "dev.zed.Zed");
  assert.equal(terminalBundleId({ TERM_PROGRAM: "iTerm.app" }), "com.googlecode.iterm2");
  assert.equal(terminalBundleId({ TERM_PROGRAM: "tmux" }), undefined);
});

test("parseLsappinfoBundle handles both output styles", () => {
  assert.equal(parseLsappinfoBundle('"CFBundleIdentifier"="com.apple.Safari"\n'), "com.apple.Safari");
  assert.equal(parseLsappinfoBundle('  bundleID="com.mitchellh.ghostty"\n'), "com.mitchellh.ghostty");
  assert.equal(parseLsappinfoBundle(""), undefined);
});

test("shouldNotify: focus gates, threshold is secondary", () => {
  assert.equal(shouldNotify(60_000, true, undefined), false);
  assert.equal(shouldNotify(100, false, undefined), true);
  assert.equal(shouldNotify(100, false, 5000), false);
  assert.equal(shouldNotify(5000, undefined, undefined), false);
  assert.equal(shouldNotify(10_000, undefined, undefined), true);
});

test("formatDuration", () => {
  assert.equal(formatDuration(42_000), "42s");
  assert.equal(formatDuration(125_000), "2m 5s");
});

test("onToastClick fires once as soon as click arrives, before stream end", () => {
  const stream = new PassThrough();
  let calls = 0;
  onToastClick(stream, () => { calls++; });

  stream.write("cli");
  assert.equal(calls, 0);
  stream.write("ck\n");
  assert.equal(calls, 1);
  stream.write("click\n");
  stream.end();
  assert.equal(calls, 1);

  const ignored = new PassThrough();
  let ignoredCalls = 0;
  onToastClick(ignored, () => { ignoredCalls++; });
  ignored.end("close\n");
  assert.equal(ignoredCalls, 0);
});
