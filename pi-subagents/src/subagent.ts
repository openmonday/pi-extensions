/**
 * subagent.ts — one subagent: a child AgentSession plus its run state.
 *
 * A Subagent owns its session for the lifetime of the parent session, so it can
 * be resumed or steered after (or while) it runs.
 */

import type { Model } from "@earendil-works/pi-ai";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { formatInheritedPrompt } from "#src/child-session";
import type { ThinkingLevel } from "#src/model";

export type SubagentStatus = "running" | "completed" | "aborted" | "error";

/** Creates the child session; injected so the record logic is testable. */
export type SessionFactory = (opts: {
  model: Model<any> | undefined;
  thinking: ThinkingLevel | undefined;
  inheritContext: boolean;
}) => Promise<AgentSession>;

export interface SubagentInit {
  id: string;
  description: string;
  model: Model<any> | undefined;
  thinking: ThinkingLevel | undefined;
  inheritContext: boolean;
  background: boolean;
  createSession: SessionFactory;
}

export class Subagent {
  readonly id: string;
  description: string;
  background: boolean;
  status: SubagentStatus = "running";
  result = "";
  error: string | undefined;
  startedAt = Date.now();
  completedAt: number | undefined;
  toolUses = 0;
  /** Latest tool the child started, for live progress. */
  activity: string | undefined;
  /** Whether the parent already received this run's result (no notification needed). */
  delivered = false;
  /** Settles when the current run ends; never rejects. */
  done: Promise<void> = Promise.resolve();

  private session: AgentSession | undefined;
  private sessionPromise: Promise<AgentSession> | undefined;
  private hasPrompted = false;
  private abortRequested = false;
  private listeners = new Set<() => void>();

  constructor(private readonly init: SubagentInit) {
    this.id = init.id;
    this.description = init.description;
    this.background = init.background;
  }

  get isRunning(): boolean {
    return this.status === "running";
  }

  get model(): Model<any> | undefined {
    return this.session?.model ?? this.init.model;
  }

  /** Subscribe to progress changes; returns an unsubscribe function. */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed(): void {
    for (const fn of this.listeners) fn();
  }

  /** Remove the finished run from the widget whether pushed or explicitly fetched. */
  markDelivered(): void {
    if (this.delivered) return;
    this.delivered = true;
    if (this.background) this.changed();
  }

  run(prompt: string): Promise<void> {
    this.status = "running";
    this.startedAt = Date.now();
    this.toolUses = 0;
    this.result = "";
    this.error = undefined;
    this.completedAt = undefined;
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
        model: this.init.model,
        thinking: this.init.thinking,
        inheritContext: this.init.inheritContext,
      });
      const session = await this.sessionPromise;
      this.session = session;
      unsubscribe = session.subscribe((event) => this.onEvent(event));
      if (this.abortRequested) {
        this.status = "aborted";
        return;
      }
      const effectivePrompt = this.init.inheritContext && !this.hasPrompted ? formatInheritedPrompt(prompt) : prompt;
      this.hasPrompted = true;
      await session.prompt(effectivePrompt);
      const last = [...session.messages].reverse().find((m) => m.role === "assistant");
      this.result = session.getLastAssistantText()?.trim() ?? "";
      if (this.abortRequested || (last?.role === "assistant" && last.stopReason === "aborted")) {
        this.status = "aborted";
      } else if (last?.role === "assistant" && last.stopReason === "error") {
        this.status = "error";
        this.error = last.errorMessage || "provider error";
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
      this.activity = undefined;
      this.completedAt = Date.now();
      this.changed();
    }
  }

  private onEvent(event: AgentSessionEvent): void {
    if (event.type === "tool_execution_start") {
      this.toolUses++;
      this.activity = event.toolName;
      this.changed();
    } else if (event.type === "tool_execution_end") {
      this.activity = undefined;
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

  /** Inject a steering message into the running child. */
  async steer(message: string): Promise<boolean> {
    if (!this.isRunning || !this.session) return false;
    await this.session.steer(message);
    return true;
  }

  /** Abort and tear the child session down (its extensions get session_shutdown). */
  async dispose(): Promise<void> {
    this.abort();
    const session = this.session ?? (await this.sessionPromise?.catch(() => undefined));
    if (!session) return;
    try {
      if (session.hasExtensionHandlers("session_shutdown")) {
        await Promise.race([
          session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }),
          new Promise((r) => setTimeout(r, 5000).unref()),
        ]);
      }
    } catch {
      // A failing child extension must not block teardown.
    }
    session.dispose();
  }
}
