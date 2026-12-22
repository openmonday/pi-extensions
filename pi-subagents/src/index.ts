/**
 * pi-subagents — in-process subagents and multi-agent discussion rooms.
 *
 * Tools: subagent, get_subagent_result, steer_subagent, discuss, get_room, steer_room.
 * Commands: /discuss, /room.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, matchesKey, type TUI } from "@earendil-works/pi-tui";
import { createChildSession } from "#src/child-session";
import { progressLine, roomProgressLine } from "#src/format";
import { SubagentManager } from "#src/manager";
import { formatModePresetsGuideline, queryModePresets } from "#src/modes";
import { CompletionNotifier, NOTIFICATION_TYPE, ROOM_NOTIFICATION_TYPE } from "#src/notifier";
import type { RoomArchiveSnapshot } from "#src/room";
import { RoomOverlay, type RoomSource } from "#src/room-overlay";
import {
  createDiscussTool,
  createGetResultTool,
  createGetRoomTool,
  createSteerRoomTool,
  createSteerTool,
  createSubagentTool,
} from "#src/tools";
import {
  type NotificationDetails,
  type RoomNotificationDetails,
  renderRoomNotification,
  renderSubagentNotification,
  SubagentWidget,
} from "#src/ui";

const WIDGET_KEY = "subagents";
const ROOM_ENTRY_TYPE = "subagent-room";
const STEER_CONFIRM_WINDOW_MS = 500;
const STEER_POLL_MS = 10;

export default function (pi: ExtensionAPI) {
  let context: ExtensionContext | undefined;
  let parentSignal: AbortSignal | undefined;
  let unsubscribeInput: (() => void) | undefined;
  let tui: TUI | undefined;
  let widgetMounted = false;
  let cancelPendingYield: (() => void) | undefined;
  const archivedRooms = new Map<string, RoomArchiveSnapshot>();

  const notifier = new CompletionNotifier((message, options) => pi.sendMessage<unknown>(message, options));
  const getModes = () => queryModePresets(pi.events);

  const visibleBackgroundAgents = () => manager.list().filter((a) => a.background && !a.delivered);
  const visibleBackgroundRooms = () => manager.listRooms().filter((r) => r.background && !r.delivered);

  // Finished background agents/rooms stay visible until notified or explicitly fetched.
  const refreshWidget = () => {
    if (!context) return;
    const agents = visibleBackgroundAgents();
    const rooms = visibleBackgroundRooms();
    if (!agents.length && !rooms.length) {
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
      context.ui.setWidget(WIDGET_KEY, [...rooms.map(roomProgressLine), ...agents.map(progressLine)]);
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
        visibleBackgroundRooms,
      );
    });
  };

  const manager = new SubagentManager(
    refreshWidget,
    (agent) => notifier.onFinished(agent),
    (room) => {
      const snapshot = room.toArchiveSnapshot();
      archivedRooms.set(room.id, snapshot);
      try {
        pi.appendEntry?.(ROOM_ENTRY_TYPE, snapshot);
      } catch {
        // Persistence errors must never suppress completion notification.
      }
      notifier.onRoomFinished(room);
    },
  );

  const sessionFactory =
    (ctx: Parameters<typeof createChildSession>[0]) => (opts: Parameters<typeof createChildSession>[1]) =>
      createChildSession(ctx, opts, {
        activeTools: pi.getActiveTools(),
        ...(typeof pi.getAllTools === "function"
          ? {
              liveTools: () => pi.getAllTools(),
              allTools: pi.getAllTools().map((t) => ({
                name: t.name,
                exposure: t.exposure,
              })),
            }
          : {}),
        ...(typeof pi.getCommands === "function"
          ? {
              commands: pi.getCommands().map((c) => ({
                name: c.name,
                source: c.source,
                sourcePath: c.sourceInfo?.path,
                sourceKind: c.sourceInfo?.source,
              })),
            }
          : {}),
      });

  pi.registerTool(createSubagentTool(manager, sessionFactory, getModes));
  pi.registerTool(createGetResultTool(manager));
  pi.registerTool(createSteerTool(manager));
  pi.registerTool(createDiscussTool(manager, sessionFactory, getModes));
  pi.registerTool(createGetRoomTool(manager));
  pi.registerTool(createSteerRoomTool(manager));

  pi.registerMessageRenderer<NotificationDetails>(NOTIFICATION_TYPE, renderSubagentNotification);
  pi.registerMessageRenderer<RoomNotificationDetails>(ROOM_NOTIFICATION_TYPE, renderRoomNotification);

  // Order: archived history first, then finished live rooms, then running live rooms last
  // so default selection (last entry) opens the newest running room first.
  const collectRoomSources = (): RoomSource[] => {
    const liveRooms = manager.listRooms();
    const liveIds = new Set(liveRooms.map((r) => r.id));
    const sources: RoomSource[] = [];
    for (const [id, snapshot] of archivedRooms) {
      if (!liveIds.has(id)) {
        sources.push({ kind: "archive", snapshot });
      }
    }
    for (const room of liveRooms) {
      if (!room.isRunning) sources.push({ kind: "live", room });
    }
    for (const room of liveRooms) {
      if (room.isRunning) sources.push({ kind: "live", room });
    }
    return sources;
  };

  // Slash command: `/discuss <topic>` kicks off a distilled multi-model discussion.
  pi.registerCommand?.("discuss", {
    description: "Distill a problem and run a multi-subagent discussion room",
    handler: async (args, ctx) => {
      const topic = args.trim();
      if (!topic) {
        ctx.ui.notify("Usage: /discuss <problem or design question>", "warning");
        return;
      }
      const modes = getModes();
      const modeHint = formatModePresetsGuideline(modes);
      const instruction = [
        `Distill the following problem with any necessary repo context, then call \`discuss\` with at least 2 participants (using distinct models/perspectives where available) so they iterate until consensus and return the agreed solution to me.`,
        ...(modeHint ? [modeHint] : []),
        "",
        `Problem: ${topic}`,
      ].join("\n");
      pi.sendUserMessage(instruction, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
    },
  });

  // Slash command: `/room [id]` opens the live scrollable room viewer overlay.
  pi.registerCommand?.("room", {
    description: "Watch live multi-agent discussion rooms and send in-room guidance",
    handler: async (args, ctx) => {
      if (!ctx.hasUI || ctx.mode !== "tui") {
        const rooms = manager.listRooms();
        ctx.ui.notify(rooms.length ? rooms.map(roomProgressLine).join("\n") : "No discussion rooms in this session.", "info");
        return;
      }
      const requestedId = args.trim() || undefined;
      await ctx.ui.custom<void>(
        (screen, theme, _kb, done) => new RoomOverlay(screen, theme, collectRoomSources, requestedId, () => done(undefined)),
        {
          overlay: true,
          overlayOptions: { width: "90%", maxHeight: "85%", anchor: "center" },
        },
      );
    },
  });

  // Surface discovered mode presets to the parent model cleanly via promptGuidelines.
  pi.on("before_agent_start", (event) => {
    const guideline = formatModePresetsGuideline(getModes());
    if (guideline && Array.isArray(event.systemPromptOptions?.promptGuidelines)) {
      event.systemPromptOptions.promptGuidelines.push(guideline);
    }
  });

  // Pi exposes only the combined pending bit, not a committed-input event. With an
  // existing backlog, yield on steer intent: a later handler can still consume it.
  // With an empty queue wait for evidence of enqueueing before detaching.
  const scheduleYieldForSteer = (ctx: ExtensionContext) => {
    if (!manager.hasWaiters()) return;
    cancelPendingYield?.();
    if (ctx.hasPendingMessages()) {
      manager.yieldWaiters();
      return;
    }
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
      if (ctx.hasPendingMessages()) {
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
    // Allow direct `@member <msg>` or `@room <msg>` steering when a discussion room is active
    // and no image attachments would be dropped.
    const active = manager.activeRoom();
    const hasImages = Array.isArray(event.images) && event.images.length > 0;
    if (active?.isAcceptingSteer && !hasImages && typeof event.text === "string") {
      const match = event.text.trim().match(/^@([\w-]+)\s+([\s\S]+)$/);
      if (match) {
        const [, handle, body] = match;
        const normalized = handle!.toLowerCase();
        const isBroadcast = normalized === "room" || normalized === "all";
        const memberTarget = isBroadcast ? "all" : active.members.has(handle!) ? handle! : undefined;
        if (memberTarget && active.steer("user", body!.trim(), memberTarget)) {
          ctx.ui?.notify?.(
            `Sent to ${memberTarget === "all" ? "@room" : `@${memberTarget}`} in room ${active.id}.`,
            "info",
          );
          return { action: "handled" as const };
        }
      }
    }

    if (event.streamingBehavior === "steer" && manager.hasWaiters()) {
      scheduleYieldForSteer(ctx);
    }
    return undefined;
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
    archivedRooms.clear();

    // Hydrate previously archived rooms from session history so `/room` works across resume.
    const entries = ctx.sessionManager?.getEntries?.() ?? [];
    for (const entry of entries) {
      if (entry.type === "custom" && entry.customType === ROOM_ENTRY_TYPE && entry.data && typeof entry.data === "object") {
        const snap = entry.data as RoomArchiveSnapshot;
        if (typeof snap.roomId === "string") archivedRooms.set(snap.roomId, snap);
      }
    }

    if (!ctx.hasUI || ctx.mode !== "tui") return;

    // Register `@room` and `@<member>` autocomplete when a discussion room is actively running.
    // Tag only items created by this provider so ordinary `@file` completions stay untouched,
    // and inherit from `base` via Object.create to preserve all prototype methods.
    const ownItems = new WeakSet<object>();
    ctx.ui.addAutocompleteProvider?.((base) => {
      const provider = Object.create(base) as typeof base;
      provider.getSuggestions = async (lines, cursorLine, cursorCol, options) => {
        const active = manager.activeRoom();
        if (active?.isAcceptingSteer && cursorLine === 0) {
          const prefix = (lines[0] ?? "").slice(0, cursorCol);
          const match = prefix.match(/^@([\w-]*)$/);
          if (match) {
            const query = match[1]!.toLowerCase();
            const items = [
              { value: "@room ", label: "@room", description: `Broadcast to room ${active.id}` },
              ...active.memberOrder.map((name) => {
                const m = active.members.get(name)!;
                const model = m.agent.model?.id ?? m.config.model?.id;
                return { value: `@${name} `, label: `@${name}`, description: model ? `${m.config.role} (${model})` : m.config.role };
              }),
            ].filter((item) => item.label.slice(1).toLowerCase().startsWith(query));
            if (items.length > 0) {
              for (const item of items) ownItems.add(item);
              return { items, prefix };
            }
          }
        }
        return base.getSuggestions(lines, cursorLine, cursorCol, options);
      };
      provider.applyCompletion = (lines, cursorLine, cursorCol, item, prefix) => {
        if (ownItems.has(item)) {
          const line = lines[cursorLine] ?? "";
          const before = line.slice(0, cursorCol - prefix.length);
          const after = line.slice(cursorCol);
          const nextLines = [...lines];
          nextLines[cursorLine] = `${before}${item.value}${after}`;
          return { lines: nextLines, cursorLine, cursorCol: before.length + item.value.length };
        }
        return base.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
      };
      return provider;
    });

    // When only children/rooms are running Pi has no parent signal. Leave normal
    // interrupt path, pickers, autocomplete and draft-specific keys to the editor.
    unsubscribeInput = ctx.ui.onTerminalInput((data) => {
      if (!tui || !ctx.isIdle()) return;
      const keys = getKeybindings();
      const cancel = keys.getDefinition("app.interrupt") ? keys.matches(data, "app.interrupt") : matchesKey(data, "escape");
      if (!cancel || tui.hasOverlay() || ctx.ui.getEditorText()) return;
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
  pi.on("session_shutdown", async () => {
    unsubscribeInput?.();
    unsubscribeInput = undefined;
    await teardown();
    archivedRooms.clear();
    widgetMounted = false;
    tui = undefined;
    context = undefined;
  });
}
