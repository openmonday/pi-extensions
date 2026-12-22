/**
 * subagent.ts — one subagent: a child AgentSession plus its run state.
 *
 * A Subagent owns its session for the lifetime of the parent session, so it can
 * be resumed or steered after (or while) it runs.
 */

import type { Model } from "@earendil-works/pi-ai";
import type { AgentSession, AgentSessionEvent, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type ChildSessionOptions, formatInheritedPrompt, shutdownAndDisposeSession } from "#src/child-session";
import type { ThinkingLevel } from "#src/model";

export type SubagentStatus = "running" | "completed" | "aborted" | "error";
export type BackgroundReason = "explicit" | "user_message";

export interface ToolTraceEntry {
  name: string;
  target?: string;
  status: "running" | "done" | "error";
  startedAt: number;
  durationMs?: number;
}

const MAX_RECENT_TOOLS = 6;
const SHELL_TOOLS = new Set(["bash", "sh", "zsh", "powershell", "pwsh", "cmd"]);
const BASH_SKIP_RE =
  /^(?:#|set(?:\s|$)|cd(?:\s|$)|export(?:\s|$)|(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=|(?:\{|\}|\bdo\b|\bdone\b|\bthen\b|\bfi\b|\besac\b)$)/;

function extractLastAssistantText(messages: readonly unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as { role?: unknown; content?: unknown } | undefined;
    if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
    const text = msg.content
      .filter((b): b is { type: "text"; text: string } => Boolean(b) && typeof b === "object" && (b as { type?: unknown }).type === "text")
      .map((b) => String(b.text ?? ""))
      .join("")
      .trim();
    if (text) return text;
  }
  return "";
}

