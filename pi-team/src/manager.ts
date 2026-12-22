/**
 * manager.ts — registry of the current session's agents and multi-agent teams.
 */

import { randomUUID } from "node:crypto";
import type { Model } from "@earendil-works/pi-ai";
import { Agent, type SessionFactory } from "#src/agent";
import type { ThinkingLevel } from "#src/model";
import { AgentTeam, type TeamParticipantConfig } from "#src/team";

export interface SpawnOptions {
  description: string;
  prompt: string;
  model: Model<any> | undefined;
  thinking: ThinkingLevel | undefined;
  inheritContext: boolean;
  systemPromptOverride?: string;
  allowedTools?: readonly string[];
  background: boolean;
  createSession: SessionFactory;
}

export interface CreateTeamOptions {
  topic: string;
  prompt: string;
  participants: TeamParticipantConfig[];
  maxRounds: number;
  background: boolean;
  createSession: SessionFactory;
}

export class TeamManager {
  private readonly agents = new Map<string, Agent>();
  private readonly teams = new Map<string, AgentTeam>();
  private readonly teamOrder: string[] = [];
  private readonly waiters = new Set<() => void>();

  /** Called whenever any agent or team is added or changes state. */
  constructor(
    private readonly onChange: () => void = () => {},
    private readonly onFinished: (agent: Agent) => void = () => {},
    private readonly onTeamFinished: (team: AgentTeam) => void = () => {},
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

  spawn(opts: SpawnOptions): Agent {
    const agent = new Agent({ id: randomUUID().slice(0, 8), ...opts });
    this.agents.set(agent.id, agent);
    agent.onChange(this.onChange);
    this.start(agent, opts.prompt);
    return agent;
  }

  /** Continue an existing agent with a new prompt. */
  resume(id: string, prompt: string, background: boolean): Agent | string {
    const agent = this.agents.get(id);
    if (!agent) return `No agent with id "${id}" in this session.`;
    if (agent.isRunning) return `Agent ${id} is still running; use steer_agent or wait for it.`;
    agent.background = background;
    this.start(agent, prompt);
    return agent;
  }

  private start(agent: Agent, prompt: string): void {
    const run = agent.run(prompt);
    void run.then(() => {
      // A disposed session or a subsequent resume no longer owns this result.
      if (this.agents.get(agent.id) === agent && agent.done === run) this.onFinished(agent);
    });
  }

  get(id: string): Agent | undefined {
    return this.agents.get(id);
  }

  list(): Agent[] {
    return [...this.agents.values()];
  }

  private touchTeamOrder(id: string): void {
    const idx = this.teamOrder.indexOf(id);
    if (idx >= 0) this.teamOrder.splice(idx, 1);
    this.teamOrder.push(id);
  }

  createTeam(opts: CreateTeamOptions): AgentTeam {
    const team = new AgentTeam({ id: randomUUID().slice(0, 8), ...opts });
    this.teams.set(team.id, team);
    this.touchTeamOrder(team.id);
    team.onChange(this.onChange);
    this.watchTeam(team, team.start());
    return team;
  }

  /** Continue an existing finished team with new guidance. */
  continueTeam(
    id: string,
    message: string,
    opts?: { target?: string; extraRounds?: number; background?: boolean },
  ): AgentTeam | string {
    const team = this.teams.get(id);
    if (!team) return `No team with id "${id}" in this session.`;
    if (team.isRunning) return `Team ${id} is already running.`;
    const ok = team.continueWith(message, opts);
    if (!ok) return `Could not continue team ${id}.`;
    this.touchTeamOrder(team.id);
    this.watchTeam(team, team.done);
    return team;
  }

  private watchTeam(team: AgentTeam, run: Promise<void>): void {
    void run.then(() => {
      if (this.teams.get(team.id) === team && team.done === run) this.onTeamFinished(team);
    });
  }

  getTeam(id: string): AgentTeam | undefined {
    return this.teams.get(id);
  }

  listTeams(): AgentTeam[] {
    return this.teamOrder.map((id) => this.teams.get(id)).filter((t): t is AgentTeam => t !== undefined);
  }

  /** Return the most recently activated running team, if any. */
  activeTeam(): AgentTeam | undefined {
    for (let i = this.teamOrder.length - 1; i >= 0; i--) {
      const team = this.teams.get(this.teamOrder[i]!);
      if (team?.isRunning) return team;
    }
    return undefined;
  }

  /** Interrupt work without discarding completed results or resumable sessions. */
  abortAll(): boolean {
    let interrupted = false;
    for (const agent of this.agents.values()) {
      if (agent.abort()) interrupted = true;
    }
    for (const team of this.teams.values()) {
      if (team.abort()) interrupted = true;
    }
    return interrupted;
  }

  /** Abort and dispose every agent and team, then forget them. */
  async disposeAll(): Promise<void> {
    const agents = this.list();
    const teams = this.listTeams();
    this.agents.clear();
    this.teams.clear();
    this.teamOrder.length = 0;
    await Promise.allSettled([...agents.map((a) => a.dispose()), ...teams.map((t) => t.dispose())]);
    this.onChange();
  }
}
