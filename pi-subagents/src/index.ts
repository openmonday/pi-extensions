/**
 * pi-subagents — run tasks in in-process subagent sessions.
 *
 * Tools: subagent, get_subagent_result, steer_subagent.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, matchesKey, Text, type TUI } from "@earendil-works/pi-tui";
import { createChildSession } from "#src/child-session";
import { type AgentDetails, progressLine, summaryLine } from "#src/format";
import { SubagentManager } from "#src/manager";
import { CompletionNotifier, NOTIFICATION_TYPE } from "#src/notifier";
import { createGetResultTool, createSteerTool, createSubagentTool } from "#src/tools";

const WIDGET_KEY = "subagents";

export default function (pi: ExtensionAPI) {
  let context: ExtensionContext | undefined;
  let parentSignal: AbortSignal | undefined;
  let unsubscribeInput: (() => void) | undefined;
  let tui: TUI | undefined;

  const notifier = new CompletionNotifier((message, options) => pi.sendMessage(message, options));

  // A finished child stays visible until the report or an explicit result replaces it.
  const refreshWidget = () => {
    if (!context) return;
    const lines = manager.list().filter((a) => a.background && !a.delivered).map(progressLine);
    if (!lines.length || context.mode !== "tui") {
      tui = undefined;
      context.ui.setWidget(WIDGET_KEY, lines.length ? lines : undefined);
      return;
    }
    context.ui.setWidget(WIDGET_KEY, (screen) => {
      tui = screen;
      return new Text(lines.join("\n"), 1, 0);
    });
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

  // Background tools have already returned when Esc arrives. Track the current
  // parent run, including work launched by a previous turn, not the launch call.
  const interrupt = () => manager.abortAll();
  const detachSignal = () => {
    parentSignal?.removeEventListener("abort", interrupt);
    parentSignal = undefined;
  };
  pi.on("agent_start", (_event, ctx) => {
    notifier.parentStarted();
    detachSignal();
    parentSignal = ctx.signal;
    if (parentSignal?.aborted) interrupt();
    else parentSignal?.addEventListener("abort", interrupt, { once: true });
  });
  pi.on("turn_end", (event) => {
    if (!parentSignal?.aborted) return notifier.turnEnded(event);
  });
  pi.on("agent_settled", (event) => {
    const aborted = event.aborted || parentSignal?.aborted === true;
    detachSignal();
    if (aborted) interrupt(); // Also covers cancellation between retries.
    notifier.parentSettled(aborted);
  });

  pi.on("session_start", (_event, ctx) => {
    context = ctx.hasUI ? ctx : undefined;
    unsubscribeInput?.();
    if (!ctx.hasUI || ctx.mode !== "tui") return;
    // When only children are running Pi has no parent signal. Leave the normal
    // interrupt path, pickers, autocomplete and draft-specific keys to the editor.
    unsubscribeInput = ctx.ui.onTerminalInput((data) => {
      if (!tui || !ctx.isIdle()) return;
      const keys = getKeybindings();
      const cancel = keys.getDefinition("app.interrupt") ? keys.matches(data, "app.interrupt") : matchesKey(data, "escape");
      if (!cancel || tui.hasOverlay() || ctx.ui.getEditorText()) return;
      // Both Pi screen implementations expose focus, but the common TUI type omits it.
      const editor = (tui as TUI & { getFocusedComponent?(): { onEscape?: unknown; isShowingAutocomplete?(): boolean } | null }).getFocusedComponent?.();
      if (typeof editor?.onEscape !== "function" || editor.isShowingAutocomplete?.()) return;
      if (interrupt()) return { consume: true };
    });
  });

  const teardown = async () => {
    detachSignal();
    notifier.reset();
    await manager.disposeAll();
  };
  pi.on("session_before_switch", teardown);
  pi.on("session_shutdown", async () => {
    unsubscribeInput?.();
    unsubscribeInput = undefined;
    await teardown();
    context = undefined;
  });
}
