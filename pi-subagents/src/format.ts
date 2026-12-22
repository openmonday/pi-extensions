/**
 * format.ts — text and structured progress for subagents and discussion rooms.
 */

import type { RoomStatus, RoomVerdict, SubagentRoom } from "#src/room";
import type { BackgroundReason, Subagent } from "#src/subagent";

export function formatDuration(ms: number): string {
  const clamped = Math.max(0, Number.isFinite(ms) ? ms : 0);
  const s = Math.round(clamped / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

export function humanizeToolName(name: string): string {
  const lower = name.toLowerCase();
  if (lower === "powershell") return "PowerShell";
  if (lower === "mcp") return "MCP";
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function formatActivity(name?: string, target?: string): string | undefined {
  if (!name?.trim()) return undefined;
  const label = humanizeToolName(name.trim());
  return target?.trim() ? `${label} ${target.trim()}` : label;
}

export function formatModelMeta(model?: string, thinking?: string): string {
  return [model, thinking].filter(Boolean).join(" · ");
}

export function statsLine(agent: Subagent): string {
  const end = agent.completedAt ?? Date.now();
  const meta = formatModelMeta(agent.model?.id, agent.thinkingLevel);
  return `${agent.toolUses} tool uses · ${formatDuration(end - agent.startedAt)}${meta ? ` · ${meta}` : ""}`;
}

export interface FormatReportOptions {
  /** Set when a foreground wait yielded early because the user sent a message. */
  yieldedForUser?: boolean;
}

/** The full report handed to the parent model for a finished or running agent. */
export function formatReport(agent: Subagent, opts?: FormatReportOptions): string {
  const head = `Subagent ${agent.id} (${agent.description}) — ${agent.status}, ${statsLine(agent)}`;
  if (agent.isRunning) {
    const lines = [head];
    if (opts?.yieldedForUser) {
      lines.push("Moved to the background because the user sent a message to the main session.");
    }
    const now = Date.now();
    const active = formatActivity(agent.activity, agent.activityTarget);
    if (active) {
      const stepElapsed = agent.activityStartedAt ? ` for ${formatDuration(now - agent.activityStartedAt)}` : "";
      lines.push(`Still running (now: ${active}${stepElapsed}).`);
    } else {
      lines.push("Still running (thinking / generating response).");
    }
    if (agent.recentTools?.length) {
      lines.push("Recent tools:");
      for (const entry of agent.recentTools) {
        const icon = entry.status === "running" ? "⋯" : entry.status === "error" ? "✗" : "✓";
        const label = formatActivity(entry.name, entry.target) ?? entry.name;
        const dur =
          entry.status === "running"
            ? `running ${formatDuration(now - entry.startedAt)}`
            : formatDuration(entry.durationMs ?? 0);
        lines.push(`- ${icon} ${label} (${dur})`);
      }
    }
    if (opts?.yieldedForUser) {
      lines.push(
        "It continues running in the background and you will be notified automatically when it finishes. " +
          "Use get_subagent_result (without wait) to inspect its status, or steer_subagent to redirect it.",
      );
    }
    return lines.join("\n");
  }
  const parts = [head];
  if (agent.error) parts.push(`Error: ${agent.error}`);
  parts.push(agent.result || "(no output)");
  parts.push(`To continue this agent, call subagent with resume: "${agent.id}".`);
  return parts.join("\n\n");
}

export interface AgentToolTrace {
  name: string;
  target?: string;
  status: "running" | "done" | "error";
  durationMs?: number;
}

/** Structured progress for self-shell subagent tool renderers. */
export interface AgentDetails {
  line: string;
  agentId: string;
  description: string;
  status: "running" | "background" | "completed" | "stopped" | "error";
  toolUses: number;
  durationMs: number;
  model?: string;
  thinking?: string;
  activity?: string;
  activityTarget?: string;
  activityDurationMs?: number;
  recentTools?: AgentToolTrace[];
  backgroundReason?: BackgroundReason;
  /** Pure final assistant reply from the subagent (without the parent-facing report wrapper). */
  result?: string;
  error?: string;
}

const MAX_DETAILS_RESULT_CHARS = 16_000;

export function agentDetails(agent: Subagent, launchedInBackground = false): AgentDetails {
  const now = Date.now();
  const status =
    launchedInBackground && agent.isRunning ? "background" : agent.status === "aborted" ? "stopped" : agent.status;
  const recentTools: AgentToolTrace[] | undefined =
    agent.recentTools?.length
      ? agent.recentTools.map((entry) => ({
          name: entry.name,
          ...(entry.target ? { target: entry.target } : {}),
          status: entry.status,
          durationMs: entry.status === "running" ? now - entry.startedAt : entry.durationMs,
        }))
      : undefined;
  const cleanResult = !agent.isRunning && agent.result ? agent.result.slice(0, MAX_DETAILS_RESULT_CHARS) : undefined;
  return {
    line: progressLine(agent),
    agentId: agent.id,
    description: agent.description,
    status,
    toolUses: agent.toolUses,
    durationMs: (agent.completedAt ?? now) - agent.startedAt,
    ...(agent.model?.id ? { model: agent.model.id } : {}),
    ...(agent.thinkingLevel ? { thinking: agent.thinkingLevel } : {}),
    activity: agent.activity,
    ...(agent.activityTarget ? { activityTarget: agent.activityTarget } : {}),
    ...(agent.activityStartedAt !== undefined ? { activityDurationMs: now - agent.activityStartedAt } : {}),
    ...(recentTools ? { recentTools } : {}),
    ...(status === "background" && agent.backgroundReason ? { backgroundReason: agent.backgroundReason } : {}),
    ...(cleanResult ? { result: cleanResult } : {}),
    error: agent.error,
  };
}

/** Clean single-line result summary: `Done · 3 tool uses · 12s`. */
export function summaryLine(d: AgentDetails): string {
  const stats = `${d.toolUses} tool use${d.toolUses === 1 ? "" : "s"} · ${formatDuration(d.durationMs)}`;
  const active = formatActivity(d.activity, d.activityTarget);
  switch (d.status) {
    case "running":
      return `${active ? `${active}…` : "Working…"} · ${stats}`;
    case "background":
      if (d.backgroundReason === "user_message") {
        return `Moved to background${active ? ` · ${active}` : ""} · ${stats} · ${d.agentId}`;
      }
      return `Started in background · ${d.agentId}`;
    case "completed":
      return `Done · ${stats}`;
    case "stopped":
      return `Stopped · ${stats}`;
    default:
      return `Error: ${d.error ?? "failed"} · ${stats}`;
  }
}

/** One compact plain-text progress line for non-TUI modes / fallback. */
export function progressLine(agent: Subagent): string {
  const icon = { running: "⋯", completed: "✓", aborted: "■", error: "✗" }[agent.status];
  const label = {
    running: formatActivity(agent.activity, agent.activityTarget),
    completed: "Done",
    aborted: "Stopped",
    error: "Error",
  }[agent.status];
  return `${icon} ${agent.description} [${agent.id}]${label ? ` · ${label}` : ""} · ${statsLine(agent)}`;
}

// ── Discussion room formatting ───────────────────────────────────────────────

export interface RoomParticipantDetails {
  name: string;
  mode?: string;
  model?: string;
  thinking?: string;
  running: boolean;
  activity?: string;
  activityTarget?: string;
  toolUses: number;
}

export interface RoomTurnSummary {
  seq: number;
  round: number;
  from: string;
  to: string;
  verdict: RoomVerdict;
  summary: string;
  content?: string;
  model?: string;
  toolUses: number;
  durationMs: number;
}

export interface RoomMessageDetails {
  kind: "room_message";
  roomId: string;
  topic: string;
  seq: number;
  found: boolean;
}

export interface RoomDetails {
  kind: "room";
  line: string;
  roomId: string;
  topic: string;
  status: RoomStatus | "background" | "stopped";
  round: number;
  maxRounds: number;
  toolUses: number;
  durationMs: number;
  participants: RoomParticipantDetails[];
  turns: RoomTurnSummary[];
  activeMember?: string;
  activeTool?: string;
  activeTarget?: string;
  backgroundReason?: BackgroundReason;
  conclusion?: string;
  error?: string;
}

export function roomStatusLabel(status: RoomDetails["status"], rounds: number, maxRounds: number): string {
  switch (status) {
    case "running":
      return `Round ${rounds}/${maxRounds}`;
    case "background":
      return `Running in background (${rounds}/${maxRounds})`;
    case "consensus":
      return `Consensus in ${rounds} round${rounds === 1 ? "" : "s"}`;
    case "max_rounds":
      return `Reached round limit (${rounds}/${maxRounds})`;
    case "escalated":
      return `Escalated to lead at round ${rounds}`;
    case "completed":
      return `Completed in ${rounds} round${rounds === 1 ? "" : "s"}`;
    case "stopped":
    case "aborted":
      return `Stopped at round ${rounds}`;
    default:
      return "Error";
  }
}

export function roomDetails(room: SubagentRoom, launchedInBackground = false): RoomDetails {
  const now = Date.now();
  const status: RoomDetails["status"] =
    launchedInBackground && room.isRunning ? "background" : room.status === "aborted" ? "stopped" : room.status;
  const active = room.activeActivity;
  const conclusion = !room.isRunning ? room.getConclusionMessage()?.content.slice(0, MAX_DETAILS_RESULT_CHARS) : undefined;

  return {
    kind: "room",
    line: roomProgressLine(room),
    roomId: room.id,
    topic: room.topic,
    status,
    round: room.currentRound,
    maxRounds: room.maxRounds,
    toolUses: room.totalToolUses,
    durationMs: (room.completedAt ?? now) - room.startedAt,
    participants: [...room.members.values()].map((m) => ({
      name: m.config.name,
      ...(m.config.mode ? { mode: m.config.mode } : {}),
      ...(m.agent.model?.id ? { model: m.agent.model.id } : m.config.model?.id ? { model: m.config.model.id } : {}),
      ...(m.agent.thinkingLevel ? { thinking: m.agent.thinkingLevel } : {}),
      running: m.agent.isRunning,
      ...(m.agent.activity ? { activity: m.agent.activity } : {}),
      ...(m.agent.activityTarget ? { activityTarget: m.agent.activityTarget } : {}),
      toolUses: m.agent.totalToolUses,
    })),
    turns: room.messages.map((m) => ({
      seq: m.seq,
      round: m.round,
      from: m.from,
      to: m.to,
      verdict: m.verdict,
      summary: m.summary,
      content: m.content.slice(0, 4000),
      ...(m.model ? { model: m.model } : {}),
      toolUses: m.toolUses,
      durationMs: m.durationMs,
    })),
    ...(active ? { activeMember: active.member, activeTool: active.tool, activeTarget: active.target } : {}),
    ...(status === "background" && room.backgroundReason ? { backgroundReason: room.backgroundReason } : {}),
    ...(conclusion ? { conclusion } : {}),
    ...(room.error ? { error: room.error } : {}),
  };
}

export function roomProgressLine(room: SubagentRoom): string {
  const icon =
    room.status === "running"
      ? "⋯"
      : room.status === "aborted"
        ? "■"
        : room.status === "error"
          ? "✗"
          : "✓";
  const active = room.activeActivity;
  const activeText = active
    ? `${active.member}${active.tool ? ` (${formatActivity(active.tool, active.target)})` : " thinking"}`
    : roomStatusLabel(room.status === "aborted" ? "stopped" : room.status, room.currentRound, room.maxRounds);
  const elapsed = formatDuration((room.completedAt ?? Date.now()) - room.startedAt);
  return `${icon} [Room] ${room.topic} [${room.id}] · R${room.currentRound}/${room.maxRounds} · ${activeText} · ${room.totalToolUses} tools · ${elapsed}`;
}

export function roomSummaryLine(d: RoomDetails): string {
  const stats = `${d.toolUses} tool use${d.toolUses === 1 ? "" : "s"} · ${formatDuration(d.durationMs)}`;
  if (d.status === "background") {
    if (d.backgroundReason === "user_message") {
      return `Moved to background · R${d.round}/${d.maxRounds} · ${stats} · ${d.roomId}`;
    }
    return `Started in background · ${d.roomId}`;
  }
  if (d.status === "error") {
    return `Error: ${d.error ?? "failed"} · ${stats}`;
  }
  return `${roomStatusLabel(d.status, d.round, d.maxRounds)} · ${stats}`;
}

/**
 * Clean, context-hygienic report handed back to the main agent.
 * Includes the agreed solution (or escalation/latest state) plus a compact
 * per-turn log; full verbatim messages stay in the room archive for `get_room`.
 */
export function formatRoomReport(room: SubagentRoom, opts?: FormatReportOptions & { messageSeq?: number }): string {
  if (opts?.messageSeq !== undefined) {
    const found = room.messages.find((m) => m.seq === opts.messageSeq);
    if (!found) {
      return `Room ${room.id} has no message #${opts.messageSeq} (valid range: 1..${room.messages.length}).`;
    }
    const meta = [found.model, found.verdict, `${found.toolUses} tool uses`, formatDuration(found.durationMs)]
      .filter(Boolean)
      .join(" · ");
    return `Room ${room.id} (${room.topic}) — message #${found.seq} (R${found.round}, ${found.from} → ${found.to}, ${meta}):\n\n${found.content}`;
  }

  const elapsed = formatDuration((room.completedAt ?? Date.now()) - room.startedAt);
  const roster = [...room.members.values()]
    .map((m) => {
      const meta = [m.config.mode, m.agent.model?.id ?? m.config.model?.id, m.agent.thinkingLevel].filter(Boolean).join(" · ");
      return meta ? `${m.config.name} (${meta})` : m.config.name;
    })
    .join(", ");

  const head = `Room ${room.id} (${room.topic}) — ${room.status}, R${room.currentRound}/${room.maxRounds}, ${room.totalToolUses} tool uses · ${elapsed}`;

  if (room.isRunning) {
    const lines = [head, `Participants: ${roster}`];
    if (opts?.yieldedForUser) {
      lines.push("Moved to the background because the user sent a message to the main session.");
    }
    const active = room.activeActivity;
    if (active) {
      const act = formatActivity(active.tool, active.target);
      lines.push(`Active: ${active.member}${act ? ` (${act})` : " (thinking)"}.`);
    }
    if (room.messages.length > 0) {
      lines.push("", "Recent posts:");
      for (const m of room.messages.slice(-6)) {
        lines.push(`- #${m.seq} R${m.round} ${m.from} → ${m.to} [${m.verdict}]: ${m.summary}`);
      }
    }
    if (opts?.yieldedForUser) {
      lines.push(
        "",
        `It continues running in the background and you will be notified when it finishes. Use get_room(id: "${room.id}") to check progress or steer_room(id: "${room.id}", message: "...") to guide it.`,
      );
    }
    return lines.join("\n");
  }

  const sections: string[] = [head, `Participants: ${roster}`];
  if (room.error) sections.push(`Error: ${room.error}`);

  const conclusion = room.getConclusionMessage();
  if (conclusion) {
    const title =
      room.status === "consensus"
        ? "## Agreed Solution"
        : room.status === "escalated"
          ? "## Escalation for Decision"
          : "## Latest Proposal / State";
    sections.push(`${title} (from ${conclusion.from}, #${conclusion.seq} [${conclusion.verdict}])\n\n${conclusion.content}`);

    // Attach a reviewer sign-off only when it is a separate approval applicable to this conclusion.
    if (room.status === "consensus" && conclusion.verdict !== "approve") {
      const finalApproval = [...room.messages]
        .reverse()
        .find(
          (m) =>
            m.verdict === "approve" &&
            m.seq > conclusion.seq &&
            m.seq >= room.currentEpochStartSeq &&
            m.content.trim(),
        );
      if (finalApproval) {
        sections.push(`## Reviewer Sign-off (${finalApproval.from}, #${finalApproval.seq})\n\n${finalApproval.content}`);
      }
    }
  }

  if (room.messages.length > 0) {
    const log = room.messages
      .map((m) => {
        const meta = [m.model, `${m.toolUses} tools`, formatDuration(m.durationMs)].filter(Boolean).join(" · ");
        return `- #${m.seq} R${m.round} ${m.from} → ${m.to} [${m.verdict}] (${meta}): ${m.summary}`;
      })
      .join("\n");
    sections.push(`## Discussion Log (${room.messages.length} posts)\n${log}`);
  }

  sections.push(
    `Use get_room(id: "${room.id}", message_seq: N) to read any post verbatim, or steer_room(id: "${room.id}", message: "...") to continue the discussion.`,
  );

  return sections.join("\n\n");
}
