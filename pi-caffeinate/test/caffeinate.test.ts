import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createCaffeinateController, isDisabled, type CaffeinateProcess, type SpawnFn } from "../src/caffeinate.ts";
import { registerCaffeinate } from "../src/index.ts";

class FakeProcess extends EventEmitter implements CaffeinateProcess {
  killedWith: Array<NodeJS.Signals | number | undefined> = [];
  unreffed = false;

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedWith.push(signal);
    return true;
  }

  unref(): void {
    this.unreffed = true;
  }
}

function createFakeSpawner() {
  const calls: Array<{ command: string; args: readonly string[]; options: unknown; proc: FakeProcess }> = [];
  const spawn: SpawnFn = (command, args, options) => {
    const proc = new FakeProcess();
    calls.push({ command, args, options, proc });
    return proc;
  };
  return { spawn, calls };
}

test("isDisabled parses truthy values only", () => {
  assert.equal(isDisabled("1"), true);
  assert.equal(isDisabled("TRUE"), true);
  assert.equal(isDisabled(" yes "), true);
  assert.equal(isDisabled("on"), true);
  assert.equal(isDisabled("0"), false);
  assert.equal(isDisabled("false"), false);
  assert.equal(isDisabled(""), false);
  assert.equal(isDisabled(undefined), false);
});

test("acquire spawns caffeinate -i -w <pid> on darwin and is idempotent", () => {
  const { spawn, calls } = createFakeSpawner();
  const ctrl = createCaffeinateController({ platform: "darwin", pid: 4242, spawn });

  assert.equal(ctrl.isSupported(), true);
  assert.equal(ctrl.isEnabled(), true);
  assert.equal(ctrl.isActive(), false);

  assert.equal(ctrl.acquire(), true);
  assert.equal(ctrl.isActive(), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "/usr/bin/caffeinate");
  assert.deepEqual(calls[0].args, ["-i", "-w", "4242"]);
  assert.equal(calls[0].proc.unreffed, true);

  // Repeated acquire during retries/follow-ups does not spawn a second process.
  assert.equal(ctrl.acquire(), false);
  assert.equal(calls.length, 1);

  assert.equal(ctrl.release(), true);
  assert.equal(ctrl.isActive(), false);
  assert.deepEqual(calls[0].proc.killedWith, ["SIGTERM"]);

  // Repeated release is a safe no-op.
  assert.equal(ctrl.release(), false);
});

test("non-darwin platforms gracefully no-op", () => {
  const { spawn, calls } = createFakeSpawner();
  const ctrl = createCaffeinateController({ platform: "linux", pid: 100, spawn });

  assert.equal(ctrl.isSupported(), false);
  assert.equal(ctrl.acquire(), false);
  assert.equal(ctrl.isActive(), false);
  assert.equal(calls.length, 0);
});

test("disabled controller does not spawn until enabled, and disabling releases active lock", () => {
  const { spawn, calls } = createFakeSpawner();
  const ctrl = createCaffeinateController({ platform: "darwin", pid: 99, disabled: true, spawn });

  assert.equal(ctrl.isEnabled(), false);
  assert.equal(ctrl.acquire(), false);
  assert.equal(calls.length, 0);

  // Enabling while a run is already active immediately acquires.
  ctrl.setEnabled(true);
  assert.equal(ctrl.isActive(), true);
  assert.equal(calls.length, 1);

  // Disabling immediately terminates the active child.
  ctrl.setEnabled(false);
  assert.equal(ctrl.isActive(), false);
  assert.deepEqual(calls[0].proc.killedWith, ["SIGTERM"]);
});

test("child error, unexpected exit, and synchronous spawn failure record lastError cleanly", () => {
  const { spawn, calls } = createFakeSpawner();
  const ctrl = createCaffeinateController({ platform: "darwin", pid: 123, spawn });

  ctrl.acquire();
  assert.equal(ctrl.isActive(), true);
  calls[0].proc.emit("error", new Error("ENOENT"));
  assert.equal(ctrl.isActive(), false);
  assert.equal(ctrl.getLastError(), "ENOENT");

  ctrl.acquire();
  assert.equal(calls.length, 2);
  assert.equal(ctrl.isActive(), true);
  assert.equal(ctrl.getLastError(), undefined);
  calls[1].proc.emit("exit", 1, null);
  assert.equal(ctrl.isActive(), false);
  assert.equal(ctrl.getLastError(), "exited with code 1");

  const failingCtrl = createCaffeinateController({
    platform: "darwin",
    pid: 123,
    spawn: () => {
      throw new Error("spawn EACCES");
    },
  });
  assert.equal(failingCtrl.acquire(), false);
  assert.equal(failingCtrl.isActive(), false);
  assert.equal(failingCtrl.getLastError(), "spawn EACCES");
});

test("registerCaffeinate wires lifecycle events and /caffeinate command", async () => {
  const { spawn, calls } = createFakeSpawner();
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  let commandHandler: ((args: string, ctx: { ui: { notify: (msg: string, level: string) => void } }) => Promise<void>) | undefined;

  const mockPi = {
    on(event: string, fn: (...args: unknown[]) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand(name: string, def: { handler: typeof commandHandler }) {
      assert.equal(name, "caffeinate");
      commandHandler = def.handler;
    },
  } as unknown as ExtensionAPI;

  registerCaffeinate(mockPi, { platform: "darwin", pid: 777, disabled: false, spawn });

  const emit = async (event: string) => {
    for (const fn of handlers.get(event) ?? []) await fn({}, {});
  };

  await emit("agent_start");
  assert.equal(calls.length, 1);

  await emit("agent_settled");
  assert.deepEqual(calls[0].proc.killedWith, ["SIGTERM"]);

  await emit("agent_start");
  assert.equal(calls.length, 2);
  await emit("session_shutdown");
  assert.deepEqual(calls[1].proc.killedWith, ["SIGTERM"]);

  const notes: string[] = [];
  const ctx = { ui: { notify: (msg: string) => { notes.push(msg); } } };
  assert.ok(commandHandler);

  await commandHandler("status", ctx);
  assert.match(notes.at(-1) ?? "", /enabled, idle/);

  await commandHandler("off", ctx);
  await emit("agent_start");
  assert.equal(calls.length, 2);

  await commandHandler("", ctx);
  assert.equal(calls.length, 3);
  await emit("agent_settled");
  assert.deepEqual(calls[2].proc.killedWith, ["SIGTERM"]);
});
