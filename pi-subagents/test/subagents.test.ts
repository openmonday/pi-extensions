import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createChildSession } from "#src/child-session";
import extension from "#src/index";
import { SubagentManager } from "#src/manager";
import { resolveModel } from "#src/model";
import { CompletionNotifier } from "#src/notifier";
import type { SessionFactory } from "#src/subagent";
import { createGetResultTool, createSteerTool, createSubagentTool } from "#src/tools";
import { renderSubagentNotification } from "#src/ui";

vi.mock("#src/child-session", { spy: true });

/** A fake child session whose prompt() resolves when `finish` is called. */
function fakeSession(answer = "done", thinkingLevel = "high") {
  const listeners = new Set<(e: AgentSessionEvent) => void>();
  let finish!: () => void;
  let resolvePrompt: () => void = () => {};
  const messages: any[] = [];
  const session = {
    messages,
    model: { id: "m1" },
    thinkingLevel,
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
  it("rejects wildcards before launching a child", async () => {
    const { call, factory } = setup();
    const result = await call({ prompt: "p", description: "d", tools: ["mcp__docs__*"] });
    expect(JSON.stringify(result)).toContain("wildcard");
    expect(factory).not.toHaveBeenCalled();
  });

  it("reasserts cancellation when preflight finishes and the agent starts", async () => {
    const { fake, call, manager, factory } = setup();
    fake.session.abort.mockImplementation(async () => {});
    const pending = call({ prompt: "p", description: "d" });
    await tick();
    manager.list()[0]!.abort();
    expect(vi.mocked(factory).mock.calls[0]![0].isCancelled?.()).toBe(true);
    const [, options] = fake.session.prompt.mock.calls[0] as any;
    options.preflightResult("started");
    fake.emit({ type: "agent_start" });
    fake.emit({ type: "turn_start" });
    expect(fake.session.abort).toHaveBeenCalledTimes(4);
    fake.finish();
    await pending;
  });

  it("retains unrelated steering and follow-ups without replaying input hooks", async () => {
    const { fake, call, manager } = setup();
    const pending = call({ prompt: "p", description: "d" });
    await tick();
    const prefix = '<room-update delivery="ours"';
    const user = (content: string) => ({ role: "user", content });
    const steering = [user("first"), user(`${prefix}>`), user("last")];
    const follow = [user("later")];
    const agent = {
      steeringMode: "one-at-a-time", followUpMode: "one-at-a-time",
      peekQueuedMessages: () => [...(steering.length ? steering : follow)],
      clearSteeringQueue: () => steering.splice(0),
      steer: (m: any) => steering.push(m), followUp: (m: any) => follow.push(m),
    };
    Object.assign(fake.session, { agent, getSteeringMessages: () => steering.map(m => m.content),
      clearQueue: () => { steering.length = follow.length = 0; } });
    expect(manager.list()[0]!.removeRoomSteers([prefix])).toBe(true);
    expect(steering).toEqual([user("first"), user("last")]);
    expect(follow).toEqual([user("later")]);
    expect(agent.steeringMode).toBe("one-at-a-time");
    fake.finish();
    await pending;
  });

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
    expect(result.details).toMatchObject({
      model: "m1",
      thinking: "high",
      result: "the answer",
    });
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
    expect(fake.session.prompt).toHaveBeenLastCalledWith("again", { expandPromptTemplates: false, preflightResult: expect.any(Function) });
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

describe("background lifecycle", () => {
  function harness() {
    const handlers = new Map<string, (event: any, ctx: any) => any>();
    const tools = new Map<string, any>();
    const sendMessage = vi.fn();
    const controller = new AbortController();
    const editor = { draft: "", focused: true, onEscape() {}, isShowingAutocomplete: () => false };
    const tui = { getFocusedComponent: () => editor.focused ? editor : null, hasOverlay: () => false, requestRender() {} };
    let widget: any;
    let input: any;
    let idle = false;
    let pendingMessages = false;
    const ctx = {
      hasUI: true,
      mode: "tui",
      signal: controller.signal,
      isIdle: () => idle,
      hasPendingMessages: () => pendingMessages,
      ui: {
        getEditorText: () => editor.draft,
        setWidget(_key: string, value: any) {
          widget?.dispose?.();
          widget = typeof value === "function" ? value(tui) : value;
        },
        onTerminalInput(fn: any) {
          input = fn;
          return () => { input = undefined; };
        },
      },
    };
    extension({
      on: (name: string, fn: any) => handlers.set(name, fn),
      registerTool: (tool: any) => tools.set(tool.name, tool),
      registerMessageRenderer() {}, getActiveTools: () => [], sendMessage,
    } as any);
    const emit = (type: string, fields = {}) => handlers.get(type)?.({ type, ...fields }, ctx);
    emit("session_start");
    emit("agent_start");
    return {
      controller, sendMessage, emit, editor, tui,
      lines: () => (Array.isArray(widget) ? widget : widget?.render(120) ?? []).join("\n"),
      key: (data: string) => input?.(data),
      setPending(value: boolean) {
        pendingMessages = value;
      },
      settle(aborted: boolean) {
        idle = true;
        return emit("agent_settled", { aborted });
      },
      async start(description: string) {
        const fake = fakeSession();
        vi.mocked(createChildSession).mockResolvedValueOnce(fake.session as unknown as AgentSession);
        const result = await tools.get("subagent").execute("t", { description, prompt: "p", run_in_background: true }, ctx.signal, undefined, ctx);
        return { ...fake, id: result.details.agentId };
      },
      startForeground(description: string, onUpdate?: any) {
        const fake = fakeSession("foreground answer");
        vi.mocked(createChildSession).mockResolvedValueOnce(fake.session as unknown as AgentSession);
        const pending = tools
          .get("subagent")
          .execute("t", { description, prompt: "p" }, ctx.signal, onUpdate, ctx);
        return { ...fake, pending };
      },
      get: (id: string, extra: Record<string, unknown> = {}, onUpdate?: any) =>
        tools.get("get_subagent_result").execute("g", { id, ...extra }, ctx.signal, onUpdate, ctx),
    };
  }

  it("shows completion immediately and batches unpulled reports at the next turn boundary", async () => {
    const h = harness();
    const a = await h.start("one");
    const b = await h.start("two");
    const pulled = await h.start("pulled");
    for (const child of [a, b, pulled]) child.finish();
    await tick();
    expect(h.lines()).toMatch(/✓.*one/);
    expect(h.sendMessage).not.toHaveBeenCalled();
    await h.get(pulled.id);
    expect(h.lines()).not.toContain("pulled");
    const previous = { type: "custom", customType: "other" };
    const boundary = h.emit("turn_end", { entries: [previous], outcome: "completed" });
    expect(boundary).toMatchObject({ continue: true, entries: [previous,
      { type: "custom_message", display: true, details: { id: a.id, status: "completed" } },
      { type: "custom_message", display: true, details: { id: b.id, status: "completed" } },
    ] });
    expect(h.lines()).toBe("");
    expect(h.emit("turn_end", { entries: [], outcome: "completed" })).toBeUndefined();
    await h.settle(false);
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it("interrupts running children immediately, preserving finished work without restarting the parent", async () => {
    const h = harness();
    const done = await h.start("done");
    const child = await h.start("busy");
    const other = await h.start("busy too");
    done.finish();
    await tick();
    h.controller.abort();
    expect(child.session.abort).toHaveBeenCalledTimes(1);
    expect(other.session.abort).toHaveBeenCalledTimes(1);
    expect(done.session.abort).not.toHaveBeenCalled();
    await h.settle(true);
    await tick();
    expect(h.sendMessage.mock.calls.map(([m, opts]) => [m.details.status, opts.triggerTurn])).toEqual([
      ["completed", false], ["stopped", false], ["stopped", false],
    ]);
    expect(child.session.abort).toHaveBeenCalledTimes(1);
    expect(h.lines()).toBe("");
  });

  it("handles aborted settlement without a live signal and ignores late callbacks after shutdown", async () => {
    const h = harness();
    const child = await h.start("busy");
    await h.settle(true);
    await tick();
    expect(child.session.abort).toHaveBeenCalledTimes(1);
    expect(h.sendMessage.mock.calls[0][1].triggerTurn).toBe(false);
    const next = await h.start("closing");
    await h.emit("session_shutdown");
    await tick();
    expect(next.session.dispose).toHaveBeenCalled();
    expect(h.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("only claims an idle interrupt at the prompt, not autocomplete or overlays", async () => {
    const h = harness();
    const child = await h.start("busy");
    expect(h.key("\x1b")).toBeUndefined();
    await h.settle(false);
    h.editor.focused = false;
    expect(h.key("\x1b")).toBeUndefined();
    h.editor.focused = true;
    for (const draft of ["unsent", "  "]) {
      h.editor.draft = draft;
      expect(h.key("\x1b")).toBeUndefined();
    }
    h.editor.draft = "";
    h.editor.isShowingAutocomplete = () => true;
    expect(h.key("\x1b")).toBeUndefined();
    h.editor.isShowingAutocomplete = () => false;
    h.tui.hasOverlay = () => true;
    expect(h.key("\x1b")).toBeUndefined();
    h.tui.hasOverlay = () => false;
    expect(h.key("x")).toBeUndefined();
    expect(child.session.abort).not.toHaveBeenCalled();
    expect(h.key("\x1b")).toEqual({ consume: true });
    await tick();
    expect(child.session.abort).toHaveBeenCalledTimes(1);
    expect(h.sendMessage.mock.calls[0][1].triggerTurn).toBe(false);
    expect(h.key("\x1b")).toBeUndefined();
  });

  it("yields on steering while a follow-up is already queued", async () => {
    const h = harness();
    const fg = h.startForeground("queued follow-up");
    await tick();
    h.setPending(true);
    h.emit("input", { text: "change direction", source: "interactive", streamingBehavior: "steer" });
    expect((await fg.pending).details.status).toBe("background");
    fg.finish();
    await h.emit("session_shutdown");
  });

  it("moves a foreground subagent to background when the user sends a steering message", async () => {
    const h = harness();
    const fg = h.startForeground("explore repo");
    await tick();
    fg.emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "src/index.ts" } });
    fg.emit({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", isError: false });
    fg.emit({ type: "tool_execution_start", toolCallId: "c2", toolName: "bash", args: { command: "npm test" } });

    // Simulate Pi queueing a user steer message after input handlers run.
    h.emit("input", { text: "子代理怎么还没有做完", source: "interactive", streamingBehavior: "steer" });
    h.setPending(true);

    const result = await fg.pending;
    expect(fg.session.abort).not.toHaveBeenCalled();
    expect(result.details).toMatchObject({
      status: "background",
      backgroundReason: "user_message",
      activity: "bash",
      activityTarget: "npm test",
      toolUses: 2,
    });
    expect(result.details.recentTools).toHaveLength(2);
    const body = result.content[0].text;
    expect(body).toContain("Moved to the background");
    expect(body).toContain("Bash npm test");
    expect(body).toContain("Read src/index.ts");

    // Promoted child is now visible in the background widget and notifies upon completion.
    expect(h.lines()).toContain("explore repo");
    expect(h.lines()).toContain("Bash npm test");

    await h.settle(false);
    expect(h.lines()).toContain("esc to stop");
    fg.finish();
    await tick();
    expect(h.sendMessage).toHaveBeenCalledTimes(1);
    expect(h.sendMessage.mock.calls[0][0].content).toContain("foreground answer");
    expect(h.sendMessage.mock.calls[0][1]).toEqual({ triggerTurn: true, deliverAs: "followUp" });
    await h.emit("session_shutdown");
  });

  it("yields get_subagent_result(wait: true) on steer and streams progress updates", async () => {
    const h = harness();
    const bg = await h.start("slow job");
    const updates: any[] = [];
    const waiting = h.get(bg.id, { wait: true, timeout_seconds: 60 }, (u: any) => updates.push(u));
    await tick();
    bg.emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "sleep 30" } });
    expect(updates.some((u) => u.details?.activityTarget === "sleep 30")).toBe(true);

    h.emit("input", { text: "还在跑吗", source: "interactive", streamingBehavior: "steer" });
    h.setPending(true);

    const result = await waiting;
    expect(result.content[0].text).toContain("Moved to the background");
    expect(result.content[0].text).toContain("Bash sleep 30");
    expect(result.details.status).toBe("running");

    // Still delivers notification when finished later.
    await h.settle(false);
    bg.finish();
    await tick();
    expect(h.sendMessage).toHaveBeenCalledTimes(1);
    await h.emit("session_shutdown");
  });

  it("does not detach foreground waits for followUp or inputs handled by another extension", async () => {
    const h = harness();
    const fg = h.startForeground("keep waiting");
    await tick();

    // Alt+Enter followUp should not detach.
    h.emit("input", { text: "later", source: "interactive", streamingBehavior: "followUp" });
    h.setPending(true);
    await new Promise((r) => setTimeout(r, 25));

    // A steer consumed by another extension (e.g. pi-btw) never sets pending messages.
    h.setPending(false);
    h.emit("input", { text: "/btw quick question", source: "interactive", streamingBehavior: "steer" });
    await new Promise((r) => setTimeout(r, 25));

    let settled = false;
    void fg.pending.then(() => {
      settled = true;
    });
    await tick();
    expect(settled).toBe(false);

    fg.finish();
    const result = await fg.pending;
    expect(result.details.status).toBe("completed");
    await h.emit("session_shutdown");
  });
});

describe("notification renderer", () => {
  it("aligns with outputPad and wraps expanded previews", () => {
    const idTheme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t } as any;
    const msg = {
      role: "custom" as const,
      customType: "subagent-notification",
      content: "done",
      display: true,
      timestamp: 0,
      details: {
        line: "",
        id: "abc12345",
        agentId: "abc12345",
        description: "audit api",
        status: "completed" as const,
        model: "gemini-4-hydrogen",
        thinking: "high",
        toolUses: 3,
        durationMs: 12_000,
        result: "Line one\nLine two",
        resultPreview: "Line one\nLine two",
      },
    };
    const collapsed = renderSubagentNotification(
      msg,
      { expanded: false, outputPad: 1, keyText: () => "ctrl+o", keyHint: () => "ctrl+o" },
      idTheme,
    )!.render(100);
    expect(collapsed[0]).toBe(" ✓ Subagent audit api · gemini-4-hydrogen · high · abc12345");
    expect(collapsed[1]).toBe(" └ Done · 3 tool uses · 12s · ctrl+o to expand");

    const expanded = renderSubagentNotification(
      msg,
      { expanded: true, outputPad: 1, keyText: () => "ctrl+o", keyHint: () => "ctrl+o" },
      idTheme,
    )!.render(100);
    expect(expanded.join("\n")).toContain("Line one");
    expect(expanded.join("\n")).toContain("Line two");
  });
});

describe("CompletionNotifier", () => {
  const agent = (over: object = {}) => ({
    id: "a", description: "d", background: true, delivered: false, isRunning: false,
    status: "completed", result: "r", toolUses: 0, startedAt: 0, completedAt: 1,
    markDelivered() { this.delivered = true; },
    ...over,
  }) as any;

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
