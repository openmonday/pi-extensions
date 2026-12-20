/**
 * format.ts — text shown to the model and the TUI.
 */

import type { Subagent } from "#src/subagent";

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

export function statsLine(agent: Subagent): string {
  const end = agent.completedAt ?? Date.now();
  const model = agent.model ? ` · ${agent.model.id}` : "";
  return `${agent.toolUses} tool uses · ${formatDuration(end - agent.startedAt)}${model}`;
}

/** The full report handed to the parent model for a finished or running agent. */
export function formatReport(agent: Subagent): string {
  const head = `Subagent ${agent.id} (${agent.description}) — ${agent.status}, ${statsLine(agent)}`;
  if (agent.isRunning) return `${head}\nStill running${agent.activity ? ` (now: ${agent.activity})` : ""}.`;
  const parts = [head];
  if (agent.error) parts.push(`Error: ${agent.error}`);
  parts.push(agent.result || "(no output)");
  parts.push(`To continue this agent, call subagent with resume: "${agent.id}".`);
  return parts.join("\n\n");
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
  activity?: string;
  error?: string;
}

export function agentDetails(agent: Subagent, launchedInBackground = false): AgentDetails {
  const status =
    launchedInBackground && agent.isRunning ? "background" : agent.status === "aborted" ? "stopped" : agent.status;
  return {
    line: progressLine(agent),
    agentId: agent.id,
    description: agent.description,
    status,
    toolUses: agent.toolUses,
    durationMs: (agent.completedAt ?? Date.now()) - agent.startedAt,
    activity: agent.activity,
    error: agent.error,
  };
}

/** Claude-style result summary: `Done (3 tool uses · 12s)`, `Read… (2 tool uses · 4s)`. */
export function summaryLine(d: AgentDetails): string {
  const stats = `${d.toolUses} tool use${d.toolUses === 1 ? "" : "s"} · ${formatDuration(d.durationMs)}`;
  switch (d.status) {
    case "running":
      return `${d.activity ? `${d.activity}…` : "Working…"} (${stats})`;
    case "background":
      return `Started in background · ${d.agentId}`;
    case "completed":
      return `Done (${stats})`;
    case "stopped":
      return `Stopped (${stats})`;
    default:
      return `Error: ${d.error ?? "failed"} (${stats})`;
  }
}

/** One compact progress line for the widget / partial tool result. */
export function progressLine(agent: Subagent): string {
  const icon = { running: "⋯", completed: "✓", aborted: "■", error: "✗" }[agent.status];
  const label = { running: agent.activity, completed: "Done", aborted: "Stopped", error: "Error" }[agent.status];
  return `${icon} ${agent.description} [${agent.id}]${label ? ` · ${label}` : ""} · ${statsLine(agent)}`;
}
