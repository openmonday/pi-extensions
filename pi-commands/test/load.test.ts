import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCommands } from "../src/index.ts";

test("loadCommands merges global/project json and script dirs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-commands-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agent = join(root, "agent"), proj = join(root, "proj");
  await mkdir(join(agent, "commands"), { recursive: true });
  await mkdir(join(proj, ".pi", "commands"), { recursive: true });
  await writeFile(join(agent, "commands.json"), JSON.stringify({ commands: { a: "echo global", b: "echo b" } }));
  await writeFile(join(agent, "commands", "c.sh"), "#!/bin/sh\n# Script C\n# mode: insert\necho c\n", { mode: 0o755 });
  await writeFile(join(agent, "commands", "noexec.sh"), "echo\n", { mode: 0o644 });
  await writeFile(join(proj, ".pi", "commands.json"), JSON.stringify({ commands: { a: { command: "echo project", mode: "send" } } }));
  const { commands, errors } = loadCommands(proj, agent);
  assert.deepEqual(commands.map((c) => [c.name, c.scope, c.mode]), [["a", "project", "send"], ["b", "global", "show"], ["c", "global", "insert"]]);
  assert.equal(commands[2].description, "Script C");
  assert.match(errors.join("\n"), /noexec\.sh: not executable/);
});
