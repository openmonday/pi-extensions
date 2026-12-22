/**
 * ui.ts — TUI components for pi-subagents (widget, completion notifications, standalone fallbacks).
 *
 * Styled to harmonize with pi-ui's borderless Claude Code aesthetic while remaining
 * completely self-contained when pi-ui is not installed.
 */

import type { AgentToolResult, MessageRenderer, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
  type AgentDetails,
  type AgentToolTrace,
  formatActivity,
  formatDuration,
  formatModelMeta,
  summaryLine,
} from "#src/format";
import type { Subagent } from "#src/subagent";

const SPINNER_INTERVAL_MS = 80;
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const MAX_VISIBLE_TRACES = 4;
const MAX_EXPANDED_LINES = 50;

function spinnerGlyph(now = Date.now()): string {
  return SPINNER_FRAMES[Math.floor(now / SPINNER_INTERVAL_MS) % SPINNER_FRAMES.length]!;
}

function safeTheme(theme: Theme | undefined): Theme {
  if (theme) return theme;
  const id = (_c: string, text: string) => text;
  return { fg: id, bg: id, bold: (t: string) => t } as unknown as Theme;
}

function viewportWidth(width: number): number {
  return Math.max(1, Math.min(width, Math.max(Math.floor(width * 0.88), width - 12)));
}

function statusIcon(status: string, theme: Theme): string {
  switch (status) {
    case "running":
      return theme.fg("accent", spinnerGlyph());
    case "background":
      return theme.fg("accent", "●");
    case "completed":
      return theme.fg("success", "✓");
    case "stopped":
    case "aborted":
      return theme.fg("dim", "○");
    default:
      return theme.fg("error", "✗");
  }
}

function formatStats(toolUses: number, durationMs: number, model?: string, thinking?: string): string {
  const parts = [`${toolUses} tool use${toolUses === 1 ? "" : "s"}`, formatDuration(durationMs)];
  const meta = formatModelMeta(model, thinking);
  if (meta) parts.push(meta);
  return parts.join(" · ");
}

/**
 * Live widget shown above the editor for running / undelivered background subagents.
 * Stays mounted across ticks and animates its Braille spinner only while agents run.
 */
export class SubagentWidget implements Component {
  private readonly theme: Theme;
  private animTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(
    private readonly tui: TUI,
    theme: Theme | undefined,
    private readonly getAgents: () => Subagent[],
    private readonly isIdle: () => boolean,
  ) {
    this.theme = safeTheme(theme);
  }

  private scheduleSpinner(): void {
    if (this.disposed || this.animTimer) return;
    this.animTimer = setTimeout(() => {
      this.animTimer = undefined;
      if (this.disposed) return;
      this.tui.requestRender();
    }, SPINNER_INTERVAL_MS);
    this.animTimer.unref?.();
  }

  private stopSpinner(): void {
    if (!this.animTimer) return;
    clearTimeout(this.animTimer);
    this.animTimer = undefined;
  }

  invalidate(): void {
    // Dynamic per-frame rendering; nothing to clear.
  }

  dispose(): void {
    this.disposed = true;
    this.stopSpinner();
  }

