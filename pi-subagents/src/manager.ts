/**
 * manager.ts — registry of the current session's subagents and discussion rooms.
 */

import { randomUUID } from "node:crypto";
import type { Model } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "#src/model";
import { type RoomParticipantConfig, SubagentRoom } from "#src/room";
import { type SessionFactory, Subagent } from "#src/subagent";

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

export interface CreateRoomOptions {
  topic: string;
  prompt: string;
  participants: RoomParticipantConfig[];
  maxRounds: number;
  background: boolean;
  createSession: SessionFactory;
}

export class SubagentManager {
  private readonly agents = new Map<string, Subagent>();
  private readonly rooms = new Map<string, SubagentRoom>();
  private readonly roomOrder: string[] = [];
  private readonly waiters = new Set<() => void>();

  /** Called whenever any agent or room is added or changes state. */
  constructor(
    private readonly onChange: () => void = () => {},
    private readonly onFinished: (agent: Subagent) => void = () => {},
    private readonly onRoomFinished: (room: SubagentRoom) => void = () => {},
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

  private touchRoomOrder(id: string): void {
    const idx = this.roomOrder.indexOf(id);
    if (idx >= 0) this.roomOrder.splice(idx, 1);
    this.roomOrder.push(id);
  }

  createRoom(opts: CreateRoomOptions): SubagentRoom {
    const room = new SubagentRoom({ id: randomUUID().slice(0, 8), ...opts });
    this.rooms.set(room.id, room);
    this.touchRoomOrder(room.id);
    room.onChange(this.onChange);
    this.watchRoom(room, room.start());
    return room;
  }

  /** Continue an existing finished room with new guidance. */
  continueRoom(
    id: string,
    message: string,
    opts?: { target?: string; extraRounds?: number; background?: boolean },
  ): SubagentRoom | string {
    const room = this.rooms.get(id);
    if (!room) return `No room with id "${id}" in this session.`;
    if (room.isRunning) return `Room ${id} is already running.`;
    const ok = room.continueWith(message, opts);
    if (!ok) return `Could not continue room ${id}.`;
    this.touchRoomOrder(room.id);
    this.watchRoom(room, room.done);
    return room;
  }

  private watchRoom(room: SubagentRoom, run: Promise<void>): void {
    void run.then(() => {
      if (this.rooms.get(room.id) === room && room.done === run) this.onRoomFinished(room);
    });
  }

  getRoom(id: string): SubagentRoom | undefined {
    return this.rooms.get(id);
  }

  listRooms(): SubagentRoom[] {
    return this.roomOrder.map((id) => this.rooms.get(id)).filter((r): r is SubagentRoom => r !== undefined);
  }

  /** Return the most recently activated running room, if any. */
  activeRoom(): SubagentRoom | undefined {
    for (let i = this.roomOrder.length - 1; i >= 0; i--) {
      const room = this.rooms.get(this.roomOrder[i]!);
      if (room?.isRunning) return room;
    }
    return undefined;
  }

  /** Interrupt work without discarding completed results or resumable sessions. */
  abortAll(): boolean {
    let interrupted = false;
    for (const agent of this.agents.values()) {
      if (agent.abort()) interrupted = true;
    }
    for (const room of this.rooms.values()) {
      if (room.abort()) interrupted = true;
    }
    return interrupted;
  }

  /** Abort and dispose every agent and room, then forget them. */
  async disposeAll(): Promise<void> {
    const agents = this.list();
    const rooms = this.listRooms();
    this.agents.clear();
    this.rooms.clear();
    this.roomOrder.length = 0;
    await Promise.allSettled([...agents.map((a) => a.dispose()), ...rooms.map((r) => r.dispose())]);
    this.onChange();
  }
}
