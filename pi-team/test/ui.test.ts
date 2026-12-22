import type { Theme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import type { AgentDetails, TeamDetails } from "#src/format";
import { AgentTeam } from "#src/team";
import { TeamOverlay } from "#src/team-overlay";
import { renderAgentResult, renderSelfShellCall, renderTeamResult, type ToolRenderContextLike } from "#src/ui";

const SPINNER_RE = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;

const taggedTheme = {
  fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

const plainTheme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

function makeFakeSession(behavior: () => Promise<void>) {
  return async () =>
    ({
      model: { provider: "test", id: "mock-model" },
      thinkingLevel: "low",
      messages: [],
      subscribe: () => () => {},
      prompt: behavior,
      abort: async () => {},
      steer: async () => "queued",
      getLastAssistantText: () => "",
      dispose: async () => {},
    }) as any;
}

describe("ui.ts stale spinner prevention", () => {
  it("renders static indicators instead of spinners for completed agent snapshots (isPartial: false)", () => {
    const details: AgentDetails = {
      line: "⋯ Inspect repo [a1] · Read src/ui.ts · 2 tool uses · 4s",
      agentId: "a1",
      description: "Inspect repo",
      status: "running",
      toolUses: 2,
      durationMs: 4000,
      activity: "read",
      activityTarget: "src/ui.ts",
      recentTools: [
        { name: "bash", target: "ls", status: "done", durationMs: 300 },
        { name: "read", target: "src/ui.ts", status: "running", durationMs: 500 },
        { name: "edit", target: "src/ui.ts", status: "error", durationMs: 250 },
      ],
    };
    const invalidate = vi.fn();
    const context: ToolRenderContextLike = {
      isPartial: false,
      executionStarted: true,
      state: {},
      invalidate,
    };

    const resultComp = renderAgentResult(
      { content: [{ type: "text", text: "Still running" }], details },
      { expanded: false, isPartial: false },
      taggedTheme,
      context,
    );
    const callComp = renderSelfShellCall("Agent", "a1", undefined, taggedTheme, context);

    const callOut = callComp.render(100).join("\n");
    const resultOut = resultComp.render(100).join("\n");

    expect(callOut).not.toMatch(SPINNER_RE);
    expect(callOut).toContain("<accent>●</accent>");
    expect(resultOut).not.toMatch(SPINNER_RE);
    expect(resultOut).toContain("<accent>●</accent>");
    expect(resultOut).toContain("<success>✓</success>");
    expect(resultOut).toContain("<error>✗</error>");
    expect(context.state?.visualStatus).toBe("background");
    expect(context.state?.animTimer).toBeUndefined();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it("renders static trace icon in expanded completed agent results with a stale running trace", () => {
    const details: AgentDetails = {
      line: "■ Inspect repo [a1] · Stopped · 1 tool uses · 2s",
      agentId: "a1",
      description: "Inspect repo",
      status: "stopped",
      toolUses: 1,
      durationMs: 2000,
      recentTools: [{ name: "bash", target: "sleep 10", status: "running", durationMs: 1500 }],
      result: "Partial output",
    };
    const context: ToolRenderContextLike = { isPartial: false, state: {} };
    const comp = renderAgentResult(
      { content: [{ type: "text", text: "Stopped" }], details },
      { expanded: true, isPartial: false },
      taggedTheme,
      context,
    );
    const out = comp.render(100).join("\n");
    expect(out).not.toMatch(SPINNER_RE);
    expect(out).toContain("<accent>●</accent>");
  });

  it("keeps live spinner animation for in-flight agent results (isPartial: true)", () => {
    const details: AgentDetails = {
      line: "⋯ Inspect repo [a1] · Read src/ui.ts · 1 tool uses · 1s",
      agentId: "a1",
      description: "Inspect repo",
      status: "running",
      toolUses: 1,
      durationMs: 1000,
      recentTools: [{ name: "read", target: "src/ui.ts", status: "running", durationMs: 400 }],
    };
    const context: ToolRenderContextLike = {
      isPartial: true,
      executionStarted: true,
      state: {},
      invalidate: vi.fn(),
    };

    const resultComp = renderAgentResult(
      { content: [{ type: "text", text: "Running…" }], details },
      { expanded: false, isPartial: true },
      plainTheme,
      context,
    );
    const callComp = renderSelfShellCall("Agent", "a1", undefined, plainTheme, context);

    expect(callComp.render(100).join("\n")).toMatch(SPINNER_RE);
    expect(resultComp.render(100).join("\n")).toMatch(SPINNER_RE);

    // Clean up scheduled timer.
    renderAgentResult(
      { content: [{ type: "text", text: "Done" }], details: { ...details, status: "completed" } },
      { expanded: false, isPartial: false },
      plainTheme,
      { ...context, isPartial: false },
    );
  });

  it("renders static indicators instead of spinners for completed team snapshots (isPartial: false)", () => {
    const details: TeamDetails = {
      kind: "team",
      line: "⋯ Team Audit UI [t1] · R1/4",
      teamId: "t1",
      topic: "Audit UI",
      status: "running",
      round: 1,
      maxRounds: 4,
      toolUses: 3,
      durationMs: 5000,
      participants: [{ name: "generator", running: true, toolUses: 3 }],
      turns: [],
      activeMember: "generator",
      activeTool: "read",
      activeTarget: "src/ui.ts",
    };
    const context: ToolRenderContextLike = {
      isPartial: false,
      executionStarted: true,
      state: {},
      invalidate: vi.fn(),
    };

    const resultComp = renderTeamResult(
      { content: [{ type: "text", text: "Team running" }], details },
      { expanded: false, isPartial: false },
      taggedTheme,
      context,
    );
    const callComp = renderSelfShellCall("Team", "t1", undefined, taggedTheme, context);

    const callOut = callComp.render(100).join("\n");
    const resultOut = resultComp.render(100).join("\n");

    expect(callOut).not.toMatch(SPINNER_RE);
    expect(callOut).toContain("<accent>●</accent>");
    expect(resultOut).not.toMatch(SPINNER_RE);
    expect(resultOut).toContain("<accent>●</accent>");
    expect(resultOut).toContain("generator");
    expect(context.state?.visualStatus).toBe("background");
    expect(context.state?.animTimer).toBeUndefined();
  });

  it("keeps live spinner animation for in-flight team results (isPartial: true)", () => {
    const details: TeamDetails = {
      kind: "team",
      line: "⋯ Team Audit UI [t1] · R0/4",
      teamId: "t1",
      topic: "Audit UI",
      status: "running",
      round: 0,
      maxRounds: 4,
      toolUses: 1,
      durationMs: 1000,
      participants: [{ name: "generator", running: true, toolUses: 1 }],
      turns: [],
      activeMember: "generator",
      activeTool: "bash",
      activeTarget: "npm test",
    };
    const context: ToolRenderContextLike = {
      isPartial: true,
      executionStarted: true,
      state: {},
      invalidate: vi.fn(),
    };

    const resultComp = renderTeamResult(
      { content: [{ type: "text", text: "Collaborating…" }], details },
      { expanded: false, isPartial: true },
      plainTheme,
      context,
    );
    const callComp = renderSelfShellCall("Team", "t1", undefined, plainTheme, context);

    expect(callComp.render(100).join("\n")).toMatch(SPINNER_RE);
    expect(resultComp.render(100).join("\n")).toMatch(SPINNER_RE);

    // Clean up scheduled timer.
    renderTeamResult(
      { content: [{ type: "text", text: "Done" }], details: { ...details, status: "completed" } },
      { expanded: false, isPartial: false },
      plainTheme,
      { ...context, isPartial: false },
    );
  });
});

describe("TeamOverlay Activity tab status icons", () => {
  it("renders accurate icons for running, completed, aborted, idle, and errored members and stale traces", () => {
    const team = new AgentTeam({
      id: "team-icons",
      topic: "Status icons",
      prompt: "Check icons",
      participants: [
        { name: "runner", role: "Active worker", model: undefined, thinking: undefined, inheritContext: false },
        { name: "done", role: "Finished worker", model: undefined, thinking: undefined, inheritContext: false },
        { name: "stopped", role: "Stopped worker", model: undefined, thinking: undefined, inheritContext: false },
        { name: "idle", role: "Never ran", model: undefined, thinking: undefined, inheritContext: false },
        { name: "failed", role: "Errored worker", model: undefined, thinking: undefined, inheritContext: false },
      ],
      maxRounds: 4,
      background: true,
      createSession: makeFakeSession(async () => {}),
    });

    // Configure each member state directly to test all Activity tab states cleanly.
    const runner = team.members.get("runner")!;
    runner.agent.status = "running";
    runner.agent.recentTools = [{ name: "read", target: "src/ui.ts", status: "running", startedAt: Date.now() }];

    const done = team.members.get("done")!;
    done.initialized = true;
    done.posts = 1;
    done.agent.status = "completed";
    done.agent.completedAt = Date.now();
    done.agent.totalToolUses = 2;
    done.agent.recentTools = [{ name: "bash", target: "npm test", status: "done", startedAt: Date.now(), durationMs: 400 }];

    const stopped = team.members.get("stopped")!;
    stopped.initialized = true;
    stopped.agent.status = "aborted";
    stopped.agent.completedAt = Date.now();
    // Include a stale running trace on a non-running member to ensure no live spinner is rendered.
    stopped.agent.recentTools = [{ name: "bash", target: "sleep 60", status: "running", startedAt: Date.now() }];

    const idle = team.members.get("idle")!;
    // Default state: status = "completed", initialized = false, posts = 0, totalToolUses = 0, completedAt = undefined.
    expect(idle.agent.status).toBe("completed");
    expect(idle.initialized).toBe(false);

    const failed = team.members.get("failed")!;
    failed.agent.status = "error";
    failed.agent.error = "rate limit";
    failed.agent.completedAt = Date.now();

    // Keep team stopped so overlay does not schedule a spinner timer.
    team.status = "aborted";

    const overlay = new TeamOverlay(
      { requestRender() {}, terminal: { rows: 60, columns: 100 } } as any,
      taggedTheme,
      () => [{ kind: "live", team }],
      team.id,
      () => {},
    );
    // Switch to Activity tab.
    overlay.handleInput("\t");
    const lines = overlay.render(240);
    overlay.dispose();

    // Skip top frame + title + participants/tabs + separator so we inspect Activity body rows.
    const bodyLines = lines.slice(4);
    const lineFor = (name: string) => bodyLines.find((l) => l.includes(`<text>${name}</text>`)) ?? "";
    const traceLineFor = (target: string) => bodyLines.find((l) => l.includes(target)) ?? "";

    // Running member + running trace -> accent spinner
    expect(lineFor("runner")).toMatch(/<accent>[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]<\/accent>/);
    expect(traceLineFor("src/ui.ts")).toMatch(/<accent>[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]<\/accent>/);

    // Completed member -> success checkmark (never misleading green dot)
    expect(lineFor("done")).toContain("<success>✓</success>");
    expect(lineFor("done")).not.toContain("●");

    // Stopped/aborted member -> dim ○, and its stale running trace does NOT animate
    expect(lineFor("stopped")).toContain("<dim>○</dim>");
    expect(lineFor("stopped")).not.toContain("<success>●</success>");
    expect(traceLineFor("sleep 60")).toContain("<dim>○</dim>");
    expect(traceLineFor("sleep 60")).not.toMatch(SPINNER_RE);

    // Idle / never-ran member -> dim ○ and "Idle", never green dot
    expect(lineFor("idle")).toContain("<dim>○</dim>");
    expect(lineFor("idle")).not.toContain("<success>●</success>");
    expect(lines.join("\n")).toContain("<dim>Idle</dim>");

    // Errored member -> error ✗ and error message
    expect(lineFor("failed")).toContain("<error>✗</error>");
    expect(lines.join("\n")).toContain("Error: rate limit");
  });
});