  render(width: number): string[] {
    const agents = this.getAgents();
    if (agents.length === 0) {
      this.stopSpinner();
      return [];
    }

    const anyRunning = agents.some((a) => a.isRunning);
    if (anyRunning) this.scheduleSpinner();
    else this.stopSpinner();

    const safeWidth = Math.max(1, width);
    const theme = this.theme;
    const now = Date.now();
    const showEscHint = anyRunning && this.isIdle();
    const escHint = showEscHint ? theme.fg("dim", "esc to stop") : "";
    const escHintWidth = showEscHint ? visibleWidth(escHint) : 0;

    return agents.map((agent, index) => {
      const icon = statusIcon(agent.status, theme);
      const desc = theme.fg("text", agent.description);
      const activity = agent.isRunning
        ? formatActivity(agent.activity, agent.activityTarget)
        : agent.status === "completed"
          ? "Done"
          : agent.status === "aborted"
            ? "Stopped"
            : `Error${agent.error ? `: ${agent.error}` : ""}`;
      const activityStyled = activity
        ? `${theme.fg("dim", " · ")}${theme.fg(agent.status === "error" ? "error" : "muted", activity)}`
        : "";
      const elapsed = (agent.completedAt ?? now) - agent.startedAt;
      const stats = theme.fg(
        "dim",
        ` · ${formatStats(agent.toolUses, elapsed, agent.model?.id, agent.thinkingLevel)} · ${agent.id}`,
      );

      const left = ` ${icon} ${desc}${activityStyled}${stats}`;
      if (index === 0 && showEscHint) {
        const gap = safeWidth - visibleWidth(left) - escHintWidth;
        if (gap >= 2) {
          return `${left}${" ".repeat(gap)}${escHint}`;
        }
        const leftBudget = safeWidth - escHintWidth - 2;
        if (leftBudget >= 24) {
          const clipped = truncateToWidth(left, leftBudget, "…");
          const pad = Math.max(2, safeWidth - visibleWidth(clipped) - escHintWidth);
          return `${clipped}${" ".repeat(pad)}${escHint}`;
        }
      }
      return truncateToWidth(left, safeWidth, "…");
    });
  }
}

export type NotificationDetails = AgentDetails & { id: string; resultPreview?: string };

/**
 * Custom message renderer for `subagent-notification`.
 * Matches pi-ui's borderless card layout and respects `outputPad` and `keyText`.
 */
export const renderSubagentNotification: MessageRenderer<NotificationDetails> = (
  message,
  options,
  rawTheme,
) => {
  const theme = safeTheme(rawTheme);
  const d = message.details;
  const pad = " ".repeat(Math.max(0, options.outputPad ?? 1));
  const expandKey = options.keyText?.("app.tools.expand");
  const expandHint = expandKey ? `${expandKey} to expand` : "ctrl+o to expand";

  return {
    invalidate() {},
    render(width: number): string[] {
      const usable = viewportWidth(Math.max(1, width));
      const status = d?.status ?? "completed";
      const icon = statusIcon(status, theme);
      const title = theme.bold(theme.fg("toolTitle", "Subagent"));
      const desc = d?.description ? ` ${theme.fg("muted", d.description)}` : "";
      const meta = formatModelMeta(d?.model, d?.thinking);
      const metaPart = meta ? theme.fg("dim", ` · ${meta}`) : "";
      const id = d?.id ?? d?.agentId;
      const idPart = id ? theme.fg("dim", ` · ${id}`) : "";
      const head = truncateToWidth(`${pad}${icon} ${title}${desc}${metaPart}${idPart}`, usable, "…");

      const summaryColor = status === "error" ? "error" : status === "stopped" ? "dim" : "muted";
      const summary = d?.status ? summaryLine(d) : "Done";
      const preview = d?.result || d?.resultPreview || "";
      const hasPreview = Boolean(preview.trim());
      const hint = !options.expanded && hasPreview ? theme.fg("dim", ` · ${expandHint}`) : "";
      const subPrefix = `${pad}${theme.fg("dim", "⎿")} `;
      const fullSub = `${subPrefix}${theme.fg(summaryColor, summary)}${hint}`;
      const subLine =
        visibleWidth(fullSub) <= usable
          ? fullSub
          : truncateToWidth(`${subPrefix}${theme.fg(summaryColor, summary)}`, usable, "…");

      const rows = [head, subLine];
      if (!options.expanded || !hasPreview) return rows;

      const bodyPad = `${pad}  `;
      const bodyWidth = Math.max(10, usable - visibleWidth(bodyPad));
      const rawLines = preview.replace(/\r\n?/g, "\n").trimEnd().split("\n");
      const capped = rawLines.slice(0, MAX_EXPANDED_LINES);
      for (const raw of capped) {
        const styled = theme.fg("toolOutput", raw);
        for (const wrapped of wrapTextWithAnsi(styled, bodyWidth)) {
          rows.push(truncateToWidth(`${bodyPad}${wrapped}`, usable, ""));
        }
      }
      if (rawLines.length > MAX_EXPANDED_LINES) {
        rows.push(truncateToWidth(`${bodyPad}${theme.fg("dim", `… ${rawLines.length - MAX_EXPANDED_LINES} more lines`)}`, usable, ""));
      }
      return rows;
    },
  };
};

