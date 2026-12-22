/**
 * ui.ts — self-contained borderless TUI components for pi-team.
 *
 * Covers:
 *   - Self-shell `renderCall` / `renderResult` for `agent`, `get_agent`,
 *     `steer_agent`, `team`, `get_team`, and `steer_team`
 *   - Completion notification message renderers (`agent-notification`, `team-notification`)
 *   - Live editor widget showing background agents and teams
 */

import type { AgentToolResult, MessageRenderer, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Agent } from "#src/agent";
import {
  type AgentDetails,
  type AgentToolTrace,
  formatActivity,
  formatDuration,
  formatModelMeta,
  summaryLine,
  type TeamDetails,
  type TeamTurnSummary,
  teamSummaryLine,
} from "#src/format";
import type { AgentTeam } from "#src/team";

const SPINNER_INTERVAL_MS = 80;
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const MAX_VISIBLE_TRACES = 4;
const MAX_VISIBLE_TURNS = 5;
const MAX_EXPANDED_LINES = 60;

export interface ToolRenderContextLike {
  isPartial?: boolean;
  executionStarted?: boolean;
  isError?: boolean;
  outputPad?: number;
  state?: Record<string, unknown>;
  invalidate?: () => void;
  keyText?: (id: string) => string | undefined;
}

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

function oneLine(value: string, max: number): string {
  const clean = value.replace(/\s+/g, " ").trim();
  if (visibleWidth(clean) <= max) return clean;
  return truncateToWidth(clean, Math.max(1, max), "…");
}

function statusIcon(status: string, theme: Theme): string {
  switch (status) {
    case "running":
      return theme.fg("accent", spinnerGlyph());
    case "background":
      return theme.fg("accent", "●");
    case "completed":
    case "consensus":
      return theme.fg("success", "✓");
    case "max_rounds":
    case "escalated":
      return theme.fg("warning", "!");
    case "stopped":
    case "aborted":
      return theme.fg("dim", "○");
    default:
      return theme.fg("error", "✗");
  }
}

function verdictColor(verdict: string): "accent" | "warning" | "success" | "error" | "muted" {
  switch (verdict) {
    case "approve":
    case "consensus":
      return "success";
    case "request_changes":
      return "warning";
    case "escalate":
      return "error";
    case "propose":
      return "accent";
    default:
      return "muted";
  }
}

function formatStats(toolUses: number, durationMs: number, model?: string, thinking?: string): string {
  const parts = [`${toolUses} tool use${toolUses === 1 ? "" : "s"}`, formatDuration(durationMs)];
  const meta = formatModelMeta(model, thinking);
  if (meta) parts.push(meta);
  return parts.join(" · ");
}

type SpinnerState = { animTimer?: ReturnType<typeof setTimeout>; visualStatus?: string };

function spinnerStateOf(context: ToolRenderContextLike | undefined): SpinnerState {
  if (!context) return {};
  if (!context.state || typeof context.state !== "object") {
    context.state = {};
  }
  return context.state as SpinnerState;
}

function stopSpinner(state: SpinnerState): void {
  if (!state.animTimer) return;
  clearTimeout(state.animTimer);
  state.animTimer = undefined;
}

function scheduleSpinner(context: ToolRenderContextLike | undefined): void {
  if (!context || typeof context.invalidate !== "function") return;
  const state = spinnerStateOf(context);
  if (state.animTimer) return;
  state.animTimer = setTimeout(() => {
    state.animTimer = undefined;
    context.invalidate?.();
  }, SPINNER_INTERVAL_MS);
  state.animTimer.unref?.();
}

function expandHint(context?: ToolRenderContextLike): string {
  const key = context?.keyText?.("app.tools.expand");
  return key ? `${key} to expand` : "ctrl+o to expand";
}

function resolveCallIcon(context: ToolRenderContextLike | undefined, theme: Theme): string {
  const state = spinnerStateOf(context);
  const isPartial = context?.isPartial === true;
  const running = isPartial && context?.executionStarted === true;
  if (running) {
    scheduleSpinner(context);
    return theme.fg("accent", spinnerGlyph());
  }
  stopSpinner(state);
  if (isPartial) return theme.fg("dim", "●");
  if (state.visualStatus) {
    return statusIcon(state.visualStatus === "running" ? "background" : state.visualStatus, theme);
  }
  if (context?.isError) return theme.fg("error", "✗");
  return theme.fg("success", "✓");
}

