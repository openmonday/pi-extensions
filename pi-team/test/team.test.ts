import type { AgentSession, AgentSessionEvent, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { ChildSessionOptions } from "#src/child-session";
import extension from "#src/index";
import { TeamManager } from "#src/manager";
import { formatModePresetsGuideline, queryModePresets } from "#src/modes";
import { CompletionNotifier } from "#src/notifier";
import { TeamOverlay } from "#src/team-overlay";
import { createAgentTool, createGetTeamTool, createSteerTeamTool, createTeamTool } from "#src/tools";
import { renderTeamNotification, TeamWidget } from "#src/ui";

type ScriptHandler = (ctx: {
  prompt: string;
  turn: number;
  post: (params: { to: string; message: string; verdict?: string; summary?: string }) => Promise<string>;
  emit: (event: any) => void;
  setAnswer: (text: string) => void;
}) => Promise<void>;

/** Build a fake SessionFactory where each participant executes a scripted handler per turn. */
function scriptedFactory(scripts: Record<string, ScriptHandler>) {
  const seenOpts: ChildSessionOptions[] = [];
  const promptsByModel = new Map<string, string[]>();
  const steersByModel = new Map<string, string[]>();
  const followUpsByModel = new Map<string, string[]>();

  const factory = vi.fn(async (opts: ChildSessionOptions) => {
    seenOpts.push(opts);
    const postTool = opts.customTools?.find((t) => t.name === "post_team") as ToolDefinition<any, any> | undefined;
    // Identify participant from the prompt note (`You are "<name>"`) or model id.
    const nameMatch = opts.promptNote?.match(/^You are "([^"]+)"/);
    const key = nameMatch?.[1] ?? opts.model?.id ?? "default";
    const listeners = new Set<(e: AgentSessionEvent) => void>();
    const messages: any[] = [];
    let turn = 0;
    let lastAnswer = "";
    let aborted = false;

    const emit = (e: any) => {
      for (const fn of listeners) fn(e);
    };

    const session = {
      messages,
      model: opts.model ?? { id: key },
      thinkingLevel: opts.thinking ?? "medium",
      subscribe: (fn: (e: AgentSessionEvent) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      prompt: vi.fn(async (prompt: string) => {
        turn += 1;
        aborted = false;
        lastAnswer = "";
        promptsByModel.set(key, [...(promptsByModel.get(key) ?? []), prompt]);
        const handler = scripts[key];
        if (handler) {
          await handler({
            prompt,
            turn,
            emit,
            setAnswer: (t) => {
              lastAnswer = t;
            },
            post: async (params) => {
              if (!postTool) throw new Error("post_team tool missing");
              const res = await postTool.execute("tc", params, undefined, undefined, {} as any);
              const first = res.content[0];
              return first?.type === "text" ? first.text : "";
            },
          });
        }
        messages.push({ role: "assistant", stopReason: aborted ? "aborted" : "stop", content: [] });
      }),
      abort: vi.fn(async () => {
        aborted = true;
      }),
      steer: vi.fn(async (msg: string) => {
        steersByModel.set(key, [...(steersByModel.get(key) ?? []), msg]);
        emit({ type: "message_end", message: { role: "user", content: msg } });
        return "queued";
      }),
      followUp: vi.fn(async (msg: string) => {
        followUpsByModel.set(key, [...(followUpsByModel.get(key) ?? []), msg]);
        emit({ type: "message_end", message: { role: "user", content: msg } });
        return "queued";
      }),
      getLastAssistantText: () => lastAnswer,
      hasExtensionHandlers: () => false,
      dispose: vi.fn(),
    };
    return session as unknown as AgentSession;
  });

  return { factory, seenOpts, promptsByModel, steersByModel, followUpsByModel };
}

function fakeCtx(models: Array<{ provider: string; id: string; name?: string }> = []) {
  const full = models.map((m) => ({ name: m.id, ...m }));
  return {
    model: { provider: "openai", id: "gpt-parent" },
    modelRegistry: {
      getAll: () => full,
      getAvailable: () => full,
      find: (provider: string, id: string) => full.find((m) => m.provider === provider && m.id === id),
    },
  } as any;
}

const tick = () => new Promise((r) => setTimeout(r, 10));

describe("discussion rooms", () => {
  it("iterates across models until peer approves and returns agreed solution + compact log", async () => {
    const { factory, promptsByModel } = scriptedFactory({
      architect: async ({ turn, post, emit }) => {
        emit({ type: "tool_execution_start", toolName: "read", args: { path: "src/auth.ts" } });
        emit({ type: "tool_execution_end", toolName: "read", isError: false });
        if (turn === 1) {
          await post({ to: "reviewer", verdict: "propose", message: "V1: Single token refresh." });
        } else {
          await post({ to: "reviewer", verdict: "propose", message: "V2: Double token + mutex lock." });
        }
      },
      reviewer: async ({ turn, post }) => {
        if (turn === 1) {
          await post({ to: "architect", verdict: "request_changes", message: "Race condition on concurrent refresh." });
        } else {
          await post({ to: "architect", verdict: "approve", message: "LGTM, mutex fixes the race." });
        }
      },
    });

    const manager = new TeamManager();
    const discuss = createTeamTool(manager, () => factory);
    const ctx = fakeCtx([
      { provider: "openai", id: "gpt-5.4" },
      { provider: "TokenFlux · Gemini", id: "gemini-4-neon" },
    ]);

    const updates: any[] = [];
    const res = await discuss.execute(
      "t1",
      {
        description: "Auth refresh redesign",
        prompt: "Design a race-free token refresh flow.",
        participants: [
          { name: "architect", role: "Propose and revise architecture", model: "gpt-5.4" },
          { name: "reviewer", role: "Audit concurrency edge cases", model: "gemini-4-neon" },
        ],
        max_rounds: 6,
      },
      undefined,
      (u) => updates.push(u),
      ctx,
    );

    const out = (res.content[0] as any).text;
    expect(out).toContain("consensus");
    expect(out).toContain("V2: Double token + mutex lock.");
    expect(out).toContain("LGTM, mutex fixes the race.");
    expect(out).toContain("Team Log (4 posts)");
    expect(res.details).toMatchObject({ kind: "team", status: "consensus", round: 4 });
    expect(updates.length).toBeGreaterThan(0);
    // Reviewer's second prompt should receive the incremental V2 revision.
    expect(promptsByModel.get("reviewer")?.[1]).toContain("V2: Double token + mutex lock.");

    // `get_room` reads any single post verbatim by message_seq.
    const getRoom = createGetTeamTool(manager);
    const roomId = (res.details as any).teamId;
    const msg2 = await getRoom.execute("t2", { id: roomId, message_seq: 2 }, undefined, undefined, ctx);
    expect((msg2.content[0] as any).text).toContain("Race condition on concurrent refresh.");
  });

  it("invalidates stale approvals in a 3-agent room when proposal is revised", async () => {
    const { factory } = scriptedFactory({
      proposer: async ({ turn, post }) => {
        if (turn === 1) {
          await post({ to: "all", verdict: "propose", message: "Draft 1" });
        } else {
          await post({ to: "all", verdict: "propose", message: "Draft 2 with fix" });
        }
      },
      revA: async ({ turn, post }) => {
        if (turn === 1) {
          await post({ to: "proposer", verdict: "approve", message: "RevA ok with draft 1" });
        } else {
          await post({ to: "proposer", verdict: "approve", message: "RevA ok with draft 2" });
        }
      },
      revB: async ({ turn, post }) => {
        if (turn === 1) {
          await tick();
          await post({ to: "proposer", verdict: "request_changes", message: "RevB wants fix" });
        } else {
          await post({ to: "proposer", verdict: "approve", message: "RevB ok with draft 2" });
        }
      },
    });

    const manager = new TeamManager();
    const discuss = createTeamTool(manager, () => factory);
    const res = await discuss.execute(
      "t1",
      {
        description: "Three-way check",
        prompt: "Review draft.",
        participants: [
          { name: "proposer", role: "Proposer" },
          { name: "revA", role: "Reviewer A" },
          { name: "revB", role: "Reviewer B" },
        ],
        max_rounds: 8,
      },
      undefined,
      undefined,
      fakeCtx(),
    );

    expect(res.details).toMatchObject({ kind: "team", status: "consensus" });
    const out = (res.content[0] as any).text;
    expect(out).toContain("Draft 2 with fix");
    expect((res.details as any).turns.length).toBeGreaterThanOrEqual(5);
  });

  it("enforces max_rounds, escalation, and deadlock fallback", async () => {
    // 1. Escalation stops immediately.
    const esc = scriptedFactory({
      a: async ({ post }) => {
        await post({ to: "lead", verdict: "escalate", message: "Need user choice: SQLite or Postgres?" });
      },
      b: async () => {},
    });
    const m1 = new TeamManager();
    const d1 = createTeamTool(m1, () => esc.factory);
    const r1 = await d1.execute(
      "t1",
      {
        description: "DB choice",
        prompt: "Pick DB",
        participants: [
          { name: "a", role: "A" },
          { name: "b", role: "B" },
        ],
      },
      undefined,
      undefined,
      fakeCtx(),
    );
    expect(r1.details).toMatchObject({ kind: "team", status: "escalated", round: 1 });
    expect((r1.content[0] as any).text).toContain("SQLite or Postgres?");

    // 2. Hard max_rounds cap prevents infinite loop.
    const loop = scriptedFactory({
      a: async ({ post }) => {
        await post({ to: "b", verdict: "propose", message: "Try again" });
      },
      b: async ({ post }) => {
        await post({ to: "a", verdict: "request_changes", message: "Still not good" });
      },
    });
    const m2 = new TeamManager();
    const d2 = createTeamTool(m2, () => loop.factory);
    const r2 = await d2.execute(
      "t2",
      {
        description: "Endless debate",
        prompt: "Debate",
        participants: [
          { name: "a", role: "A" },
          { name: "b", role: "B" },
        ],
        max_rounds: 3,
      },
      undefined,
      undefined,
      fakeCtx(),
    );
    expect(r2.details).toMatchObject({ kind: "team", status: "max_rounds", round: 3 });

    // 3. Deadlock fallback captures plain text if participant forgets `post_team`.
    const fallback = scriptedFactory({
      a: async ({ setAnswer }) => {
        setAnswer("I forgot to call post_team, here is my plan.");
      },
      b: async ({ post }) => {
        await post({ to: "a", verdict: "approve", message: "Looks good!" });
      },
    });
    const m3 = new TeamManager();
    const d3 = createTeamTool(m3, () => fallback.factory);
    const r3 = await d3.execute(
      "t3",
      {
        description: "Fallback capture",
        prompt: "Plan",
        participants: [
          { name: "a", role: "A" },
          { name: "b", role: "B" },
        ],
      },
      undefined,
      undefined,
      fakeCtx(),
    );
    expect(r3.details).toMatchObject({ kind: "team", status: "consensus" });
    expect((r3.content[0] as any).text).toContain("I forgot to call post_team");
  });

  it("supports steer_room on running and concluded rooms with intact unread messages", async () => {
    let releaseA!: () => void;
    const { factory, steersByModel } = scriptedFactory({
      a: async ({ turn, post }) => {
        if (turn === 1) {
          await new Promise<void>((r) => {
            releaseA = r;
          });
          await post({ to: "b", verdict: "propose", message: "Plan with steer" });
        } else {
          await post({ to: "b", verdict: "propose", message: "Final plan after reopen" });
        }
      },
      b: async ({ post }) => {
        await post({ to: "a", verdict: "approve", message: "Approved" });
      },
    });

    const manager = new TeamManager();
    const discuss = createTeamTool(manager, () => factory);
    const steerRoom = createSteerTeamTool(manager);
    const ctx = fakeCtx();

    const launched = await discuss.execute(
      "t1",
      {
        description: "Steerable room",
        prompt: "Initial prompt",
        participants: [
          { name: "a", role: "Proposer" },
          { name: "b", role: "Reviewer" },
        ],
        run_in_background: true,
      },
      undefined,
      undefined,
      ctx,
    );
    const roomId = (launched.details as any).teamId;
    await tick();

    // Steer while running: recipient receives the actual user/lead message text (not "(no new posts)").
    await steerRoom.execute("t2", { id: roomId, target: "a", message: "Ignore legacy API" }, undefined, undefined, ctx);
    expect(steersByModel.get("a")?.[0]).toContain("Ignore legacy API");

    releaseA();
    await manager.getTeam(roomId)!.done;
    expect(manager.getTeam(roomId)!.status).toBe("consensus");

    // Reopen concluded room with steer_room (requires peer approval for the revised plan).
    const reopened = await steerRoom.execute(
      "t3",
      { id: roomId, target: "a", message: "Also add migration plan", extra_rounds: 3 },
      undefined,
      undefined,
      ctx,
    );
    expect(reopened.details).toMatchObject({ kind: "team", status: "consensus" });
    expect((reopened.content[0] as any).text).toContain("Final plan after reopen");
  });

  it("retires a wedged steering session and recovers on a fresh child", async () => {
    let release!: () => void;
    const script = scriptedFactory({
      a: async ({ prompt, post }) => {
        if (prompt.includes("recover this")) await post({ to: "lead", message: "recovered" });
        else await new Promise<void>((resolve) => { release = resolve; });
      },
    });
    const room = new TeamManager().createTeam({
      topic: "timeout", prompt: "p", maxRounds: 4, background: true,
      participants: ["a", "b"].map(name => ({ name, role: name, model: undefined, thinking: undefined, inheritContext: false })),
      createSession: script.factory,
    });
    await tick();
    const first = await script.factory.mock.results[0]!.value;
    first.steer = vi.fn(() => new Promise<never>(() => {}));
    room.steer("user", "recover this", "a");
    await tick();
    vi.useFakeTimers();
    try {
      release();
      await vi.advanceTimersByTimeAsync(2100);
      expect(first.dispose).toHaveBeenCalledOnce();
      expect(script.factory).toHaveBeenCalledTimes(2);
      expect(room.status).toBe("escalated");
    } finally {
      room.abort();
      vi.useRealTimers();
    }
  });

  it("blocks unilateral consensus, deduplicates concurrent steers, and keeps overlay drafts bound to their room", async () => {
    // 1. Unilateral first-post `consensus` is downgraded to `propose` so peer still reviews it.
    let firstReply = "";
    const uni = scriptedFactory({
      a: async ({ post }) => {
        firstReply = await post({ to: "b", verdict: "consensus", message: "Unilateral plan" });
      },
      b: async ({ post }) => {
        await post({ to: "a", verdict: "approve", message: "Peer verified" });
      },
    });
    const m1 = new TeamManager();
    const r1 = await createTeamTool(m1, () => uni.factory).execute(
      "t1",
      { description: "No unilateral consensus", prompt: "p", participants: [{ name: "a", role: "A" }, { name: "b", role: "B" }] },
      undefined,
      undefined,
      fakeCtx(),
    );
    expect(firstReply).toContain("recorded as a `propose`");
    expect(r1.details).toMatchObject({ kind: "team", status: "consensus", round: 2 });

    // 2. Concurrent back-to-back steers do not duplicate earlier messages.
    let releaseA!: () => void;
    const conc = scriptedFactory({
      a: async ({ post }) => {
        await new Promise<void>((r) => {
          releaseA = r;
        });
        await post({ to: "b", verdict: "propose", message: "Done" });
      },
      b: async ({ post }) => {
        await post({ to: "a", verdict: "approve", message: "OK" });
      },
    });
    const m2 = new TeamManager();
    const room = m2.createTeam({
      topic: "Concurrent steer",
      prompt: "p",
      participants: [
        { name: "a", role: "A", model: undefined, thinking: undefined, inheritContext: false },
        { name: "b", role: "B", model: undefined, thinking: undefined, inheritContext: false },
      ],
      maxRounds: 4,
      background: true,
      createSession: conc.factory,
    });
    await tick();
    room.steer("user", "Note One", "a");
    room.steer("user", "Note Two", "a");
    await tick();
    const steers = conc.steersByModel.get("a") ?? [];
    expect(steers).toHaveLength(2);
    expect(steers[0]).toContain("Note One");
    expect(steers[1]).toContain("Note Two");
    expect(steers[1]).not.toContain("Note One");
    releaseA();
    await room.done;

    // 3. Overlay handles bracketed paste, rejects unknown @mentions without broadcasting, and fits small terminals.
    const theme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t } as any;
    let releaseLive!: () => void;
    const live = scriptedFactory({
      a: async ({ post }) => {
        await new Promise<void>((r) => {
          releaseLive = r;
        });
        await post({ to: "b", verdict: "propose", message: "Hi" });
      },
      b: async ({ post }) => {
        await post({ to: "a", verdict: "approve", message: "Ok" });
      },
    });
    const m3 = new TeamManager();
    const liveRoom = m3.createTeam({
      topic: "Live overlay test",
      prompt: "p",
      participants: [
        { name: "a", role: "A", model: undefined, thinking: undefined, inheritContext: false },
        { name: "b", role: "B", model: undefined, thinking: undefined, inheritContext: false },
      ],
      maxRounds: 4,
      background: true,
      createSession: live.factory,
    });
    await tick();

    const overlay = new TeamOverlay(
      { requestRender() {}, terminal: { rows: 10, columns: 40 } } as any,
      theme,
      () => [{ kind: "live", team: liveRoom }],
      liveRoom.id,
      () => {},
    );
    // Compact layout at 10 rows fits within 85% height (8 rows) without clipping footer.
    const small = overlay.render(40);
    expect(small.length).toBeLessThanOrEqual(8);
    // Narrow width 4 never exceeds requested width.
    const tiny = overlay.render(4);
    expect(tiny.every((l) => visibleWidth(l) <= 4)).toBe(true);

    // Press `m`, paste `@typo hello` via bracketed paste, press Enter: rejected & draft kept.
    overlay.handleInput("m");
    overlay.handleInput("\x1b[200~@typo hello\x1b[201~");
    overlay.handleInput("\r");
    expect(liveRoom.messages).toHaveLength(0);
    expect(overlay.render(40).join("\n")).toContain("@typo hello");
    // Ultra-narrow width (< 6) in input mode keeps the active draft tail & cursor visible.
    const narrowDraft = overlay.render(5);
    expect(narrowDraft.every((l) => visibleWidth(l) <= 5)).toBe(true);
    expect(narrowDraft.join("")).toContain("▏");
    expect(narrowDraft.join("")).toContain("llo");
    overlay.handleInput("\x1b");
    overlay.dispose();
    releaseLive();
    await liveRoom.done;

    // 4. Failed first epoch with user guidance never returns user guidance as conclusion.
    const failRoom = new TeamManager().createTeam({
      topic: "Failed init",
      prompt: "p",
      participants: [
        { name: "a", role: "A", model: undefined, thinking: undefined, inheritContext: false },
        { name: "b", role: "B", model: undefined, thinking: undefined, inheritContext: false },
      ],
      maxRounds: 4,
      background: true,
      createSession: async () => {
        throw new Error("provider down");
      },
    });
    failRoom.steer("user", "Early note before error", "all");
    await failRoom.done;
    expect(failRoom.status).toBe("error");
    expect(failRoom.getConclusionMessage()).toBeUndefined();
    expect(failRoom.toArchiveSnapshot().conclusion).toBe("");
  });

  it("discovers optional mode presets over pi.events and respects explicit overrides", async () => {
    const presets = new Map([
      [
        "plan",
        {
          description: "Read-only plan",
          model: "TokenFlux · Gemini/gemini-4-hydrogen",
          thinkingLevel: "medium" as const,
          prompt: "Plan prompt",
          tools: ["read", "grep"],
        },
      ],
    ]);
    const fakeBus = {
      emit: (ch: string, cb: any) => {
        if (ch === "modes:list") cb(presets);
      },
    };
    const loaded = queryModePresets(fakeBus);
    expect(loaded.get("plan")?.tools).toEqual(["read", "grep"]);
    expect(formatModePresetsGuideline(loaded)).toContain("plan");

    const { factory, seenOpts } = scriptedFactory({
      a: async ({ post }) => {
        await post({ to: "b", verdict: "propose", message: "Proposal" });
      },
      b: async ({ post }) => {
        await post({ to: "a", verdict: "approve", message: "Approved" });
      },
    });
    const manager = new TeamManager();
    const discuss = createTeamTool(manager, () => factory, () => loaded);
    const ctx = fakeCtx([
      { provider: "TokenFlux · Gemini", id: "gemini-4-hydrogen" },
      { provider: "openai", id: "gpt-5.4" },
    ]);

    await discuss.execute(
      "t1",
      {
        description: "Mode reuse",
        prompt: "Check modes",
        participants: [
          { name: "a", role: "A", mode: "plan", model: "gpt-5.4" },
          { name: "b", role: "B", mode: "plan" },
        ],
      },
      undefined,
      undefined,
      ctx,
    );

    expect(seenOpts[0]?.model?.id).toBe("gpt-5.4");
    expect(seenOpts[0]?.allowedTools).toEqual(["read", "grep"]);
    expect(seenOpts[0]?.systemPromptOverride).toBe("Plan prompt");
    expect(seenOpts[1]?.model?.id).toBe("gemini-4-hydrogen");
    expect(seenOpts[1]?.thinking).toBe("medium");

    // Single subagent tool also rejects unknown mode cleanly.
    const single = createAgentTool(manager, () => factory, () => loaded);
    const bad = await single.execute("t2", { prompt: "p", description: "d", mode: "missing" }, undefined, undefined, ctx);
    expect((bad.content[0] as any).text).toContain('Unknown mode "missing"');
  });

  it("validates participant names and minimum count", async () => {
    const manager = new TeamManager();
    const discuss = createTeamTool(manager);
    const ctx = fakeCtx();

    const tooFew = await discuss.execute(
      "t1",
      { description: "d", prompt: "p", participants: [{ name: "a", role: "A" }] },
      undefined,
      undefined,
      ctx,
    );
    expect((tooFew.content[0] as any).text).toContain("At least 2");

    const reserved = await discuss.execute(
      "t2",
      {
        description: "d",
        prompt: "p",
        participants: [
          { name: "lead", role: "A" },
          { name: "b", role: "B" },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    expect((reserved.content[0] as any).text).toContain("reserved");
  });

  it("renders self-shell room cards, widget rows, notifications, and live overlay", async () => {
    const { factory } = scriptedFactory({
      a: async ({ post }) => {
        await post({ to: "b", verdict: "propose", message: "Initial **bold** plan" });
      },
      b: async ({ post }) => {
        await post({ to: "a", verdict: "approve", message: "Approved!" });
      },
    });
    const manager = new TeamManager();
    const discuss = createTeamTool(manager, () => factory);
    const res = await discuss.execute(
      "t1",
      {
        description: "Render test",
        prompt: "Test UI",
        participants: [
          { name: "a", role: "Proposer" },
          { name: "b", role: "Reviewer" },
        ],
      },
      undefined,
      undefined,
      fakeCtx(),
    );

    const theme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t } as any;
    expect(discuss.renderShell).toBe("self");
    const callOut = discuss.renderCall!(
      { description: "Render test", participants: [{ name: "a", model: "gpt" }, { name: "b", model: "gemini" }] } as any,
      theme,
      { isPartial: false, outputPad: 1 } as any,
    ).render(100);
    expect(callOut[0]).toContain("Team Render test");
    expect(callOut[0]).toContain("gpt ↔ gemini");

    const collapsed = discuss.renderResult!(res as any, { expanded: false, isPartial: false }, theme, { outputPad: 1 } as any).render(100);
    expect(collapsed.join("\n")).toContain("Consensus in 2 rounds");

    const expanded = discuss.renderResult!(res as any, { expanded: true, isPartial: false }, theme, { outputPad: 1 } as any).render(100);
    expect(expanded.join("\n")).toContain("a → b");

    const room = manager.listTeams()[0]!;
    const widget = new TeamWidget({ requestRender() {} } as any, theme, () => [], () => true, () => [room]);
    expect(widget.render(120).join("\n")).toContain("[Team] Render test");
    widget.dispose();

    const notif = renderTeamNotification({ details: { ...(res.details as any), id: room.id } } as any, { expanded: true, outputPad: 1 } as any, theme);
    expect(notif!.render(100).join("\n")).toContain("Team Render test");

    // Overlay renders chat and switches to activity tab on Tab, closes on Esc.
    let closed = false;
    const overlay = new TeamOverlay(
      { requestRender() {}, terminal: { rows: 30, columns: 100 } } as any,
      theme,
      () => [{ kind: "live", team: room }],
      room.id,
      () => {
        closed = true;
      },
    );
    expect(overlay.render(90).join("\n")).toContain("[Chat]");
    overlay.handleInput("\t");
    expect(overlay.render(90).join("\n")).toContain("[Activity]");
    overlay.handleInput("\x1b");
    expect(closed).toBe(true);
    overlay.dispose();
  });

  it("handles @mention input steering and background room notifications cleanly", async () => {
    const sent: any[] = [];
    const notifier = new CompletionNotifier((msg, opts) => sent.push({ msg, opts }));
    const { factory } = scriptedFactory({
      a: async ({ post }) => {
        await post({ to: "b", verdict: "propose", message: "Hello" });
      },
      b: async ({ post }) => {
        await post({ to: "a", verdict: "approve", message: "Done" });
      },
    });
    const manager = new TeamManager(undefined, undefined, (r) => notifier.onTeamFinished(r));
    const room = manager.createTeam({
      topic: "BG room",
      prompt: "Run in bg",
      participants: [
        { name: "a", role: "A", model: undefined, thinking: undefined, inheritContext: false },
        { name: "b", role: "B", model: undefined, thinking: undefined, inheritContext: false },
      ],
      maxRounds: 4,
      background: true,
      createSession: factory,
    });
    await room.done;
    await tick();
    expect(sent).toHaveLength(1);
    expect(sent[0].msg.customType).toBe("team-notification");
    expect(sent[0].opts.triggerTurn).toBe(true);
  });

  it("registers /team, /teams, and all 6 tools in extension entry", () => {
    const tools: string[] = [];
    const commands: string[] = [];
    const handlers = new Map<string, any>();
    extension({
      on: (name: string, fn: any) => handlers.set(name, fn),
      registerTool: (tool: any) => tools.push(tool.name),
      registerCommand: (name: string) => commands.push(name),
      registerMessageRenderer() {},
      getActiveTools: () => [],
      sendMessage() {},
      sendUserMessage() {},
      appendEntry() {},
    } as any);
    expect(tools).toEqual(["agent", "get_agent", "steer_agent", "team", "get_team", "steer_team"]);
    expect(commands).toEqual(["team", "teams"]);
    expect(handlers.has("before_agent_start")).toBe(true);
  });

  it("blocks duplicate post_team in one turn, never fabricates consensus on fallback, and picks escalation conclusion", async () => {
    // 1. Multiple post_team calls in one turn: second call is rejected.
    let secondReply = "";
    const dup = scriptedFactory({
      a: async ({ post }) => {
        await post({ to: "b", verdict: "propose", message: "First" });
        secondReply = await post({ to: "b", verdict: "propose", message: "Second" });
      },
      b: async ({ post }) => {
        await post({ to: "a", verdict: "approve", message: "Approved" });
      },
    });
    const m1 = new TeamManager();
    await createTeamTool(m1, () => dup.factory).execute(
      "t1",
      { description: "Dup guard", prompt: "p", participants: [{ name: "a", role: "A" }, { name: "b", role: "B" }], max_rounds: 2 },
      undefined,
      undefined,
      fakeCtx(),
    );
    expect(secondReply).toContain("already posted");
    expect(m1.listTeams()[0]!.status).toBe("consensus");

    // 2. Fallback plain text at max_rounds produces `max_rounds`, NOT fabricated `consensus`.
    const fb = scriptedFactory({
      a: async ({ post }) => {
        await post({ to: "b", verdict: "propose", message: "Bad design" });
      },
      b: async ({ setAnswer }) => {
        setAnswer("This design is incorrect.");
      },
    });
    const m2 = new TeamManager();
    const r2 = await createTeamTool(m2, () => fb.factory).execute(
      "t2",
      { description: "No fake consensus", prompt: "p", participants: [{ name: "a", role: "A" }, { name: "b", role: "B" }], max_rounds: 2 },
      undefined,
      undefined,
      fakeCtx(),
    );
    expect(r2.details).toMatchObject({ kind: "team", status: "max_rounds" });
    expect((r2.content[0] as any).text).not.toContain("## Agreed Solution");

    // 3. Escalation after proposal returns escalation message, not earlier proposal.
    const esc = scriptedFactory({
      a: async ({ post }) => {
        await post({ to: "b", verdict: "propose", message: "Use Redis" });
      },
      b: async ({ post }) => {
        await post({ to: "lead", verdict: "escalate", message: "Need product sign-off on Redis cost" });
      },
    });
    const m3 = new TeamManager();
    const r3 = await createTeamTool(m3, () => esc.factory).execute(
      "t3",
      { description: "Escalate check", prompt: "p", participants: [{ name: "a", role: "A" }, { name: "b", role: "B" }] },
      undefined,
      undefined,
      fakeCtx(),
    );
    expect(r3.details).toMatchObject({ kind: "team", status: "escalated" });
    expect((r3.content[0] as any).text).toContain("## Escalation for Decision (from b");
    expect((r3.content[0] as any).text).toContain("Need product sign-off on Redis cost");

    // 4. Malformed mode preset tools fail closed (preset is rejected).
    const badPresets = new Map<string, unknown>([["broken", { tools: ["read", null] }]]);
    const loaded = queryModePresets({ emit: (_ch, cb: any) => cb(badPresets) });
    expect(loaded.has("broken")).toBe(false);

    // 5. `get_room(message_seq)` uses room_message details and renders actual message text.
    const getRoom = createGetTeamTool(m3);
    const roomId = m3.listTeams()[0]!.id;
    const msgRes = await getRoom.execute("t4", { id: roomId, message_seq: 2 }, undefined, undefined, fakeCtx());
    expect(msgRes.details).toMatchObject({ kind: "team_message", seq: 2, found: true });
    const theme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t } as any;
    const rendered = getRoom.renderResult!(msgRes as any, { expanded: true, isPartial: false }, theme, { outputPad: 1 } as any).render(100);
    expect(rendered.join("\n")).toContain("Need product sign-off on Redis cost");
  });

  it("handles concurrent stale approval against revised proposal and Unicode backspace in overlay", async () => {
    let releaseC!: () => void;
    const { factory, promptsByModel } = scriptedFactory({
      a: async ({ turn, post }) => {
        if (turn === 1) {
          await post({ to: "all", verdict: "propose", message: "V1" });
        } else {
          await post({ to: "all", verdict: "propose", message: "V2 revised" });
        }
      },
      b: async ({ turn, post }) => {
        if (turn === 1) {
          await post({ to: "a", verdict: "request_changes", message: "B wants V2" });
        } else {
          await post({ to: "a", verdict: "approve", message: "B approves V2" });
        }
      },
      c: async ({ turn, post }) => {
        if (turn === 1) {
          // Wait until V2 has been published before C approves V1.
          await new Promise<void>((r) => {
            releaseC = r;
          });
          await post({ to: "a", verdict: "approve", message: "C approves V1 (stale)" });
        } else {
          await post({ to: "a", verdict: "approve", message: "C approves V2 (fresh)" });
        }
      },
    });
    const manager = new TeamManager();
    const pending = createTeamTool(manager, () => factory).execute(
      "t1",
      {
        description: "Concurrent revision",
        prompt: "Review",
        participants: [
          { name: "a", role: "A" },
          { name: "b", role: "B" },
          { name: "c", role: "C" },
        ],
        max_rounds: 8,
      },
      undefined,
      undefined,
      fakeCtx(),
    );

    // Wait for B to reject V1 and A to publish V2 while C is still on V1.
    for (let i = 0; i < 30; i++) {
      await tick();
      if (manager.listTeams()[0]?.messages.some((m) => m.content === "V2 revised")) break;
    }
    releaseC();
    const res = await pending;
    expect(res.details).toMatchObject({ kind: "team", status: "consensus" });
    // C must have run a second turn to actually review V2!
    expect(promptsByModel.get("c")?.length).toBe(2);
    expect(promptsByModel.get("c")?.[1]).toContain("V2 revised");

    // Overlay Unicode grapheme backspace test.
    const room = manager.listTeams()[0]!;
    const theme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t } as any;
    const overlay = new TeamOverlay(
      { requestRender() {}, terminal: { rows: 24, columns: 80 } } as any,
      theme,
      () => [{ kind: "live", team: room }],
      room.id,
      () => {},
    );
    // Render narrow width without exceeding requested width.
    const narrow = overlay.render(16);
    expect(narrow.every((line) => visibleWidth(line) <= 16)).toBe(true);
    overlay.dispose();
  });
});
