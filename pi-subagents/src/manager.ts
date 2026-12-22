/**
 * manager.ts — registry of the current session's subagents.
 */

import { randomUUID } from "node:crypto";
import type { Model } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "#src/model";
import { type SessionFactory, Subagent } from "#src/subagent";

export interface SpawnOptions {
  description: string;
  prompt: string;
  model: Model<any> | undefined;
  thinking: ThinkingLevel | undefined;
  inheritContext: boolean;
  background: boolean;
  createSession: SessionFactory;
}

export class SubagentManager {
  private readonly agents = new Map<string, Subagent>();
  private readonly waiters = new Set<() => void>();

  /** Called whenever any agent is added or changes state. */
  constructor(
    private readonly onChange: () => void = () => {},
    private readonly onFinished: (agent: Subagent) => void = () => {},
  ) {}

  /** Register a foreground waiter that should yield if the user steers the parent. */
  registerWaiter(onYield: () => void): () => void {
    this.waiters.add(onYield);
    return () => {
      this.waiters.delete(onYield);
    };
  }

  hasWaiters(): boolean {
    return this.waiters.size > 0;
  }

  /** Gracefully release all active foreground waits so the parent can answer the user. */
  yieldWaiters(): number {
    if (this.waiters.size === 0) return 0;
    const active = [...this.waiters];
    this.waiters.clear();
    for (const fn of active) fn();
    return active.length;
  }

  spawn(opts: SpawnOptions): Subagent {
    const agent = new Subagent({ id: randomUUID().slice(0, 8), ...opts });
    this.agents.set(agent.id, agent);
    agent.onChange(this.onChange);
    this.start(agent, opts.prompt);
    return agent;
  }

  /** Continue an existing agent with a new prompt. */
  resume(id: string, prompt: string, background: boolean): Subagent | string {
    const agent = this.agents.get(id);
    if (!agent) return `No subagent with id "${id}" in this session.`;
    if (agent.isRunning) return `Subagent ${id} is still running; use steer_subagent or wait for it.`;
    agent.background = background;
    this.start(agent, prompt);
    return agent;
  }

  private start(agent: Subagent, prompt: string): void {
    const run = agent.run(prompt);
    void run.then(() => {
      // A disposed session or a subsequent resume no longer owns this result.
      if (this.agents.get(agent.id) === agent && agent.done === run) this.onFinished(agent);
    });
  }

  get(id: string): Subagent | undefined {
    return this.agents.get(id);
  }

  list(): Subagent[] {
    return [...this.agents.values()];
  }

  /** Interrupt work without discarding completed results or resumable sessions. */
  abortAll(): boolean {
    let interrupted = false;
    for (const agent of this.agents.values()) {
      if (agent.abort()) interrupted = true;
    }
    return interrupted;
  }

  /** Abort and dispose every agent, then forget them. */
  async disposeAll(): Promise<void> {
    const agents = this.list();
    this.agents.clear();
    await Promise.allSettled(agents.map((a) => a.dispose()));
    this.onChange();
  }
}