// ── Self-shell tool call renderers ───────────────────────────────────────────

export function renderSelfShellCall(
  title: string,
  target: string | undefined,
  detail: string | undefined,
  rawTheme: Theme,
  context?: ToolRenderContextLike,
): Component {
  const theme = safeTheme(rawTheme);
  const pad = " ".repeat(Math.max(0, context?.outputPad ?? 1));
  return {
    invalidate() {},
    render(width: number): string[] {
      const usable = viewportWidth(Math.max(1, width));
      const icon = resolveCallIcon(context, theme);
      const head = `${pad}${icon} ${theme.bold(theme.fg("toolTitle", title))}`;
      const tgt = target ? ` ${theme.fg("muted", target)}` : "";
      const det = detail ? theme.fg("dim", detail) : "";
      return [truncateToWidth(`${head}${tgt}${det}`, usable, "…")];
    },
  };
}

// ── Single agent result renderer ─────────────────────────────────────────────

function traceStatusIcon(status: AgentToolTrace["status"], animate: boolean, theme: Theme): string {
  if (status === "error") return theme.fg("error", "✗");
  if (status === "running") return theme.fg("accent", animate ? spinnerGlyph() : "●");
  return theme.fg("success", "✓");
}

function renderTraceRows(
  traces: AgentToolTrace[],
  totalToolUses: number,
  maxVisible: number,
  usable: number,
  pad: string,
  theme: Theme,
  animate: boolean,
): string[] {
  const visible = traces.length > maxVisible ? traces.slice(-maxVisible) : traces;
  const hidden = Math.max(0, totalToolUses - visible.length);
  const rows: string[] = [];
  if (hidden > 0) {
    rows.push(truncateToWidth(`${pad}${theme.fg("dim", `├ … ${hidden} earlier tool call${hidden === 1 ? "" : "s"}`)}`, usable, "…"));
  }
  for (const entry of visible) {
    const icon = traceStatusIcon(entry.status, animate, theme);
    const label = formatActivity(entry.name, entry.target) ?? entry.name;
    const dur =
      typeof entry.durationMs === "number" && entry.durationMs >= 200
        ? theme.fg("dim", ` · ${formatDuration(entry.durationMs)}`)
        : "";
    rows.push(truncateToWidth(`${pad}${theme.fg("dim", "├")} ${icon} ${theme.fg("muted", label)}${dur}`, usable, "…"));
  }
  return rows;
}

