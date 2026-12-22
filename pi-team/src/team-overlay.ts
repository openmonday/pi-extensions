/**
 * team-overlay.ts — interactive `/teams` overlay for watching live multi-agent
 * teams, inspecting per-member tool traces, and injecting user guidance.
 */

import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Markdown, matchesKey, stripTerminalSequences, type TUI, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatActivity, formatDuration, teamStatusLabel } from "#src/format";
import type { AgentTeam, TeamArchiveSnapshot, TeamMessage } from "#src/team";

export type TeamSource =
  | { kind: "live"; team: AgentTeam }
  | { kind: "archive"; snapshot: TeamArchiveSnapshot };

const SPINNER_INTERVAL_MS = 80;
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";

function sourceId(src: TeamSource): string {
  return src.kind === "live" ? src.team.id : src.snapshot.teamId;
}

function dropLastGrapheme(text: string): string {
  if (!text) return "";
  let lastStart = 0;
  for (const seg of GRAPHEME_SEGMENTER.segment(text)) {
    lastStart = seg.index;
  }
  return text.slice(0, lastStart);
}

/** Return the tail of `text` that fits within `maxWidth` terminal columns (grapheme-safe). */
function tailToWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (visibleWidth(text) <= maxWidth) return text;
  const graphemes = [...GRAPHEME_SEGMENTER.segment(text)].map((s) => s.segment);
  const budget = Math.max(0, maxWidth - 1); // reserve 1 col for leading `…`
  let used = 0;
  const kept: string[] = [];
  for (let i = graphemes.length - 1; i >= 0; i--) {
    const g = graphemes[i]!;
    const w = visibleWidth(g);
    if (used + w > budget) break;
    kept.push(g);
    used += w;
  }
  kept.reverse();
  return `…${kept.join("")}`;
}

function extractPasteOrText(data: string): string {
  if (data.startsWith(BRACKETED_PASTE_START)) {
    const inner = data.slice(
      BRACKETED_PASTE_START.length,
      data.endsWith(BRACKETED_PASTE_END) ? -BRACKETED_PASTE_END.length : undefined,
    );
    return stripTerminalSequences(inner).replace(/[\r\n]+/g, " ");
  }
  if (data.startsWith("\x1b")) return "";
  return data.replace(/[\r\n]+/g, " ");
}

function spinnerGlyph(now = Date.now()): string {
  return SPINNER_FRAMES[Math.floor(now / SPINNER_INTERVAL_MS) % SPINNER_FRAMES.length]!;
}

function safeTheme(theme: Theme | undefined): Theme {
  if (theme) return theme;
  const id = (_c: string, text: string) => text;
  return { fg: id, bg: id, bold: (t: string) => t } as unknown as Theme;
}

