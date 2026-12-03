import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { SubagentManager } from "#src/manager";
import { resolveModel } from "#src/model";
import { CompletionNotifier } from "#src/notifier";
import type { SessionFactory } from "#src/subagent";
import { createGetResultTool, createSteerTool, createSubagentTool } from "#src/tools";

/** A fake child session whose prompt() resolves when `finish` is called. */
function fakeSession(answer = "done") {
  const listeners = new Set<(e: AgentSessionEvent) => void>();
  let finish!: () => void;
  let resolvePrompt: () => void = () => {};
  const messages: any[] = [];
  const session = {
    messages,
    model: { id: "m1" },
    subscribe: (fn: (e: AgentSessionEvent) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    prompt: vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvePrompt = resolve;
          finish = () => {
            messages.push({ role: "assistant", stopReason: "stop", content: [] });
            resolve();
          };
        }),
    ),
    abort: vi.fn(async () => {
      messages.push({ role: "assistant", stopReason: "aborted", content: [] });
      resolvePrompt();
    }),
    steer: vi.fn(async () => {}),
    getLastAssistantText: () => answer,
    hasExtensionHandlers: () => false,
    dispose: vi.fn(),
  };
  const emit = (e: any) => {
    for (const fn of listeners) fn(e);
  };
  return { session, finish: () => finish(), emit };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

function setup(answer?: string) {
  const fake = fakeSession(answer);
  const factory: SessionFactory = vi.fn(async () => fake.session as unknown as AgentSession);
  const finished: string[] = [];
  const manager = new SubagentManager(undefined, (a) => finished.push(a.id));
  const tool = createSubagentTool(manager, () => factory);
  const ctx = { model: { id: "parent" }, modelRegistry: { getAll: () => [], find: () => undefined } } as any;
  const call = (params: any, signal?: AbortSignal, onUpdate?: any) => tool.execute("t1", params, signal, onUpdate, ctx);
  return { fake, factory, manager, finished, call };
}

describe("subagent tool", () => {
  it("runs in the foreground and returns the answer", async () => {
    const { fake, call } = setup("the answer");
    const updates: unknown[] = [];
    const pending = call({ prompt: "p", description: "d" }, undefined, (u: unknown) => updates.push(u));
    await tick();
    fake.emit({ type: "tool_execution_start", toolName: "read" });
    fake.finish();
    const result = await pending;
    const text = (result.content[0] as any).text;
    expect(text).toContain("completed");
    expect(text).toContain("the answer");
    expect(text).toContain("1 tool uses");
    expect(updates.length).toBeGreaterThan(0);
  });

  it("aborts a foreground subagent when the tool signal aborts (Esc)", async () => {
    const { fake, call } = setup();
    const controller = new AbortController();
    const pending = call({ prompt: "p", description: "d" }, controller.signal);
    await tick();
    controller.abort();
    const result = await pending;
    expect(fake.session.abort).toHaveBeenCalled();
    expect((result.content[0] as any).text).toContain("aborted");
  });

  it("returns an id immediately in the background and can be resumed", async () => {
    const { fake, manager, finished, call } = setup();
    const result = await call({ prompt: "p", description: "d", run_in_background: true });
    const id = manager.list()[0].id;
    expect((result.content[0] as any).text).toContain(id);
    expect(manager.get(id)!.isRunning).toBe(true);

    const busy = await call({ prompt: "again", description: "d", resume: id });
    expect((busy.content[0] as any).text).toContain("still running");

    fake.finish();
    await manager.get(id)!.done;
    await tick();
    expect(finished).toEqual([id]);

    const pending = call({ prompt: "again", description: "d", resume: id });
    await tick();
    fake.finish();
    await pending;
    expect(fake.session.prompt).toHaveBeenLastCalledWith("again");
  });

  it("rejects an invalid thinking level and an unknown resume id", async () => {
    const { call } = setup();
    expect((await call({ prompt: "p", description: "d", thinking: "huge" })).content[0]).toMatchObject({
      text: expect.stringContaining("Invalid thinking level"),
    });
    expect((await call({ prompt: "p", description: "d", resume: "nope" })).content[0]).toMatchObject({
      text: expect.stringContaining("No subagent"),
    });
  });
});

describe("get_subagent_result / steer_subagent", () => {
  it("is non-blocking by default and waits only when asked", async () => {
    const { fake, manager, call } = setup("result!");
    await call({ prompt: "p", description: "d", run_in_background: true });
    const id = manager.list()[0].id;
    const get = createGetResultTool(manager);

    const status = await get.execute("t", { id }, undefined, undefined, {} as any);
    expect((status.content[0] as any).text).toContain("Still running");

    const timedOut = await get.execute("t", { id, wait: true, timeout_seconds: 0.01 }, undefined, undefined, {} as any);
    expect((timedOut.content[0] as any).text).toContain("Still running");

    const steer = createSteerTool(manager);
    await tick();
    await steer.execute("t", { id, message: "hurry" }, undefined, undefined, {} as any);
    expect(fake.session.steer).toHaveBeenCalledWith("hurry");

    const waiting = get.execute("t", { id, wait: true }, undefined, undefined, {} as any);
    fake.finish();
    expect(((await waiting).content[0] as any).text).toContain("result!");
    expect(manager.get(id)!.delivered).toBe(true);
  });
});

describe("CompletionNotifier", () => {
  const agent = (over: object = {}) => ({ id: "a", description: "d", background: true, delivered: false, isRunning: false, status: "completed", result: "r", toolUses: 0, startedAt: 0, completedAt: 1, ...over }) as any;

  it("sends follow-ups, holds them during a parent run, and skips pulled results", () => {
    const send = vi.fn();
    const n = new CompletionNotifier(send);
    n.onFinished(agent({ background: false }));
    expect(send).not.toHaveBeenCalled();

    n.parentStarted();
    const held = agent();
    const pulled = agent({ id: "b" });
    n.onFinished(held);
    n.onFinished(pulled);
    expect(send).not.toHaveBeenCalled();
    pulled.delivered = true;
    n.parentSettled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toEqual({ triggerTurn: true, deliverAs: "followUp" });
    expect(held.delivered).toBe(true);
  });
});

describe("resolveModel", () => {
  const models = [
    { provider: "anthropic", id: "claude-haiku-4-5", name: "Claude Haiku 4.5" },
    { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
  ] as any[];
  const registry = { getAll: () => models, find: (p: string, id: string) => models.find((m) => m.provider === p && m.id === id) };

  it("matches exactly and fuzzily, and lists models on failure", () => {
    expect(resolveModel("anthropic/claude-sonnet-4-5", registry)).toBe(models[1]);
    expect(resolveModel("haiku", registry)).toBe(models[0]);
    expect(resolveModel("gpt", registry)).toContain("anthropic/claude-haiku-4-5");
  });
});
