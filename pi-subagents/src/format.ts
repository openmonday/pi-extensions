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

/** One compact progress line for the widget / partial tool result. */
export function progressLine(agent: Subagent): string {
  const icon = { running: "⋯", completed: "✓", aborted: "■", error: "✗" }[agent.status];
  const doing = agent.isRunning && agent.activity ? ` → ${agent.activity}` : "";
  return `${icon} ${agent.description} [${agent.id}] · ${statsLine(agent)}${doing}`;
}