function renderTraceRows(traces: AgentToolTrace[], totalToolUses: number, usable: number, theme: Theme): string[] {
  const hidden = Math.max(0, totalToolUses - Math.min(traces.length, MAX_VISIBLE_TRACES));
  const visible = traces.slice(-MAX_VISIBLE_TRACES);
  const rows: string[] = [];
  if (hidden > 0) {
    rows.push(truncateToWidth(` ${theme.fg("dim", `├ … ${hidden} earlier tool call${hidden === 1 ? "" : "s"}`)}`, usable, "…"));
  }
  for (let i = 0; i < visible.length; i++) {
    const entry = visible[i]!;
    const icon =
      entry.status === "error"
        ? theme.fg("error", "✗")
        : entry.status === "running"
          ? theme.fg("accent", spinnerGlyph())
          : theme.fg("success", "✓");
    const label = formatActivity(entry.name, entry.target) ?? entry.name;
    const dur =
      typeof entry.durationMs === "number" && entry.durationMs >= 1000
        ? theme.fg("dim", ` · ${formatDuration(entry.durationMs)}`)
        : "";
    rows.push(truncateToWidth(` ${theme.fg("dim", "├")} ${icon} ${theme.fg("muted", label)}${dur}`, usable, "…"));
  }
  return rows;
}

/**
 * Fallback tool result renderer when pi-ui is not active.
 * Width-aware and aligned with the same visual language.
 */
export function renderStandaloneResult(
  result: AgentToolResult<unknown>,
  expanded: boolean,
  rawTheme: Theme,
): Component {
  const theme = safeTheme(rawTheme);
  const body = result.content[0]?.type === "text" ? result.content[0].text : "";
  const d = result.details as Partial<AgentDetails> | undefined;

  return {
    invalidate() {},
    render(width: number): string[] {
      const usable = viewportWidth(Math.max(1, width));
      if (!d?.status) {
        return [truncateToWidth(` ${theme.fg("dim", "⎿")} ${body}`, usable, "…")];
      }

      const color = d.status === "error" ? "error" : d.status === "stopped" ? "dim" : "muted";
      const rows: string[] = [];

      if (d.status === "running" && Array.isArray(d.recentTools) && d.recentTools.length > 0) {
        rows.push(...renderTraceRows(d.recentTools, d.toolUses ?? d.recentTools.length, usable, theme));
        const stats = formatStats(d.toolUses ?? 0, d.durationMs ?? 0, d.model, d.thinking);
        rows.push(truncateToWidth(` ${theme.fg("dim", "└")} ${theme.fg("dim", stats)}`, usable, "…"));
        return rows;
      }

      const meta = formatModelMeta(d.model, d.thinking);
      const metaSuffix = meta ? theme.fg("dim", ` · ${meta}`) : "";
      rows.push(
        truncateToWidth(` ${theme.fg("dim", "⎿")} ${theme.fg(color, summaryLine(d as AgentDetails))}${metaSuffix}`, usable, "…"),
      );
      const displayBody = typeof d.result === "string" && d.result.trim() ? d.result : body;
      if (!expanded || d.status === "running" || !displayBody.trim()) return rows;

      const bodyPad = "   ";
      const bodyWidth = Math.max(10, usable - bodyPad.length);
      const rawLines = displayBody.replace(/\r\n?/g, "\n").trimEnd().split("\n");
      const capped = rawLines.slice(0, MAX_EXPANDED_LINES);
      for (const line of capped) {
        for (const wrapped of wrapTextWithAnsi(theme.fg("toolOutput", line), bodyWidth)) {
          rows.push(truncateToWidth(`${bodyPad}${wrapped}`, usable, ""));
        }
      }
      if (rawLines.length > MAX_EXPANDED_LINES) {
        rows.push(truncateToWidth(`${bodyPad}${theme.fg("dim", `… ${rawLines.length - MAX_EXPANDED_LINES} more lines`)}`, usable, ""));
      }
      return rows;
    },
  };
}
