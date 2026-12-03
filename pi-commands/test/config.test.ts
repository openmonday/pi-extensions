import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { buildInvocation, combineOutput, mergeCommands, parseConfig, parseScriptHeader, scriptName, splitArgs, statusLine, usesArgs } from "../src/config.ts";

test("parseConfig handles strings, objects, defaults and errors", () => {
  const { commands, errors } = parseConfig(
    JSON.stringify({ timeout: 10, commands: { gs: "git status", t: { command: "npm test", mode: "send", description: "Tests", timeout: 0 }, "bad name": "x", empty: { command: "" }, m: { command: "x", mode: "nope" } } }),
    "global",
    "g.json",
  );
  assert.deepEqual(commands.map((c) => [c.name, c.mode, c.timeout]), [["gs", "show", 10], ["t", "send", 0], ["m", "show", 10]]);
  assert.equal(commands[1].description, "Tests");
  assert.equal(errors.length, 3);
  assert.match(parseConfig("{", "global", "x").errors[0], /invalid JSON/);
  assert.match(parseConfig("{}", "global", "x").errors[0], /commands/);
});

test("parseScriptHeader reads description and directives", () => {
  assert.deepEqual(parseScriptHeader("#!/bin/bash\n# Deploy the app\n# mode: send\n# timeout: 5\necho hi\n# ignored"), { description: "Deploy the app", mode: "send", timeout: 5 });
  assert.deepEqual(parseScriptHeader("#!/usr/bin/env node\n// JS script\nconsole.log(1)"), { description: "JS script" });
  assert.deepEqual(parseScriptHeader("echo no header"), {});
});

test("scriptName strips one extension and rejects dotfiles", () => {
  assert.equal(scriptName("deploy.sh"), "deploy");
  assert.equal(scriptName("build"), "build");
  assert.equal(scriptName(".hidden"), undefined);
  assert.equal(scriptName("a b.sh"), undefined);
});

test("mergeCommands: later wins", () => {
  const a = parseConfig('{"commands":{"x":"one","y":"y"}}', "global", "g").commands;
  const b = parseConfig('{"commands":{"x":"two"}}', "project", "p").commands;
  const merged = mergeCommands(a, b);
  assert.deepEqual(merged.map((c) => [c.name, c.command, c.scope]), [["x", "two", "project"], ["y", "y", "global"]]);
});

test("splitArgs handles quotes and escapes", () => {
  assert.deepEqual(splitArgs(`a "b c" 'd $e' f\\ g "" h"i"j`), ["a", "b c", "d $e", "f g", "", "hij"]);
  assert.deepEqual(splitArgs("   "), []);
  assert.deepEqual(splitArgs(`"say \\"hi\\""`), ['say "hi"']);
});

test("buildInvocation passes args positionally and never interpolates", () => {
  assert.equal(usesArgs("echo $1"), true);
  assert.equal(usesArgs("echo ${@}"), true);
  assert.equal(usesArgs("echo $HOME"), false);
  const inv = buildInvocation({ name: "e", command: "printf '%s|'" }, ["a b", "$(touch /tmp/pwned)", ";rm"]);
  assert.deepEqual(inv.argv.slice(0, 3), ["-c", `printf '%s|' "$@"`, "e"]);
  const out = execFileSync(inv.program, inv.argv, { encoding: "utf8" });
  assert.equal(out, "a b|$(touch /tmp/pwned)|;rm|");
  const own = buildInvocation({ name: "e", command: 'echo "[$1]"' }, ["x y"]);
  assert.equal(execFileSync(own.program, own.argv, { encoding: "utf8" }), "[x y]\n");
  assert.deepEqual(buildInvocation({ name: "s", file: "/bin/s" }, ["1"]), { program: "/bin/s", argv: ["1"] });
});

test("combineOutput and statusLine", () => {
  assert.equal(combineOutput("out\n", ""), "out");
  assert.equal(combineOutput("", "err\n"), "[stderr]\nerr");
  assert.equal(combineOutput("o", "e"), "o\n\n[stderr]\ne");
  assert.equal(statusLine(0, false, false, false, 1200), "ok in 1.2s");
  assert.equal(statusLine(2, false, false, false, 0), "exit 2 in 0.0s");
  assert.match(statusLine(1, true, true, false, 5000), /timed out/);
  assert.match(statusLine(1, true, false, true, 5000), /aborted/);
});