function verdictBadgeColor(verdict: string): "success" | "warning" | "error" | "accent" | "muted" {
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

export class TeamOverlay implements Component {
  private readonly theme: Theme;
  /** Track selection by stable team ID so source reordering never shifts focus. */
  private selectedId: string | undefined;
  private tab: "chat" | "activity" = "chat";
  private scrollOffset = 0;
  private followTail = true;
  private inputMode = false;
  private draftTeamId: string | undefined;
  private draft = "";
  private flash: string | undefined;
  private flashTimer: ReturnType<typeof setTimeout> | undefined;
  private animTimer: ReturnType<typeof setTimeout> | undefined;
  private unsubs: Array<() => void> = [];
  private disposed = false;

  constructor(
    private readonly tui: TUI,
    theme: Theme | undefined,
    private readonly getSources: () => TeamSource[],
    initialTeamId: string | undefined,
    private readonly done: () => void,
  ) {
    this.theme = safeTheme(theme);
    const sources = this.getSources();
    const match = initialTeamId ? sources.find((s) => sourceId(s) === initialTeamId) : undefined;
    const chosen = match ?? sources.at(-1);
    this.selectedId = chosen ? sourceId(chosen) : undefined;
    this.subscribeLive();
  }

  private subscribeLive(): void {
    for (const unsub of this.unsubs) unsub();
    this.unsubs = [];
    for (const src of this.getSources()) {
      if (src.kind === "live") {
        this.unsubs.push(
          src.team.onChange(() => {
            if (!this.disposed) this.tui.requestRender();
          }),
        );
      }
    }
  }

  private currentSource(): { source: TeamSource; index: number; total: number } | undefined {
    const sources = this.getSources();
    if (sources.length === 0) return undefined;
    let index = this.selectedId ? sources.findIndex((s) => sourceId(s) === this.selectedId) : -1;
    if (index < 0) {
      index = sources.length - 1;
      this.selectedId = sourceId(sources[index]!);
    }
    return { source: sources[index]!, index, total: sources.length };
  }

  private setFlash(text: string): void {
    this.flash = text;
    if (this.flashTimer) clearTimeout(this.flashTimer);
    this.flashTimer = setTimeout(() => {
      this.flash = undefined;
      if (!this.disposed) this.tui.requestRender();
    }, 2500);
    this.flashTimer.unref?.();
    this.tui.requestRender();
  }

  private scheduleSpinner(): void {
    if (this.disposed || this.animTimer) return;
    this.animTimer = setTimeout(() => {
      this.animTimer = undefined;
      if (!this.disposed) this.tui.requestRender();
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
    if (this.flashTimer) clearTimeout(this.flashTimer);
    for (const unsub of this.unsubs) unsub();
    this.unsubs = [];
  }

  handleInput(data: string): void {
    if (this.inputMode) {
      if (matchesKey(data, "escape")) {
        this.inputMode = false;
        this.draftTeamId = undefined;
        this.draft = "";
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, "enter")) {
        const text = this.draft.trim();
        if (!text) {
          this.inputMode = false;
          this.draftTeamId = undefined;
          this.draft = "";
          this.tui.requestRender();
          return;
        }
        const ok = this.submitUserNote(text);
        if (ok) {
          this.inputMode = false;
          this.draftTeamId = undefined;
          this.draft = "";
        }
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, "backspace")) {
        this.draft = dropLastGrapheme(this.draft);
        this.tui.requestRender();
        return;
      }
      const clean = extractPasteOrText(data);
      if (clean) {
        this.draft += clean;
        this.tui.requestRender();
      }
      return;
    }

    if (matchesKey(data, "escape") || data === "q") {
      this.done();
      return;
    }
    if (matchesKey(data, "tab")) {
      this.tab = this.tab === "chat" ? "activity" : "chat";
      this.scrollOffset = 0;
      this.followTail = this.tab === "chat";
      this.tui.requestRender();
      return;
    }
    if (data === "[" || data === "]") {
      const sources = this.getSources();
      if (sources.length > 1) {
        const cur = this.currentSource();
        const idx = cur ? cur.index : sources.length - 1;
        const nextIdx = (idx + (data === "]" ? 1 : -1) + sources.length) % sources.length;
        this.selectedId = sourceId(sources[nextIdx]!);
        this.scrollOffset = 0;
        this.followTail = true;
        this.tui.requestRender();
      }
      return;
    }
    if (data === "m") {
      const cur = this.currentSource();
      if (cur?.source.kind === "live" && cur.source.team.isAcceptingSteer) {
        this.inputMode = true;
        this.draftTeamId = cur.source.team.id;
        this.draft = "";
        this.tui.requestRender();
      } else {
        this.setFlash("Team is not running — use steer_team to continue it.");
      }
      return;
    }
    if (matchesKey(data, "up") || data === "k") {
      this.followTail = false;
      this.scrollOffset = Math.max(0, this.scrollOffset - 1);
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "down") || data === "j") {
      this.scrollOffset += 1;
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "pageUp") || data === "b") {
      this.followTail = false;
      this.scrollOffset = Math.max(0, this.scrollOffset - 10);
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "pageDown") || data === "f" || data === " ") {
      this.scrollOffset += 10;
      this.tui.requestRender();
      return;
    }
    if (data === "g" || matchesKey(data, "home")) {
      this.followTail = false;
      this.scrollOffset = 0;
      this.tui.requestRender();
      return;
    }
    if (data === "G" || matchesKey(data, "end")) {
      this.followTail = true;
      this.tui.requestRender();
    }
  }

  private submitUserNote(raw: string): boolean {
    const targetId = this.draftTeamId ?? this.selectedId;
    const src = this.getSources().find((s) => sourceId(s) === targetId);
    if (src?.kind !== "live" || !src.team.isAcceptingSteer) {
      // Preserve draft so user can copy or inspect it; Esc cancels explicitly.
      this.setFlash("Team already finished (Esc to discard draft).");
      return false;
    }

    let target = "all";
    let body = raw;
    if (raw.startsWith("@")) {
      const mention = raw.match(/^@([\w-]+)(?:\s+([\s\S]+))?$/);
      if (!mention) {
        this.setFlash(`Invalid @mention. Use @${src.team.memberOrder[0] ?? "name"} <msg> or @team <msg>.`);
        return false;
      }
      const [, handle, rest] = mention;
      const lower = handle!.toLowerCase();
      if (lower === "team" || lower === "all") {
        target = "all";
        body = (rest ?? "").trim();
      } else if (src.team.members.has(handle!)) {
        target = handle!;
        body = (rest ?? "").trim();
      } else {
        // Never silently broadcast an unknown @mention; preserve the draft so user can fix the typo.
        this.setFlash(`Unknown @${handle}. Members: ${src.team.memberOrder.join(", ")} (or @team)`);
        return false;
      }
      if (!body) {
        this.setFlash("Message text cannot be empty.");
        return false;
      }
    }

    const ok = src.team.steer("user", body, target);
    this.setFlash(ok ? `Sent to ${target === "all" ? "@team" : `@${target}`}` : "Could not deliver message.");
    return true;
  }

  private renderMessageBlock(msg: TeamMessage, width: number): string[] {
    const theme = this.theme;
    const rows: string[] = [];
    const badge = theme.fg(verdictBadgeColor(msg.verdict), `[${msg.verdict}]`);
    const who =
      msg.from === "user" || msg.from === "lead"
        ? theme.bold(theme.fg("accent", msg.from))
        : theme.bold(theme.fg("text", msg.from));
    const route = `${who}${theme.fg("dim", " → ")}${theme.fg("muted", msg.to)}`;
    const meta = [
      msg.model,
      msg.toolUses > 0 ? `${msg.toolUses} tools` : "",
      msg.durationMs >= 1000 ? formatDuration(msg.durationMs) : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const header = `${theme.fg("dim", `#${msg.seq} R${msg.round}`)} ${route} ${badge}${meta ? theme.fg("dim", ` · ${meta}`) : ""}`;
    rows.push(truncateToWidth(header, width, "…"));

    const innerWidth = Math.max(1, width - 2);
    try {
      const md = new Markdown(msg.content, 0, 0, getMarkdownTheme());
      for (const line of md.render(innerWidth)) {
        rows.push(truncateToWidth(`  ${line}`, width, ""));
      }
    } catch {
      for (const raw of msg.content.replace(/\r\n?/g, "\n").split("\n")) {
        for (const wrapped of wrapTextWithAnsi(theme.fg("toolOutput", raw), innerWidth)) {
          rows.push(truncateToWidth(`  ${wrapped}`, width, ""));
        }
      }
    }
    rows.push("");
    return rows;
  }

  private renderChatBody(messages: readonly TeamMessage[], isRunning: boolean, width: number): string[] {
    const theme = this.theme;
    if (messages.length === 0) {
      return [theme.fg("dim", isRunning ? `${spinnerGlyph()} Waiting for the first post…` : "No messages in this team.")];
    }
    const rows: string[] = [];
    for (const msg of messages) {
      rows.push(...this.renderMessageBlock(msg, width));
    }
    return rows;
  }

  private renderActivityBody(src: TeamSource, width: number): string[] {
    const theme = this.theme;
    const rows: string[] = [];
    if (src.kind === "archive") {
      for (const p of src.snapshot.participants) {
        const meta = [p.mode ? `mode:${p.mode}` : "", p.model, p.thinking].filter(Boolean).join(" · ");
        rows.push(truncateToWidth(`${theme.bold(theme.fg("text", p.name))}${meta ? theme.fg("dim", ` · ${meta}`) : ""}`, width, "…"));
        rows.push(truncateToWidth(`  ${theme.fg("muted", p.role)}`, width, "…"));
        rows.push("");
      }
      return rows;
    }

    for (const member of src.team.members.values()) {
      const running = member.agent.isRunning;
      const hasRun =
        member.initialized ||
        member.posts > 0 ||
        member.agent.totalToolUses > 0 ||
        member.agent.completedAt !== undefined;
      const icon = running
        ? theme.fg("accent", spinnerGlyph())
        : member.agent.status === "error"
          ? theme.fg("error", "✗")
          : member.agent.status === "aborted" || !hasRun
            ? theme.fg("dim", "○")
            : theme.fg("success", "✓");
      const meta = [
        member.config.mode ? `mode:${member.config.mode}` : "",
        member.agent.model?.id ?? member.config.model?.id,
        member.agent.thinkingLevel,
        `${member.agent.totalToolUses} tools`,
        `${member.posts} posts`,
      ]
        .filter(Boolean)
        .join(" · ");
      rows.push(truncateToWidth(`${icon} ${theme.bold(theme.fg("text", member.config.name))}${theme.fg("dim", ` · ${meta}`)}`, width, "…"));
      rows.push(truncateToWidth(`  ${theme.fg("muted", member.config.role)}`, width, "…"));
      if (member.agent.recentTools.length > 0) {
        for (const trace of member.agent.recentTools) {
          const tIcon =
            trace.status === "error"
              ? theme.fg("error", "✗")
              : trace.status === "running"
                ? running
                  ? theme.fg("accent", spinnerGlyph())
                  : theme.fg("dim", "○")
                : theme.fg("success", "✓");
          const label = formatActivity(trace.name, trace.target) ?? trace.name;
          const dur =
            typeof trace.durationMs === "number" && trace.durationMs >= 200
              ? theme.fg("dim", ` · ${formatDuration(trace.durationMs)}`)
              : "";
          rows.push(truncateToWidth(`  ${theme.fg("dim", "├")} ${tIcon} ${theme.fg("muted", label)}${dur}`, width, "…"));
        }
      } else {
        const statusText = running
          ? "Thinking…"
          : member.agent.status === "error"
            ? `Error${member.agent.error ? `: ${member.agent.error}` : ""}`
            : member.agent.status === "aborted"
              ? "Stopped"
              : "Idle";
        rows.push(truncateToWidth(`  ${theme.fg("dim", statusText)}`, width, "…"));
      }
      rows.push("");
    }
    return rows;
  }

  private renderInputFooter(innerWidth: number): string {
    const theme = this.theme;
    const prompt = innerWidth >= 44 ? "Message (@name/@team): " : innerWidth >= 20 ? "Msg: " : "> ";
    const cursor = "▏";
    const draftBudget = Math.max(0, innerWidth - visibleWidth(prompt) - visibleWidth(cursor));
    const visibleDraft = tailToWidth(this.draft, draftBudget);
    return `${theme.fg("accent", prompt)}${theme.fg("text", visibleDraft)}${theme.fg("accent", cursor)}`;
  }

  render(width: number): string[] {
    const theme = this.theme;
    const cur = this.currentSource();
    const safeWidth = Math.max(1, width);
    const termRows = this.tui.terminal?.rows ?? 36;
    const overlayMaxRows = Math.max(1, Math.floor(termRows * 0.85));

    // Ultra-narrow fallback: never exceed requested `width`, while keeping active input visible.
    if (safeWidth < 6) {
      this.stopSpinner();
      if (this.inputMode) {
        const cursor = "▏";
        const budget = Math.max(0, safeWidth - visibleWidth(cursor));
        const visibleDraft = tailToWidth(this.draft, budget);
        return [truncateToWidth(`${theme.fg("text", visibleDraft)}${theme.fg("accent", cursor)}`, safeWidth, "")];
      }
      return [truncateToWidth(cur ? "Team" : "None", safeWidth, "")];
    }

    const innerWidth = safeWidth - 4;
    const border = (s: string) => theme.fg("borderMuted", s);
    const top = border(`╭${"─".repeat(safeWidth - 2)}╮`);
    const sep = border(`├${"─".repeat(safeWidth - 2)}┤`);
    const bottom = border(`╰${"─".repeat(safeWidth - 2)}╯`);
    const frameLine = (content: string) => {
      const clipped = truncateToWidth(content, innerWidth, "…");
      const pad = Math.max(0, innerWidth - visibleWidth(clipped));
      return `${border("│")} ${clipped}${" ".repeat(pad)} ${border("│")}`;
    };

    if (!cur) {
      this.stopSpinner();
      return [
        top,
        frameLine(theme.bold(theme.fg("toolTitle", "Agent Teams"))),
        sep,
        frameLine(theme.fg("dim", "No agent teams in this session yet. Use /team or the team tool.")),
        sep,
        frameLine(theme.fg("dim", "Esc close")),
        bottom,
      ].slice(0, overlayMaxRows);
    }

    const { source: src, index: selectedIdx, total: sourceCount } = cur;
    const isRunning = src.kind === "live" && src.team.isRunning;
    if (isRunning) this.scheduleSpinner();
    else this.stopSpinner();

    const id = sourceId(src);
    const topic = src.kind === "live" ? src.team.topic : src.snapshot.topic;
    const status = src.kind === "live" ? src.team.status : src.snapshot.status;
    const round = src.kind === "live" ? src.team.currentRound : src.snapshot.rounds;
    const maxRounds = src.kind === "live" ? src.team.maxRounds : src.snapshot.maxRounds;
    const messages = src.kind === "live" ? src.team.messages : src.snapshot.messages;

    const statusBadge = isRunning
      ? theme.fg("accent", `${spinnerGlyph()} ${teamStatusLabel("running", round, maxRounds)}`)
      : theme.fg(status === "consensus" ? "success" : status === "error" ? "error" : "warning", teamStatusLabel(status, round, maxRounds));
    const switcher = sourceCount > 1 ? theme.fg("dim", ` [${selectedIdx + 1}/${sourceCount}]`) : "";
    const titleLine = `${theme.bold(theme.fg("toolTitle", "Team"))} ${theme.fg("text", topic)} ${theme.fg("dim", `(${id})`)} · ${statusBadge}${switcher}`;

    const participantsLine =
      src.kind === "live"
        ? [...src.team.members.values()]
            .map((m) => {
              const dot = m.agent.isRunning ? theme.fg("accent", spinnerGlyph()) : theme.fg("dim", "○");
              const model = m.agent.model?.id ?? m.config.model?.id;
              return `${dot} ${theme.fg("text", m.config.name)}${model ? theme.fg("dim", `(${model})`) : ""}`;
            })
            .join(theme.fg("dim", "  "))
        : src.snapshot.participants
            .map((p) => `${theme.fg("text", p.name)}${p.model ? theme.fg("dim", `(${p.model})`) : ""}`)
            .join(theme.fg("dim", "  "));

    const tabLine =
      this.tab === "chat"
        ? `${theme.bold(theme.fg("accent", "[Chat]"))} ${theme.fg("dim", "Activity")}`
        : `${theme.fg("dim", "Chat")} ${theme.bold(theme.fg("accent", "[Activity]"))}`;

    // Check required rows including optional input-validation row so framed layouts never clip.
    const showInputFlashRow = this.inputMode && Boolean(this.flash);
    const minCompactRows = 5 + (showInputFlashRow ? 1 : 0);

    // Ultra-short terminal: drop decorative borders and prioritize the active input/footer.
    if (overlayMaxRows < minCompactRows) {
      const footerLine = this.inputMode
        ? this.renderInputFooter(safeWidth)
        : this.flash
          ? theme.fg("accent", this.flash)
          : theme.fg("dim", `Team ${topic} (${id}) · ${isRunning ? "m msg · " : ""}Esc close`);
      if (overlayMaxRows === 1) {
        return [truncateToWidth(footerLine, safeWidth, "…")];
      }
      const out = [truncateToWidth(titleLine, safeWidth, "…")];
      if (showInputFlashRow && overlayMaxRows >= 3) {
        out.push(truncateToWidth(theme.fg("warning", this.flash!), safeWidth, "…"));
      }
      out.push(truncateToWidth(footerLine, safeWidth, "…"));
      return out.slice(0, overlayMaxRows);
    }

    const compact = overlayMaxRows < (showInputFlashRow ? 10 : 9);
    const framingRows = (compact ? 5 : 7) + (showInputFlashRow ? 1 : 0);
    const maxBodyLines = Math.max(1, Math.min(28, overlayMaxRows - framingRows));

    const allBody =
      this.tab === "chat"
        ? this.renderChatBody(messages, isRunning, innerWidth)
        : this.renderActivityBody(src, innerWidth);

    const maxOffset = Math.max(0, allBody.length - maxBodyLines);
    if (this.followTail) {
      this.scrollOffset = maxOffset;
    } else if (this.scrollOffset >= maxOffset) {
      this.scrollOffset = maxOffset;
      this.followTail = true;
    }

    const slice = allBody.slice(this.scrollOffset, this.scrollOffset + maxBodyLines);
    const minFill = Math.min(maxBodyLines, compact ? 1 : Math.max(4, allBody.length));
    while (slice.length < minFill) slice.push("");

    const scrollInfo =
      allBody.length > maxBodyLines ? theme.fg("dim", `${this.scrollOffset + 1}-${Math.min(allBody.length, this.scrollOffset + slice.length)}/${allBody.length} · `) : "";

    const footerLine = this.inputMode
      ? this.renderInputFooter(innerWidth)
      : this.flash
        ? theme.fg("accent", this.flash)
        : `${scrollInfo}${theme.fg("dim", `↑↓ scroll · Tab view · ${isRunning ? "m message · " : ""}${sourceCount > 1 ? "[/] switch · " : ""}Esc close`)}`;

    const flashRows = showInputFlashRow ? [frameLine(theme.fg("warning", this.flash!))] : [];

    if (compact) {
      return [
        top,
        frameLine(titleLine),
        ...slice.map(frameLine),
        ...flashRows,
        frameLine(footerLine),
        bottom,
      ];
    }

    return [
      top,
      frameLine(titleLine),
      frameLine(`${participantsLine}  ${tabLine}`),
      sep,
      ...slice.map(frameLine),
      sep,
      ...flashRows,
      frameLine(footerLine),
      bottom,
    ];
  }
}
