/** Deliver finished runs at a safe tool-result boundary, not once per parent run. */

import type { BoundaryResult, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { agentDetails, formatReport } from "#src/format";
import type { Subagent } from "#src/subagent";

export const NOTIFICATION_TYPE = "subagent-notification";

function notification(agent: Subagent) {
  agent.markDelivered();
  return {
    customType: NOTIFICATION_TYPE,
    content: `<subagent-notification>\n${formatReport(agent)}\n</subagent-notification>`,
    display: true,
    details: { ...agentDetails(agent), id: agent.id, resultPreview: agent.result.slice(0, 2000) },
  };
}

export type SendMessage = (
  message: ReturnType<typeof notification>,
  options: { triggerTurn: boolean; deliverAs: "followUp" },
) => void;

export class CompletionNotifier {
  private pending = new Set<Subagent>();
  private parentRunning = false;

  constructor(private readonly send: SendMessage) {}

  onFinished(agent: Subagent): void {
    if (!agent.background || agent.delivered || agent.isRunning) return;
    if (this.parentRunning) this.pending.add(agent);
    else this.send(notification(agent), { triggerTurn: agent.status !== "aborted", deliverAs: "followUp" });
  }

  parentStarted(): void {
    this.parentRunning = true;
  }

  private drain(): Subagent[] {
    // A result may have been fetched or its agent resumed while we waited.
    const ready = [...this.pending].filter((a) => a.background && !a.isRunning && !a.delivered);
    this.pending.clear();
    return ready;
  }

  /** Pi persists tool results before turn_end. One continuation covers the entire batch. */
  turnEnded(event: TurnEndEvent): BoundaryResult | undefined {
    if (event.outcome !== "completed" || !this.pending.size) return;
    const ready = this.drain();
    if (!ready.length) return;
    return {
      entries: [...event.entries, ...ready.map((a) => ({ type: "custom_message" as const, ...notification(a) }))],
      ...(ready.some((a) => a.status !== "aborted") ? { continue: true } : {}),
    };
  }

  /** Handle interrupted runs and completions that raced the last turn_end. */
  parentSettled(aborted = false): void {
    this.parentRunning = false;
    const ready = this.drain();
    const trigger = aborted ? undefined : ready.findLast((a) => a.status !== "aborted");
    for (const agent of ready) {
      this.send(notification(agent), { triggerTurn: agent === trigger, deliverAs: "followUp" });
    }
  }

  reset(): void {
    this.pending.clear();
    this.parentRunning = false;
  }
}
