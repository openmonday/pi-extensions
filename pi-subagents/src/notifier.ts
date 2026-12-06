/**
 * notifier.ts — deliver background completions to the parent agent.
 *
 * Completions are sent as follow-up messages, so they never interrupt a turn in
 * progress. While the parent is running they are held and flushed when its run
 * settles; a result the parent already pulled with get_subagent_result is then
 * dropped instead of being delivered twice.
 */

import { agentDetails, formatReport } from "#src/format";
import type { Subagent } from "#src/subagent";

export type SendMessage = (
  message: { customType: string; content: string; display: boolean; details?: unknown },
  options: { triggerTurn: boolean; deliverAs: "followUp" },
) => void;

export const NOTIFICATION_TYPE = "subagent-notification";

export class CompletionNotifier {
  private pending: Subagent[] = [];
  private parentRunning = false;

  constructor(private readonly send: SendMessage) {}

  onFinished(agent: Subagent): void {
    if (!agent.background || agent.delivered) return;
    if (this.parentRunning) {
      if (!this.pending.includes(agent)) this.pending.push(agent);
      return;
    }
    this.deliver(agent);
  }

  parentStarted(): void {
    this.parentRunning = true;
  }

  parentSettled(): void {
    this.parentRunning = false;
    for (const agent of this.pending.splice(0)) this.deliver(agent);
  }

  reset(): void {
    this.pending = [];
    this.parentRunning = false;
  }

  private deliver(agent: Subagent): void {
    // Skip if already pulled, or if a resume restarted it in the meantime.
    if (agent.delivered || agent.isRunning) return;
    agent.delivered = true;
    this.send(
      {
        customType: NOTIFICATION_TYPE,
        content: `<subagent-notification>\n${formatReport(agent)}\n</subagent-notification>`,
        display: true,
        details: {
          ...agentDetails(agent),
          id: agent.id,
          resultPreview: agent.result.slice(0, 2000),
        },
      },
      { triggerTurn: true, deliverAs: "followUp" },
    );
  }
}
