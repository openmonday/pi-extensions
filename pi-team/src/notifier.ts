/** Deliver finished background agents and teams at a safe turn boundary. */

import type { BoundaryResult, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import type { Agent } from "#src/agent";
import { agentDetails, formatReport, formatTeamReport, teamDetails } from "#src/format";
import type { AgentTeam } from "#src/team";

export const NOTIFICATION_TYPE = "agent-notification";
export const TEAM_NOTIFICATION_TYPE = "team-notification";

function agentNotification(agent: Agent) {
  agent.markDelivered();
  return {
    customType: NOTIFICATION_TYPE,
    content: `<agent-notification>\n${formatReport(agent)}\n</agent-notification>`,
    display: true,
    details: { ...agentDetails(agent), id: agent.id, resultPreview: agent.result.slice(0, 2000) },
  };
}

function teamNotification(team: AgentTeam) {
  team.markDelivered();
  return {
    customType: TEAM_NOTIFICATION_TYPE,
    content: `<team-notification>\n${formatTeamReport(team)}\n</team-notification>`,
    display: true,
    details: { ...teamDetails(team), id: team.id },
  };
}

export type NotificationPayload = ReturnType<typeof agentNotification> | ReturnType<typeof teamNotification>;

export type SendMessage = (
  message: NotificationPayload,
  options: { triggerTurn: boolean; deliverAs: "followUp" },
) => void;

type PendingItem = { kind: "agent"; agent: Agent } | { kind: "team"; team: AgentTeam };

export class CompletionNotifier {
  private pendingAgents = new Set<Agent>();
  private pendingTeams = new Set<AgentTeam>();
  private parentRunning = false;

  constructor(private readonly send: SendMessage) {}

  onFinished(agent: Agent): void {
    if (!agent.background || agent.delivered || agent.isRunning) return;
    if (this.parentRunning) this.pendingAgents.add(agent);
    else this.send(agentNotification(agent), { triggerTurn: agent.status !== "aborted", deliverAs: "followUp" });
  }

  onTeamFinished(team: AgentTeam): void {
    if (!team.background || team.delivered || team.isRunning) return;
    if (this.parentRunning) this.pendingTeams.add(team);
    else this.send(teamNotification(team), { triggerTurn: team.status !== "aborted", deliverAs: "followUp" });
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
    for (const t of this.pendingTeams) {
      if (t.background && !t.isRunning && !t.delivered) items.push({ kind: "team", team: t });
    }
    this.pendingTeams.clear();
    return items;
  }

  private isActionable(item: PendingItem): boolean {
    return item.kind === "agent" ? item.agent.status !== "aborted" : item.team.status !== "aborted";
  }

  private toPayload(item: PendingItem): NotificationPayload {
    return item.kind === "agent" ? agentNotification(item.agent) : teamNotification(item.team);
  }

  /** Pi persists tool results before turn_end. One continuation covers the entire batch. */
  turnEnded(event: TurnEndEvent): BoundaryResult | undefined {
    if (event.outcome !== "completed" || (!this.pendingAgents.size && !this.pendingTeams.size)) return;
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
    this.pendingTeams.clear();
    this.parentRunning = false;
  }
}
