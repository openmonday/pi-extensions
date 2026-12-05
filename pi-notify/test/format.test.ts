import test from "node:test";
import assert from "node:assert/strict";
import { appleScriptString, DEFAULT_THRESHOLD_MS, firstLine, isDisabled, lastAssistantText, osascriptArgs, parseThreshold, terminalSequence } from "../src/format.ts";

test("parseThreshold reads seconds and falls back on bad input", () => {
  assert.equal(parseThreshold(undefined), DEFAULT_THRESHOLD_MS);
  assert.equal(parseThreshold(""), DEFAULT_THRESHOLD_MS);
  assert.equal(parseThreshold("abc"), DEFAULT_THRESHOLD_MS);
  assert.equal(parseThreshold("-1"), DEFAULT_THRESHOLD_MS);
  assert.equal(parseThreshold("0"), 0);
  assert.equal(parseThreshold("2.5"), 2500);
});

test("isDisabled accepts truthy words only", () => {
  assert.equal(isDisabled("1"), true);
  assert.equal(isDisabled("TRUE"), true);
  assert.equal(isDisabled("0"), false);
  assert.equal(isDisabled(undefined), false);
});

test("firstLine skips blank lines, collapses whitespace, truncates", () => {
  assert.equal(firstLine("\n\n  hello   world \nsecond"), "hello world");
  assert.equal(firstLine("x".repeat(10), 5), "xxxx…");
  assert.equal(firstLine(""), "");
});

test("lastAssistantText picks the last assistant message with text", () => {
  const msgs = [
    { role: "assistant", content: [{ type: "text", text: "old" }] },
    { role: "user", content: "hi" },
    { role: "assistant", content: [{ type: "thinking", thinking: "x" }, { type: "text", text: "new" }] },
    { role: "assistant", content: [{ type: "toolCall", name: "x" }] },
  ];
  assert.equal(lastAssistantText(msgs), "new");
  assert.equal(lastAssistantText([]), "");
});

test("appleScriptString escapes quotes, backslashes and control chars", () => {
  assert.equal(appleScriptString(`a"b\\c\nd`), `"a\\"b\\\\c d"`);
  const args = osascriptArgs(`t" & do shell script "rm`, "b");
  assert.equal(args[0], "-e");
  assert.equal(args[1], `display notification "b" with title "t\\" & do shell script \\"rm"`);
});

test("terminalSequence strips sequence terminators from user text", () => {
  const seq = terminalSequence("pi", "a\x07b\x1b]c;d");
  assert.ok(seq.includes("777;notify;pi;a b ]c d\x07"));
  assert.equal(seq.split("\x1b").length, 3); // only our two OSC introducers
});

test("summaryBody / runStats / tildePath", async () => {
  const { summaryBody, runStats, tildePath } = await import("../src/format.ts");
  assert.equal(tildePath("/Users/a/x", "/Users/a"), "~/x");
  assert.equal(tildePath("/Users/ab", "/Users/a"), "/Users/ab");
  assert.deepEqual(runStats([{ role: "assistant", content: [{ type: "toolCall" }, { type: "toolCall" }] }, { role: "assistant", content: [], stopReason: "error" }]), { tools: 2, error: true });
  assert.equal(summaryBody({ cwd: "~/p", model: "Opus", tools: 1 }), "~/p\nOpus · 1 tool call");
  assert.equal(summaryBody({ cwd: "~/p", tools: 0, status: "⚠ x" }), "⚠ x\n~/p");
});