export function renderAgentResult(
  result: AgentToolResult<unknown>,
  options: { expanded: boolean; isPartial: boolean },
  rawTheme: Theme,
  context?: ToolRenderContextLike,
): Component {
  const theme = safeTheme(rawTheme);
  const pad = " ".repeat(Math.max(0, context?.outputPad ?? 1));
  const body = result.content[0]?.type === "text" ? result.content[0].text : "";
  const d = result.details as Partial<AgentDetails> | undefined;

  const state = spinnerStateOf(context);
  if (!options.isPartial) {
    stopSpinner(state);
    state.visualStatus =
      d?.status === "running" ? "background" : (d?.status ?? (context?.isError ? "error" : "completed"));
  } else {
    state.visualStatus = "running";
    scheduleSpinner(context);
  }

  return {
    invalidate() {},
    render(width: number): string[] {
      const usable = viewportWidth(Math.max(1, width));
      if (!d?.status) {
        return [truncateToWidth(`${pad}${theme.fg("dim", "└")} ${theme.fg("muted", oneLine(body || "Done", usable))}`, usable, "…")];
      }

      const color = d.status === "error" ? "error" : d.status === "stopped" ? "dim" : "muted";
      const rows: string[] = [];
      const traces = Array.isArray(d.recentTools) ? d.recentTools : [];
      const meta = formatModelMeta(d.model, d.thinking);
      const metaSuffix = meta ? theme.fg("dim", ` · ${meta}`) : "";

      if (d.status === "running") {
        if (traces.length > 0) {
          rows.push(
            ...renderTraceRows(
              traces,
              d.toolUses ?? traces.length,
              options.expanded ? traces.length : MAX_VISIBLE_TRACES,
              usable,
              pad,
              theme,
              options.isPartial,
            ),
          );
          const stats = formatStats(d.toolUses ?? 0, d.durationMs ?? 0, d.model, d.thinking);
          rows.push(truncateToWidth(`${pad}${theme.fg("dim", "└")} ${theme.fg("muted", stats)}`, usable, "…"));
          return rows;
        }
        rows.push(
          truncateToWidth(`${pad}${theme.fg("dim", "└")} ${theme.fg("muted", summaryLine(d as AgentDetails))}${metaSuffix}`, usable, "…"),
        );
        return rows;
      }

      if (options.expanded && traces.length > 0) {
        rows.push(truncateToWidth(`${pad}${theme.fg("dim", "├ ")}${theme.fg("muted", "Tools")}`, usable, ""));
        for (const entry of traces) {
          const icon = traceStatusIcon(entry.status, options.isPartial, theme);
          const label = formatActivity(entry.name, entry.target) ?? entry.name;
          const dur =
            typeof entry.durationMs === "number" && entry.durationMs >= 200
              ? theme.fg("dim", ` · ${formatDuration(entry.durationMs)}`)
              : "";
          rows.push(truncateToWidth(`${pad}${theme.fg("dim", "│ ")}${icon} ${theme.fg("muted", label)}${dur}`, usable, "…"));
        }
        rows.push(`${pad}${theme.fg("dim", "│")}`);
      }

      const displayBody = typeof d.result === "string" && d.result.trim() ? d.result : body;
      const hint = !options.expanded && displayBody.trim() ? theme.fg("dim", ` · ${expandHint(context)}`) : "";
      const lead = "└";
      const idPart = options.expanded && d.agentId ? theme.fg("dim", ` · ${d.agentId}`) : "";
      const summaryRow = `${pad}${theme.fg("dim", lead)} ${theme.fg(color, summaryLine(d as AgentDetails))}${metaSuffix}${idPart}`;
      rows.push(
        hint && visibleWidth(`${summaryRow}${hint}`) <= usable
          ? `${summaryRow}${hint}`
          : truncateToWidth(summaryRow, usable, "…"),
      );

      if (!options.expanded || !displayBody.trim()) return rows;

      const bodyPad = `${pad}  `;
      const bodyWidth = Math.max(10, usable - visibleWidth(bodyPad));
      const rawLines = displayBody.replace(/\r\n?/g, "\n").trimEnd().split("\n");
      const capped = rawLines.slice(0, MAX_EXPANDED_LINES);
      const bodyColor = d.status === "error" ? "error" : "toolOutput";
      for (const line of capped) {
        for (const wrapped of wrapTextWithAnsi(theme.fg(bodyColor, line), bodyWidth)) {
          rows.push(truncateToWidth(`${bodyPad}${wrapped}`, usable, ""));
        }
      }
      if (rawLines.length > MAX_EXPANDED_LINES) {
        rows.push(
          truncateToWidth(`${bodyPad}${theme.fg("dim", `… ${rawLines.length - MAX_EXPANDED_LINES} more lines`)}`, usable, ""),
        );
      }
      return rows;
    },
  };
}

// ── Multi-agent team result renderer ─────────────────────────────────────────

function renderTurnRow(turn: TeamTurnSummary, pad: string, usable: number, theme: Theme): string {
  const vColor = verdictColor(turn.verdict);
  const badge = theme.fg(vColor, turn.verdict);
  const route = `${theme.fg("text", turn.from)}${theme.fg("dim", " → ")}${theme.fg("muted", turn.to)}`;
  const stats =
    turn.toolUses > 0 || turn.durationMs >= 1000
      ? theme.fg("dim", ` (${[turn.toolUses > 0 ? `${turn.toolUses} tools` : "", turn.durationMs >= 1000 ? formatDuration(turn.durationMs) : ""].filter(Boolean).join(" · ")})`)
      : "";
  const prefix = `${pad}${theme.fg("dim", "├")} ${theme.fg("success", "✓")} ${theme.fg("dim", `R${turn.round}`)} · ${route} · ${badge} · `;
  const avail = Math.max(12, usable - visibleWidth(prefix) - visibleWidth(stats));
  const summary = theme.fg("muted", oneLine(turn.summary, avail));
  return truncateToWidth(`${prefix}${summary}${stats}`, usable, "…");
}

