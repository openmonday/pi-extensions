/** Pure helpers for pi-notify (no pi or process side effects). */

export const DEFAULT_THRESHOLD_MS = 10_000;

/** PI_NOTIFY_THRESHOLD is in seconds; invalid/missing values fall back to the default. */
export function parseThreshold(value: string | undefined): number {
  const n = Number(value);
  return value !== undefined && value.trim() !== "" && Number.isFinite(n) && n >= 0 ? n * 1000 : DEFAULT_THRESHOLD_MS;
}

export function isDisabled(value: string | undefined): boolean {
  return value !== undefined && /^(1|true|yes|on)$/i.test(value.trim());
}

/** First non-empty line, whitespace-collapsed, truncated with an ellipsis. */
export function firstLine(text: string, max = 120): string {
  const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== "") ?? "";
  const clean = line.replace(/\s+/g, " ");
  return clean.length > max ? clean.slice(0, max - 1).trimEnd() + "…" : clean;
}

type Msg = { role?: string; content?: unknown };

/** Text of the last assistant message that has any text content. */
export function lastAssistantText(messages: readonly unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as Msg;
    if (m?.role !== "assistant") continue;
    const c = m.content;
    const text = typeof c === "string"
      ? c
      : Array.isArray(c)
        ? c.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n")
        : "";
    if (text.trim()) return text;
  }
  return "";
}

/** AppleScript string literal: escape backslashes and quotes; strip control chars. */
export function appleScriptString(s: string): string {
  return '"' + s.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

export function osascriptArgs(title: string, body: string): string[] {
  return ["-e", `display notification ${appleScriptString(body)} with title ${appleScriptString(title)}`];
}

/** Strip characters that could terminate or inject into an OSC sequence. */
export function oscSafe(s: string): string {
  return s.replace(/[\x00-\x1f\x7f-\x9f;]/g, " ");
}

/** OSC 777 (Ghostty, WezTerm, urxvt), OSC 9 (iTerm2, Windows Terminal), then BEL. */
export function terminalSequence(title: string, body: string): string {
  const t = oscSafe(title);
  const b = oscSafe(body);
  return `\x1b]777;notify;${t};${b}\x07\x1b]9;${t}: ${b}\x07\x07`;
}

/** First `count` non-empty lines (whitespace-collapsed, markdown fences dropped), joined by newlines, capped at `max` chars. */
export function bodyLines(text: string, count = 3, max = 240): string {
  const lines = text.split(/\r?\n/).map((l) => l.trim().replace(/\s+/g, " ")).filter((l) => l !== "" && !l.startsWith("```")).slice(0, count);
  const joined = lines.join("\n");
  return joined.length > max ? joined.slice(0, max - 1).trimEnd() + "…" : joined;
}

const TERM_BUNDLES: Record<string, string> = {
  "Apple_Terminal": "com.apple.Terminal",
  "iTerm.app": "com.googlecode.iterm2",
  "ghostty": "com.mitchellh.ghostty",
  "WezTerm": "com.github.wez.wezterm",
  "vscode": "com.microsoft.VSCode",
  "zed": "dev.zed.Zed",
  "WarpTerminal": "dev.warp.Warp-Stable",
  "kitty": "net.kovidgoyal.kitty",
  "Alacritty": "org.alacritty",
};

/** Bundle id of the macOS app hosting this terminal: __CFBundleIdentifier (set by LaunchServices), else TERM_PROGRAM. */
export function terminalBundleId(env: Record<string, string | undefined>): string | undefined {
  const id = env.__CFBundleIdentifier?.trim();
  if (id) return id;
  return env.TERM_PROGRAM ? TERM_BUNDLES[env.TERM_PROGRAM] : undefined;
}

/** Parse `lsappinfo info -only bundleID <asn>` output. */
export function parseLsappinfoBundle(output: string): string | undefined {
  return /(?:bundleID|CFBundleIdentifier)"?\s*=\s*"([^"]+)"/i.exec(output)?.[1];
}

/**
 * Whether to notify. `focused` is true/false when detection worked, undefined otherwise.
 * An explicit threshold always applies; without one, unfocused → notify at once, unknown → default threshold.
 */
export function shouldNotify(elapsedMs: number, focused: boolean | undefined, explicitThresholdMs: number | undefined): boolean {
  if (focused === true) return false;
  const threshold = explicitThresholdMs ?? (focused === false ? 0 : DEFAULT_THRESHOLD_MS);
  return elapsedMs >= threshold;
}

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** Replace the home directory prefix with `~`. */
export function tildePath(path: string, home: string | undefined): string {
  return home && (path === home || path.startsWith(home + "/")) ? "~" + path.slice(home.length) : path;
}

/** Count tool calls in assistant messages and whether the last assistant message ended in an error. */
export function runStats(messages: readonly unknown[]): { tools: number; error: boolean } {
  let tools = 0;
  let error = false;
  for (const raw of messages) {
    const m = raw as Msg & { stopReason?: string };
    if (m?.role !== "assistant") continue;
    if (Array.isArray(m.content)) tools += m.content.filter((p) => p?.type === "toolCall").length;
    error = m.stopReason === "error";
  }
  return { tools, error };
}

/** Short, glanceable toast body: where, which model, how much work. No reply text. */
export function summaryBody(info: { cwd: string; model?: string; tools: number; status?: string }): string {
  const work = [info.model, info.tools ? `${info.tools} tool call${info.tools === 1 ? "" : "s"}` : undefined].filter(Boolean).join(" · ");
  return [info.status, info.cwd, work].filter(Boolean).join("\n");
}
