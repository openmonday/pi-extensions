/**
 * pi-subagents — run tasks in in-process subagent sessions.
 *
 * Tools: subagent, get_subagent_result, steer_subagent.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { createChildSession } from "#src/child-session";
import { type AgentDetails, progressLine, summaryLine } from "#src/format";
import { SubagentManager } from "#src/manager";
import { CompletionNotifier, NOTIFICATION_TYPE } from "#src/notifier";
import { createGetResultTool, createSteerTool, createSubagentTool } from "#src/tools";

const WIDGET_KEY = "subagents";

export default function (pi: ExtensionAPI) {
  let ui: ExtensionContext["ui"] | undefined;

  const notifier = new CompletionNotifier((message, options) => pi.sendMessage(message, options));

  // Live widget: one line per running background agent.
  const refreshWidget = () => {
    const running = manager.list().filter((a) => a.isRunning && a.background);
    ui?.setWidget(WIDGET_KEY, running.length > 0 ? running.map(progressLine) : undefined);
  };

  const manager = new SubagentManager(refreshWidget, (agent) => notifier.onFinished(agent));

  pi.registerTool(createSubagentTool(manager, (ctx) => (opts) => createChildSession(ctx, opts, pi.getActiveTools())));
  pi.registerTool(createGetResultTool(manager));
  pi.registerTool(createSteerTool(manager));

  pi.registerMessageRenderer(NOTIFICATION_TYPE, (message, { expanded }, theme) => {
    const d = message.details as (AgentDetails & { id: string; resultPreview?: string }) | undefined;
    const ok = d?.status === "completed";
    const dot = theme.fg(ok ? "success" : d?.status === "stopped" ? "warning" : "error", "●");
    const head = `${dot} ${theme.bold("Subagent")}${theme.fg("muted", `(${d?.description ?? ""})`)} ${theme.fg("dim", d?.id ?? "")}`;
    const summary = d?.status ? summaryLine(d) : "finished";
    let out = `${head}\n${theme.fg("dim", "  ⎿  ")}${theme.fg("muted", summary)}`;
    if (expanded && d?.resultPreview) out += `\n${d.resultPreview.split("\n").map((l) => `     ${l}`).join("\n")}`;
    return new Text(out, 0, 0);
  });

  pi.on("agent_start", () => notifier.parentStarted());
  pi.on("agent_settled", () => notifier.parentSettled());

  pi.on("session_start", (_event, ctx) => {
    ui = ctx.hasUI ? ctx.ui : undefined;
  });

  const teardown = async () => {
    notifier.reset();
    await manager.disposeAll();
  };
  pi.on("session_before_switch", teardown);
  pi.on("session_shutdown", async () => {
    await teardown();
    ui = undefined;
  });
}