export function renderTeamResult(
  result: AgentToolResult<unknown>,
  options: { expanded: boolean; isPartial: boolean },
  rawTheme: Theme,
  context?: ToolRenderContextLike,
): Component {
  const theme = safeTheme(rawTheme);
  const pad = " ".repeat(Math.max(0, context?.outputPad ?? 1));
  const body = result.content[0]?.type === "text" ? result.content[0].text : "";
  const rawDetails = result.details as
    | (Omit<Partial<TeamDetails>, "kind"> & { kind?: string; found?: boolean })
    | undefined;

  if (rawDetails?.kind === "team_message") {
    const state = spinnerStateOf(context);
    stopSpinner(state);
    state.visualStatus = rawDetails.found === false ? "error" : "completed";
    return {
      invalidate() {},
      render(width: number): string[] {
        const usable = viewportWidth(Math.max(1, width));
        const lines = body.replace(/\r\n?/g, "\n").trimEnd().split("\n");
        const color = rawDetails.found === false ? "error" : "muted";
        if (!options.expanded) {
          const hint = lines.length > 1 ? theme.fg("dim", ` · ${expandHint(context)}`) : "";
          const base = `${pad}${theme.fg("dim", "└")} ${theme.fg(color, oneLine(lines[0] || "Done", usable))}`;
          return [visibleWidth(`${base}${hint}`) <= usable ? `${base}${hint}` : truncateToWidth(base, usable, "…")];
        }
        const rows = [truncateToWidth(`${pad}${theme.fg("dim", "└")} ${theme.fg(color, lines[0] || "")}`, usable, "…")];
        const bodyPad = `${pad}  `;
        const bodyWidth = Math.max(10, usable - visibleWidth(bodyPad));
        for (const line of lines.slice(1, MAX_EXPANDED_LINES + 1)) {
          for (const wrapped of wrapTextWithAnsi(theme.fg("toolOutput", line), bodyWidth)) {
            rows.push(truncateToWidth(`${bodyPad}${wrapped}`, usable, ""));
          }
        }
        if (lines.length > MAX_EXPANDED_LINES + 1) {
          rows.push(
            truncateToWidth(`${bodyPad}${theme.fg("dim", `… ${lines.length - (MAX_EXPANDED_LINES + 1)} more lines`)}`, usable, ""),
          );
        }
        return rows;
      },
    };
  }

  const d = rawDetails;

  const state = spinnerStateOf(context);
  if (!options.isPartial) {
    stopSpinner(state);
    state.visualStatus =
      d?.status === "running" ? "background" : (d?.status ?? (context?.isError ? "error" : "completed"));
  } else {
    state.visualStatus = "running";
    scheduleSpinner(context);
  }

  return {
    invalidate() {},
    render(width: number): string[] {
      const usable = viewportWidth(Math.max(1, width));
      if (d?.kind !== "team" || !d.status) {
        return [truncateToWidth(`${pad}${theme.fg("dim", "└")} ${theme.fg("muted", oneLine(body || "Done", usable))}`, usable, "…")];
      }

      const turns = Array.isArray(d.turns) ? d.turns : [];
      const rows: string[] = [];

      if (d.status === "running") {
        const visible = options.expanded ? turns : turns.slice(-MAX_VISIBLE_TURNS);
        const hidden = Math.max(0, turns.length - visible.length);
        if (hidden > 0) {
          rows.push(truncateToWidth(`${pad}${theme.fg("dim", `├ … ${hidden} earlier post${hidden === 1 ? "" : "s"}`)}`, usable, "…"));
        }
        for (const turn of visible) {
          rows.push(renderTurnRow(turn, pad, usable, theme));
        }
        if (d.activeMember) {
          const act = formatActivity(d.activeTool, d.activeTarget);
          const actText = act ? `${act}…` : "thinking…";
          const activeIcon = theme.fg("accent", options.isPartial ? spinnerGlyph() : "●");
          rows.push(
            truncateToWidth(
              `${pad}${theme.fg("dim", "├")} ${activeIcon} ${theme.fg("dim", `R${Math.min((d.round ?? 0) + 1, d.maxRounds ?? 1)}`)} · ${theme.fg("text", d.activeMember)} · ${theme.fg("muted", actText)}`,
              usable,
              "…",
            ),
          );
        }
        const stats = `${d.toolUses ?? 0} tool use${d.toolUses === 1 ? "" : "s"} · ${formatDuration(d.durationMs ?? 0)} · /teams to watch live`;
        rows.push(truncateToWidth(`${pad}${theme.fg("dim", "└")} ${theme.fg("dim", stats)}`, usable, "…"));
        return rows;
      }

      const summaryColor =
        d.status === "error"
          ? "error"
          : d.status === "stopped" || d.status === "aborted"
            ? "dim"
            : d.status === "escalated" || d.status === "max_rounds"
              ? "warning"
              : "muted";

      if (!options.expanded) {
        const hint = theme.fg("dim", ` · ${expandHint(context)} · /teams`);
        const base = `${pad}${theme.fg("dim", "└")} ${theme.fg(summaryColor, teamSummaryLine(d as TeamDetails))}`;
        return [visibleWidth(`${base}${hint}`) <= usable ? `${base}${hint}` : truncateToWidth(base, usable, "…")];
      }

      // Expanded view: show full timeline + conclusion excerpt.
      const bodyPad = `${pad}  `;
      const bodyWidth = Math.max(10, usable - visibleWidth(bodyPad));
      for (const turn of turns) {
        rows.push(renderTurnRow(turn, pad, usable, theme));
        if (turn.content) {
          const preview = turn.content.replace(/\r\n?/g, "\n").trimEnd().split("\n").slice(0, 6);
          for (const line of preview) {
            for (const wrapped of wrapTextWithAnsi(theme.fg("toolOutput", line), Math.max(10, bodyWidth - 2))) {
              rows.push(truncateToWidth(`${pad}${theme.fg("dim", "│")}   ${wrapped}`, usable, ""));
            }
          }
          if (turn.content.split("\n").length > 6) {
            rows.push(truncateToWidth(`${pad}${theme.fg("dim", "│")}   ${theme.fg("dim", "… (/teams for full text)")}`, usable, ""));
          }
        }
      }

      rows.push(
        truncateToWidth(
          `${pad}${theme.fg("dim", "└")} ${theme.fg(summaryColor, teamSummaryLine(d as TeamDetails))}${d.teamId ? theme.fg("dim", ` · ${d.teamId}`) : ""}`,
          usable,
          "…",
        ),
      );
      return rows;
    },
  };
}

