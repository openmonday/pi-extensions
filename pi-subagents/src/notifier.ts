/** Deliver finished background subagents and rooms at a safe turn boundary. */

import type { BoundaryResult, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { agentDetails, formatReport, formatRoomReport, roomDetails } from "#src/format";
import type { SubagentRoom } from "#src/room";
import type { Subagent } from "#src/subagent";

export const NOTIFICATION_TYPE = "subagent-notification";
export const ROOM_NOTIFICATION_TYPE = "room-notification";

function agentNotification(agent: Subagent) {
  agent.markDelivered();
  return {
    customType: NOTIFICATION_TYPE,
    content: `<subagent-notification>\n${formatReport(agent)}\n</subagent-notification>`,
    display: true,
    details: { ...agentDetails(agent), id: agent.id, resultPreview: agent.result.slice(0, 2000) },
  };
}

function roomNotification(room: SubagentRoom) {
  room.markDelivered();
  return {
    customType: ROOM_NOTIFICATION_TYPE,
    content: `<room-notification>\n${formatRoomReport(room)}\n</room-notification>`,
    display: true,
    details: { ...roomDetails(room), id: room.id },
  };
}

export type NotificationPayload = ReturnType<typeof agentNotification> | ReturnType<typeof roomNotification>;

export type SendMessage = (
  message: NotificationPayload,
  options: { triggerTurn: boolean; deliverAs: "followUp" },
) => void;

type PendingItem = { kind: "agent"; agent: Subagent } | { kind: "room"; room: SubagentRoom };

export class CompletionNotifier {
  private pendingAgents = new Set<Subagent>();
  private pendingRooms = new Set<SubagentRoom>();
  private parentRunning = false;

  constructor(private readonly send: SendMessage) {}

  onFinished(agent: Subagent): void {
    if (!agent.background || agent.delivered || agent.isRunning) return;
    if (this.parentRunning) this.pendingAgents.add(agent);
    else this.send(agentNotification(agent), { triggerTurn: agent.status !== "aborted", deliverAs: "followUp" });
  }

  onRoomFinished(room: SubagentRoom): void {
    if (!room.background || room.delivered || room.isRunning) return;
    if (this.parentRunning) this.pendingRooms.add(room);
    else this.send(roomNotification(room), { triggerTurn: room.status !== "aborted", deliverAs: "followUp" });
  }

  parentStarted(): void {
    this.parentRunning = true;
  }

  private drain(): PendingItem[] {
    const items: PendingItem[] = [];
    for (const a of this.pendingAgents) {
      if (a.background && !a.isRunning && !a.delivered) items.push({ kind: "agent", agent: a });
    }
    this.pendingAgents.clear();
    for (const r of this.pendingRooms) {
      if (r.background && !r.isRunning && !r.delivered) items.push({ kind: "room", room: r });
    }
    this.pendingRooms.clear();
    return items;
  }

  private isActionable(item: PendingItem): boolean {
    return item.kind === "agent" ? item.agent.status !== "aborted" : item.room.status !== "aborted";
  }

  private toPayload(item: PendingItem): NotificationPayload {
    return item.kind === "agent" ? agentNotification(item.agent) : roomNotification(item.room);
  }

  /** Pi persists tool results before turn_end. One continuation covers the entire batch. */
  turnEnded(event: TurnEndEvent): BoundaryResult | undefined {
    if (event.outcome !== "completed" || (!this.pendingAgents.size && !this.pendingRooms.size)) return;
    const ready = this.drain();
    if (!ready.length) return;
    return {
      entries: [...event.entries, ...ready.map((item) => ({ type: "custom_message" as const, ...this.toPayload(item) }))],
      ...(ready.some((item) => this.isActionable(item)) ? { continue: true } : {}),
    };
  }

  /** Handle interrupted runs and completions that raced the last turn_end. */
  parentSettled(aborted = false): void {
    this.parentRunning = false;
    const ready = this.drain();
    const trigger = aborted ? undefined : ready.findLast((item) => this.isActionable(item));
    for (const item of ready) {
      this.send(this.toPayload(item), { triggerTurn: item === trigger, deliverAs: "followUp" });
    }
  }

  reset(): void {
    this.pendingAgents.clear();
    this.pendingRooms.clear();
    this.parentRunning = false;
  }
}
