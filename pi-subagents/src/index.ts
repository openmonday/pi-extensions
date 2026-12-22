/**
 * pi-subagents — run tasks in in-process subagent sessions.
 *
 * Tools: subagent, get_subagent_result, steer_subagent.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, matchesKey, type TUI } from "@earendil-works/pi-tui";
import { createChildSession } from "#src/child-session";
import { progressLine } from "#src/format";
import { SubagentManager } from "#src/manager";
import { CompletionNotifier, NOTIFICATION_TYPE } from "#src/notifier";
import { createGetResultTool, createSteerTool, createSubagentTool } from "#src/tools";
import { type NotificationDetails, renderSubagentNotification, SubagentWidget } from "#src/ui";

const WIDGET_KEY = "subagents";
const STEER_CONFIRM_WINDOW_MS = 500;
const STEER_POLL_MS = 10;

export default function (pi: ExtensionAPI) {
  let context: ExtensionContext | undefined;
  let parentSignal: AbortSignal | undefined;
  let unsubscribeInput: (() => void) | undefined;
  let tui: TUI | undefined;
  let widgetMounted = false;
  let cancelPendingYield: (() => void) | undefined;

  const notifier = new CompletionNotifier((message, options) => pi.sendMessage(message, options));

  const visibleBackgroundAgents = () => manager.list().filter((a) => a.background && !a.delivered);

  // A finished child stays visible until the report or an explicit result replaces it.
  const refreshWidget = () => {
    if (!context) return;
    const agents = visibleBackgroundAgents();
    if (!agents.length) {
      if (widgetMounted || tui) {
        widgetMounted = false;
        tui = undefined;
        context.ui.setWidget(WIDGET_KEY, undefined);
      }
      return;
    }
    if (context.mode !== "tui") {
      widgetMounted = true;
      tui = undefined;
      context.ui.setWidget(WIDGET_KEY, agents.map(progressLine));
      return;
    }
    if (widgetMounted && tui) {
      tui.requestRender();
      return;
    }
    widgetMounted = true;
    context.ui.setWidget(WIDGET_KEY, (screen, theme) => {
      tui = screen;
      return new SubagentWidget(
        screen,
        theme,
        visibleBackgroundAgents,
        () => context?.isIdle() ?? false,
      );
    });
  };

  const manager = new SubagentManager(refreshWidget, (agent) => notifier.onFinished(agent));

  pi.registerTool(createSubagentTool(manager, (ctx) => (opts) => createChildSession(ctx, opts, pi.getActiveTools())));
  pi.registerTool(createGetResultTool(manager));
  pi.registerTool(createSteerTool(manager));

  pi.registerMessageRenderer<NotificationDetails>(NOTIFICATION_TYPE, renderSubagentNotification);

  // When the user submits a steering message (Enter) while the parent is blocked on
  // a foreground subagent wait, confirm the message landed in Pi's steering queue
  // (ignoring inputs consumed with { action: "handled" } by other extensions such as
  // pi-btw), then move the awaited subagent(s) to the background so the parent can
  // respond immediately without aborting the child work.
  const scheduleYieldForSteer = (ctx: ExtensionContext) => {
    if (!manager.hasWaiters()) return;
    cancelPendingYield?.();
    const alreadyPending = ctx.hasPendingMessages?.() ?? false;
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    const stop = () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      if (cancelPendingYield === stop) cancelPendingYield = undefined;
    };
    cancelPendingYield = stop;

    const check = () => {
      timer = undefined;
      if (cancelled || !manager.hasWaiters()) {
        stop();
        return;
      }
      if (alreadyPending || ctx.hasPendingMessages?.() === true) {
        stop();
        manager.yieldWaiters();
        return;
      }
      if (Date.now() - startedAt >= STEER_CONFIRM_WINDOW_MS) {
        stop();
        return;
      }
      timer = setTimeout(check, STEER_POLL_MS);
      timer.unref?.();
    };

    timer = setTimeout(check, 0);
    timer.unref?.();
  };

  pi.on("input", (event, ctx) => {
    if (event.streamingBehavior === "steer" && manager.hasWaiters()) {
      scheduleYieldForSteer(ctx);
    }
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
    refreshWidget();
  });
  pi.on("turn_end", (event) => {
    if (!parentSignal?.aborted) return notifier.turnEnded(event);
  });
  pi.on("agent_settled", (event) => {
    cancelPendingYield?.();
    const aborted = event.aborted || parentSignal?.aborted === true;
    detachSignal();
    if (aborted) interrupt(); // Also covers cancellation between retries.
    notifier.parentSettled(aborted);
    refreshWidget();
  });

  pi.on("session_start", (_event, ctx) => {
    context = ctx.hasUI ? ctx : undefined;
    widgetMounted = false;
    tui = undefined;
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
    cancelPendingYield?.();
    detachSignal();
    notifier.reset();
    await manager.disposeAll();
  };
  pi.on("session_before_switch", teardown);
  pi.on("session_shutdown", async () => {
    unsubscribeInput?.();
    unsubscribeInput = undefined;
    await teardown();
    widgetMounted = false;
    tui = undefined;
    context = undefined;
  });
}