// ── Background live widget (agents + teams) ──────────────────────────────────

export class TeamWidget implements Component {
  private readonly theme: Theme;
  private animTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(
    private readonly tui: TUI,
    theme: Theme | undefined,
    private readonly getAgents: () => Agent[],
    private readonly isIdle: () => boolean,
    private readonly getTeams: () => AgentTeam[] = () => [],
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

  invalidate(): void {}

  dispose(): void {
    this.disposed = true;
    this.stopSpinner();
  }

  render(width: number): string[] {
    const agents = this.getAgents();
    const teams = this.getTeams();
    if (agents.length === 0 && teams.length === 0) {
      this.stopSpinner();
      return [];
    }

    const anyRunning = agents.some((a) => a.isRunning) || teams.some((t) => t.isRunning);
    if (anyRunning) this.scheduleSpinner();
    else this.stopSpinner();

    const safeWidth = Math.max(1, width);
    const theme = this.theme;
    const now = Date.now();
    const showEscHint = anyRunning && this.isIdle();
    const escHint = showEscHint ? theme.fg("dim", "esc to stop") : "";
    const escHintWidth = showEscHint ? visibleWidth(escHint) : 0;

    const lines: string[] = [];

    for (const team of teams) {
      const icon = statusIcon(team.status, theme);
      const label = `${theme.fg("accent", "[Team]")} ${theme.fg("text", team.topic)}`;
      const active = team.activeActivity;
      const activity = team.isRunning
        ? active
          ? `${active.member}${active.tool ? ` · ${formatActivity(active.tool, active.target)}` : " · thinking"}`
          : "Coordinating"
        : team.status === "consensus"
          ? "Consensus"
          : team.status === "aborted"
            ? "Stopped"
            : team.status === "error"
              ? `Error${team.error ? `: ${team.error}` : ""}`
              : team.status;
      const elapsed = (team.completedAt ?? now) - team.startedAt;
      const stats = theme.fg(
        "dim",
        ` · R${team.currentRound}/${team.maxRounds} · ${team.totalToolUses} tools · ${formatDuration(elapsed)} · ${team.id}`,
      );
      lines.push(
        ` ${icon} ${label}${theme.fg("dim", " · ")}${theme.fg(team.status === "error" ? "error" : "muted", activity)}${stats}`,
      );
    }

    for (const agent of agents) {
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
      lines.push(` ${icon} ${desc}${activityStyled}${stats}`);
    }

    return lines.map((left, index) => {
      if (index === 0 && showEscHint) {
        const gap = safeWidth - visibleWidth(left) - escHintWidth;
        if (gap >= 2) return `${left}${" ".repeat(gap)}${escHint}`;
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

// ── Completion notification message renderers ────────────────────────────────

export type NotificationDetails = AgentDetails & { id: string; resultPreview?: string };

export const renderAgentNotification: MessageRenderer<NotificationDetails> = (message, options, rawTheme) => {
  const theme = safeTheme(rawTheme);
  const d = message.details;
  const pad = " ".repeat(Math.max(0, options.outputPad ?? 1));
  const expandKey = options.keyText?.("app.tools.expand");
  const hintText = expandKey ? `${expandKey} to expand` : "ctrl+o to expand";

  return {
    invalidate() {},
    render(width: number): string[] {
      const usable = viewportWidth(Math.max(1, width));
      const status = d?.status ?? "completed";
      const icon = statusIcon(status, theme);
      const title = theme.bold(theme.fg("toolTitle", "Agent"));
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
      const hint = !options.expanded && hasPreview ? theme.fg("dim", ` · ${hintText}`) : "";
      const subPrefix = `${pad}${theme.fg("dim", "└")} `;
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
        for (const wrapped of wrapTextWithAnsi(theme.fg("toolOutput", raw), bodyWidth)) {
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

export type TeamNotificationDetails = TeamDetails & { id: string };

export const renderTeamNotification: MessageRenderer<TeamNotificationDetails> = (message, options, rawTheme) => {
  const theme = safeTheme(rawTheme);
  const d = message.details;
  const pad = " ".repeat(Math.max(0, options.outputPad ?? 1));
  const expandKey = options.keyText?.("app.tools.expand");
  const hintText = expandKey ? `${expandKey} to expand` : "ctrl+o to expand";

  return {
    invalidate() {},
    render(width: number): string[] {
      const usable = viewportWidth(Math.max(1, width));
      const status = d?.status ?? "completed";
      const icon = statusIcon(status, theme);
      const title = theme.bold(theme.fg("toolTitle", "Team"));
      const topic = d?.topic ? ` ${theme.fg("muted", d.topic)}` : "";
      const id = d?.id ?? d?.teamId;
      const idPart = id ? theme.fg("dim", ` · ${id}`) : "";
      const head = truncateToWidth(`${pad}${icon} ${title}${topic}${idPart}`, usable, "…");

      const summaryColor =
        status === "error" ? "error" : status === "stopped" ? "dim" : status === "escalated" || status === "max_rounds" ? "warning" : "muted";
      const summary = d?.status ? teamSummaryLine(d) : "Done";
      const hint = !options.expanded ? theme.fg("dim", ` · ${hintText} · /teams`) : "";
      const subPrefix = `${pad}${theme.fg("dim", "└")} `;
      const fullSub = `${subPrefix}${theme.fg(summaryColor, summary)}${hint}`;
      const rows = [head, visibleWidth(fullSub) <= usable ? fullSub : truncateToWidth(`${subPrefix}${theme.fg(summaryColor, summary)}`, usable, "…")];

      if (!options.expanded || !d?.turns?.length) return rows;
      for (const turn of d.turns) {
        rows.push(renderTurnRow(turn, pad, usable, theme));
      }
      return rows;
    },
  };
};
