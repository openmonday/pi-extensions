/**
 * format.ts — text and structured progress shown to the model and the TUI.
 */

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

/**
 * Structured progress for renderers (pi-ui reads these fields directly).
 * Our `aborted` is a user stop, which pi-ui calls `stopped`.
 */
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

/** Clean result summary aligned with pi-ui: `Done · 3 tool uses · 12s`. */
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