function clipOneLine(value: string, max = 56): string {
  const clean = value.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function compactPath(raw: string): string {
  const clean = clipOneLine(raw, 200);
  if (clean.length <= 44) return clean;
  const parts = clean.split(/[\\/]/).filter(Boolean);
  if (parts.length >= 2) {
    const tail = parts.slice(-2).join("/");
    if (tail.length <= 42) return `…/${tail}`;
  }
  return `…${clean.slice(-43)}`;
}

/** Extract a concise, human-scannable target string from a child tool's arguments. */
export function extractToolTarget(toolName: string, rawArgs: unknown): string | undefined {
  if (!rawArgs || typeof rawArgs !== "object") return undefined;
  const args = rawArgs as Record<string, unknown>;
  const lower = toolName.toLowerCase();

  if (lower === "read" || lower === "edit" || lower === "write") {
    const p = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : "";
    return p ? compactPath(p) : undefined;
  }
  if (SHELL_TOOLS.has(lower) && typeof args.command === "string") {
    const lines = args.command
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const line = lines.find((l) => !BASH_SKIP_RE.test(l)) ?? lines[0] ?? "";
    return clipOneLine(line, 52) || undefined;
  }
  if ((lower === "grep" || lower === "find") && typeof args.pattern === "string") {
    const pat = clipOneLine(args.pattern, 32);
    const scope = typeof args.path === "string" && args.path ? ` in ${compactPath(args.path)}` : "";
    return pat ? `"${pat}"${scope}` : undefined;
  }
  if (lower === "web_search") {
    const q = typeof args.query === "string" ? args.query : Array.isArray(args.queries) ? args.queries[0] : undefined;
    return typeof q === "string" ? clipOneLine(q, 48) || undefined : undefined;
  }
  if (lower === "fetch_content") {
    const u = typeof args.url === "string" ? args.url : Array.isArray(args.urls) ? args.urls[0] : undefined;
    return typeof u === "string" ? clipOneLine(u, 48) || undefined : undefined;
  }
  for (const key of ["path", "file_path", "command", "query", "url", "description", "library", "name", "id"] as const) {
    const v = args[key];
    if (typeof v === "string" && v.trim()) {
      return key === "path" || key === "file_path" ? compactPath(v) : clipOneLine(v, 48);
    }
  }
  return undefined;
}

/** Creates the child session; injected so the record logic is testable. */
export type SessionFactory = (opts: ChildSessionOptions) => Promise<AgentSession>;

export interface SubagentInit {
  id: string;
  name?: string;
  description: string;
  model: Model<any> | undefined;
  thinking: ThinkingLevel | undefined;
  inheritContext: boolean;
  systemPromptOverride?: string;
  allowedTools?: readonly string[];
  customTools?: ToolDefinition<any, any>[];
  promptNote?: string;
  /** Skip wrapping the first inherited prompt with single-subagent instructions (e.g. room participants wrap their own). */
  skipInheritedWrap?: boolean;
  background: boolean;
  createSession: SessionFactory;
}

export class Subagent {
  readonly id: string;
  readonly name: string | undefined;
  description: string;
  background: boolean;
  backgroundReason: BackgroundReason | undefined;
  status: SubagentStatus = "running";
  result = "";
  error: string | undefined;
  startedAt = Date.now();
  completedAt: number | undefined;
  toolUses = 0;
  /** Cumulative tool uses across all runs of this subagent (useful for multi-round rooms). */
  totalToolUses = 0;
  /** Latest tool the child started, for live progress. */
  activity: string | undefined;
  /** Compact target/argument summary for the active tool. */
  activityTarget: string | undefined;
  /** Timestamp when the current active tool started. */
  activityStartedAt: number | undefined;
  /** Ring buffer of recent child tool executions for live UI and status reports. */
  recentTools: ToolTraceEntry[] = [];
  /** Whether the parent already received this run's result (no notification needed). */
  delivered = false;
  /** Settles when the current run ends; never rejects. */
  done: Promise<void> = Promise.resolve();

  private session: AgentSession | undefined;
  private sessionPromise: Promise<AgentSession> | undefined;
  private hasAcceptedAnyPrompt = false;
  private acceptedCurrentRun = false;
  private abortRequested = false;
  private listeners = new Set<() => void>();
  private activeTools = new Map<string, ToolTraceEntry>();
  private turnEndListeners = new Set<() => void>();
  private userMessageListeners = new Set<(text: string) => void>();

  constructor(private readonly init: SubagentInit) {
    this.id = init.id;
    this.name = init.name;
    this.description = init.description;
    this.background = init.background;
    this.backgroundReason = init.background ? "explicit" : undefined;
  }

  get isRunning(): boolean {
    return this.status === "running";
  }

  /** Whether the child session has been created and accepted at least one prompt across its lifetime. */
  get hasSession(): boolean {
    return this.session !== undefined && this.hasAcceptedAnyPrompt;
  }

  /** Whether the most recent `run()` invocation was actually accepted into the model loop (not swallowed). */
  get acceptedLastRun(): boolean {
    return this.acceptedCurrentRun;
  }

  get model(): Model<any> | undefined {
    return this.session?.model ?? this.init.model;
  }

  get thinkingLevel(): ThinkingLevel | undefined {
    return (this.session?.thinkingLevel as ThinkingLevel | undefined) ?? this.init.thinking;
  }

  /** Subscribe to progress changes; returns an unsubscribe function. */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed(): void {
    for (const fn of this.listeners) fn();
  }

  /** Promote a running foreground subagent to background without interrupting it. */
  moveToBackground(reason: BackgroundReason = "user_message"): boolean {
    if (!this.isRunning) return false;
    this.background = true;
    this.backgroundReason = reason;
    this.changed();
    return true;
  }

  /** Remove the finished run from the widget whether pushed or explicitly fetched. */
  markDelivered(): void {
    if (this.delivered) return;
    this.delivered = true;
    if (this.background) this.changed();
  }

  run(prompt: string): Promise<void> {
    this.status = "running";
    this.backgroundReason = this.background ? "explicit" : undefined;
    this.startedAt = Date.now();
    this.toolUses = 0;
    this.result = "";
    this.error = undefined;
    this.completedAt = undefined;
    this.activity = undefined;
    this.activityTarget = undefined;
    this.activityStartedAt = undefined;
    this.recentTools = [];
    this.activeTools.clear();
    this.acceptedCurrentRun = false;
    this.abortRequested = false;
    this.delivered = false;
    this.done = this.execute(prompt);
    this.changed();
    return this.done;
  }

  private async execute(prompt: string): Promise<void> {
    let unsubscribe: (() => void) | undefined;
    // Elapsed time is derived on render, so tick while running; otherwise the
    // runtime only refreshes when the child happens to start or finish a tool.
    const ticker = setInterval(() => this.changed(), 1000);
    ticker.unref?.();
    try {
      this.sessionPromise ??= this.init.createSession({
        isCancelled: () => this.abortRequested,
        model: this.init.model,
        thinking: this.init.thinking,
        inheritContext: this.init.inheritContext,
        ...(this.init.systemPromptOverride !== undefined ? { systemPromptOverride: this.init.systemPromptOverride } : {}),
        ...(this.init.allowedTools !== undefined ? { allowedTools: this.init.allowedTools } : {}),
        ...(this.init.customTools !== undefined ? { customTools: this.init.customTools } : {}),
        ...(this.init.promptNote !== undefined ? { promptNote: this.init.promptNote } : {}),
      });
      const session = await this.sessionPromise;
      this.session = session;
      unsubscribe = session.subscribe((event) => {
        if (this.abortRequested && (event.type === "agent_start" || event.type === "turn_start")) void session.abort();
        this.onEvent(event);
      });
      if (this.abortRequested) {
        this.status = "aborted";
        return;
      }
      const effectivePrompt =
        this.init.inheritContext && !this.hasAcceptedAnyPrompt && !this.init.skipInheritedWrap
          ? formatInheritedPrompt(prompt)
          : prompt;
      const startMessageCount = session.messages.length;
      // Never expand slash/extension commands inside delegated prompts so text like "/discuss ..."
      // cannot trigger parent-level commands or unintended nested work.
      await session.prompt(effectivePrompt, {
        expandPromptTemplates: false,
        preflightResult: (state) => {
          if (state === "started" && this.abortRequested) void session.abort();
        },
      });
      const runMessages = session.messages.slice(startMessageCount);
      if (runMessages.length > 0) {
        this.acceptedCurrentRun = true;
        this.hasAcceptedAnyPrompt = true;
      }
      const last = [...runMessages].reverse().find((m) => m.role === "assistant");
      const fromRun = extractLastAssistantText(runMessages);
      // Only fall back to session.getLastAssistantText() when this run produced a normal
      // non-empty assistant stop (e.g. lightweight test mocks whose messages[] omits text blocks).
      const hasNormalStop = last?.role === "assistant" && last.stopReason !== "error" && last.stopReason !== "aborted";
      this.result = fromRun || (hasNormalStop ? (session.getLastAssistantText()?.trim() ?? "") : "");
      if (this.abortRequested || (last?.role === "assistant" && last.stopReason === "aborted")) {
        this.status = "aborted";
      } else if (last?.role === "assistant" && last.stopReason === "error") {
        this.status = "error";
        this.error = last.errorMessage || "provider error";
      } else if (!this.acceptedCurrentRun) {
        this.status = "error";
        this.error = "Prompt was consumed without starting a model turn.";
      } else {
        this.status = "completed";
      }
    } catch (err) {
      if (!this.session) this.sessionPromise = undefined;
      this.status = this.abortRequested ? "aborted" : "error";
      this.error = err instanceof Error ? err.message : String(err);
    } finally {
      clearInterval(ticker);
      unsubscribe?.();
      const now = Date.now();
      for (const entry of this.activeTools.values()) {
        entry.status = this.status === "completed" ? "done" : "error";
        entry.durationMs = now - entry.startedAt;
      }
      this.activeTools.clear();
      this.activity = undefined;
      this.activityTarget = undefined;
      this.activityStartedAt = undefined;
      this.completedAt = now;
      this.changed();
    }
  }

  private syncActiveTool(): void {
    let latest: ToolTraceEntry | undefined;
    for (const entry of this.activeTools.values()) latest = entry;
    this.activity = latest?.name;
    this.activityTarget = latest?.target;
    this.activityStartedAt = latest?.startedAt;
  }

  /** Subscribe to child agent turn boundaries (e.g. to reset per-turn posting state). */
  onTurnEnd(fn: () => void): () => void {
    this.turnEndListeners.add(fn);
    return () => this.turnEndListeners.delete(fn);
  }

  /** Subscribe to user messages actually committed into the child's conversation. */
  onUserMessage(fn: (text: string) => void): () => void {
    this.userMessageListeners.add(fn);
    return () => this.userMessageListeners.delete(fn);
  }

  private onEvent(event: AgentSessionEvent): void {
    if (event.type === "agent_start" || event.type === "turn_start") {
      this.acceptedCurrentRun = true;
      this.hasAcceptedAnyPrompt = true;
    } else if (event.type === "message_end" && event.message?.role === "user") {
      const content = event.message.content;
      const msgText =
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content
                .filter((b): b is { type: "text"; text: string } => Boolean(b) && typeof b === "object" && b.type === "text")
                .map((b) => b.text)
                .join("")
            : "";
      if (msgText) {
        for (const fn of this.userMessageListeners) fn(msgText);
      }
    } else if (event.type === "turn_end") {
      for (const fn of this.turnEndListeners) fn();
    } else if (event.type === "tool_execution_start") {
      this.toolUses++;
      this.totalToolUses++;
      const now = Date.now();
      const entry: ToolTraceEntry = {
        name: event.toolName,
        target: extractToolTarget(event.toolName, event.args),
        status: "running",
        startedAt: now,
      };
      const key = event.toolCallId || `${event.toolName}:${this.toolUses}`;
      this.activeTools.set(key, entry);
      this.recentTools.push(entry);
      if (this.recentTools.length > MAX_RECENT_TOOLS) {
        this.recentTools.splice(0, this.recentTools.length - MAX_RECENT_TOOLS);
      }
      this.syncActiveTool();
      this.changed();
    } else if (event.type === "tool_execution_end") {
      const now = Date.now();
      let entry = event.toolCallId ? this.activeTools.get(event.toolCallId) : undefined;
      let keyToDelete = event.toolCallId;
      if (!entry) {
        for (const [key, active] of this.activeTools) {
          if (active.name === event.toolName) {
            entry = active;
            keyToDelete = key;
          }
        }
      }
      if (entry) {
        entry.status = event.isError ? "error" : "done";
        entry.durationMs = now - entry.startedAt;
      }
      if (keyToDelete) this.activeTools.delete(keyToDelete);
      this.syncActiveTool();
      this.changed();
    }
  }

  /** Abort the current run. Returns false when nothing is running. */
  abort(): boolean {
    if (!this.isRunning || this.abortRequested) return false;
    this.abortRequested = true;
    void this.session?.abort();
    return true;
  }

  /** Inject a steering message into the running child. Returns true only when actually queued (not swallowed/handled). */
  async steer(message: string): Promise<boolean> {
    if (!this.isRunning || !this.session) return false;
    const disposition = await this.session.steer(message);
    return disposition !== "handled";
  }

  /** Queue a follow-up message delivered after the child finishes its current turn. */
  async followUp(message: string): Promise<boolean> {
    if (!this.isRunning || !this.session) return false;
    if (typeof this.session.followUp === "function") {
      const disposition = await this.session.followUp(message);
      return disposition !== "handled";
    }
    const disposition = await this.session.steer(message);
    return disposition !== "handled";
  }

  /** Detach synchronously: a late input handler can only enqueue on the retired session. */
  retireSession(): void {
    const session = this.session;
    this.session = undefined;
    this.sessionPromise = undefined;
    this.hasAcceptedAnyPrompt = false;
    if (session) void shutdownAndDisposeSession(session).catch(() => {});
  }

  removeRoomSteers(prefixes: readonly string[]): boolean {
    const session = this.session;
    const owned = (text: string) => prefixes.some((prefix) => text.trimStart().startsWith(prefix));
    if (!session || !prefixes.length || !session.getSteeringMessages?.().some(owned)) return false;
    // Snapshot both queues as original AgentMessages (including images and custom messages).
    // Replaying through session.steer would run arbitrary input hooks a second time.
    const agent = session.agent;
    const steeringMode = agent.steeringMode;
    const followUpMode = agent.followUpMode;
    try {
      agent.steeringMode = agent.followUpMode = "all";
      const steering = agent.peekQueuedMessages();
      agent.clearSteeringQueue();
      const followUps = agent.peekQueuedMessages();
      session.clearQueue();
      for (const message of steering) {
        if (message.role === "user") {
          const text = typeof message.content === "string" ? message.content : message.content[0];
          if (owned(typeof text === "string" ? text : text?.type === "text" ? text.text : "")) continue;
        }
        agent.steer(message);
      }
      for (const message of followUps) agent.followUp(message);
      return true;
    } finally {
      agent.steeringMode = steeringMode;
      agent.followUpMode = followUpMode;
    }
  }

  /** Abort and tear the child session down (its extensions get bounded session_shutdown). */
  async dispose(): Promise<void> {
    this.abort();
    const session = this.session ?? (await this.sessionPromise?.catch(() => undefined));
    if (!session) return;
    await shutdownAndDisposeSession(session, 5000);
  }
}
