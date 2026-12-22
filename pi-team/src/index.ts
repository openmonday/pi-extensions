/**
 * pi-team — in-process agents and multi-agent collaboration teams.
 *
 * Tools: agent, get_agent, steer_agent, team, get_team, steer_team.
 * Commands: /team, /teams.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, matchesKey, type TUI } from "@earendil-works/pi-tui";
import { createChildSession } from "#src/child-session";
import { progressLine, teamProgressLine } from "#src/format";
import { TeamManager } from "#src/manager";
import { formatModePresetsGuideline, queryModePresets } from "#src/modes";
import { CompletionNotifier, NOTIFICATION_TYPE, TEAM_NOTIFICATION_TYPE } from "#src/notifier";
import type { TeamArchiveSnapshot } from "#src/team";
import { TeamOverlay, type TeamSource } from "#src/team-overlay";
import {
  createAgentTool,
  createGetAgentTool,
  createGetTeamTool,
  createSteerAgentTool,
  createSteerTeamTool,
  createTeamTool,
} from "#src/tools";
import {
  type NotificationDetails,
  renderAgentNotification,
  renderTeamNotification,
  type TeamNotificationDetails,
  TeamWidget,
} from "#src/ui";

const WIDGET_KEY = "team";
const TEAM_ENTRY_TYPE = "team-session";
const STEER_CONFIRM_WINDOW_MS = 500;
const STEER_POLL_MS = 10;

export default function (pi: ExtensionAPI) {
  let context: ExtensionContext | undefined;
  let parentSignal: AbortSignal | undefined;
  let unsubscribeInput: (() => void) | undefined;
  let tui: TUI | undefined;
  let widgetMounted = false;
  let cancelPendingYield: (() => void) | undefined;
  const archivedTeams = new Map<string, TeamArchiveSnapshot>();

  const notifier = new CompletionNotifier((message, options) => pi.sendMessage<unknown>(message, options));
  const getModes = () => queryModePresets(pi.events);

  const visibleBackgroundAgents = () => manager.list().filter((a) => a.background && !a.delivered);
  const visibleBackgroundTeams = () => manager.listTeams().filter((t) => t.background && !t.delivered);

  // Finished background agents/teams stay visible until notified or explicitly fetched.
  const refreshWidget = () => {
    if (!context) return;
    const agents = visibleBackgroundAgents();
    const teams = visibleBackgroundTeams();
    if (!agents.length && !teams.length) {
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
      context.ui.setWidget(WIDGET_KEY, [...teams.map(teamProgressLine), ...agents.map(progressLine)]);
      return;
    }
    if (widgetMounted && tui) {
      tui.requestRender();
      return;
    }
    widgetMounted = true;
    context.ui.setWidget(WIDGET_KEY, (screen, theme) => {
      tui = screen;
      return new TeamWidget(
        screen,
        theme,
        visibleBackgroundAgents,
        () => context?.isIdle() ?? false,
        visibleBackgroundTeams,
      );
    });
  };

  const manager = new TeamManager(
    refreshWidget,
    (agent) => notifier.onFinished(agent),
    (team) => {
      const snapshot = team.toArchiveSnapshot();
      archivedTeams.set(team.id, snapshot);
      try {
        pi.appendEntry?.(TEAM_ENTRY_TYPE, snapshot);
      } catch {
        // Persistence errors must never suppress completion notification.
      }
      notifier.onTeamFinished(team);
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

  pi.registerTool(createAgentTool(manager, sessionFactory, getModes));
  pi.registerTool(createGetAgentTool(manager));
  pi.registerTool(createSteerAgentTool(manager));
  pi.registerTool(createTeamTool(manager, sessionFactory, getModes));
  pi.registerTool(createGetTeamTool(manager));
  pi.registerTool(createSteerTeamTool(manager));

  pi.registerMessageRenderer<NotificationDetails>(NOTIFICATION_TYPE, renderAgentNotification);
  pi.registerMessageRenderer<TeamNotificationDetails>(TEAM_NOTIFICATION_TYPE, renderTeamNotification);

  // Order: archived history first, then finished live teams, then running live teams last
  // so default selection (last entry) opens the newest running team first.
  const collectTeamSources = (): TeamSource[] => {
    const liveTeams = manager.listTeams();
    const liveIds = new Set(liveTeams.map((t) => t.id));
    const sources: TeamSource[] = [];
    for (const [id, snapshot] of archivedTeams) {
      if (!liveIds.has(id)) {
        sources.push({ kind: "archive", snapshot });
      }
    }
    for (const team of liveTeams) {
      if (!team.isRunning) sources.push({ kind: "live", team });
    }
    for (const team of liveTeams) {
      if (team.isRunning) sources.push({ kind: "live", team });
    }
    return sources;
  };

  const openTeamsOverlay = async (requestedId: string | undefined, ctx: ExtensionContext) => {
    if (!ctx.hasUI || ctx.mode !== "tui") {
      const teams = manager.listTeams();
      ctx.ui.notify(teams.length ? teams.map(teamProgressLine).join("\n") : "No agent teams in this session.", "info");
      return;
    }
    await ctx.ui.custom<void>(
      (screen, theme, _kb, done) => new TeamOverlay(screen, theme, collectTeamSources, requestedId, () => done(undefined)),
      {
        overlay: true,
        overlayOptions: { width: "90%", maxHeight: "85%", anchor: "center" },
      },
    );
  };

  // Slash command: `/team <task>` kicks off a multi-agent team; `/team` with no args opens the live viewer.
  pi.registerCommand?.("team", {
    description: "Run a multi-agent collaboration team (or watch live teams when called without arguments)",
    handler: async (args, ctx) => {
      const topic = args.trim();
      if (!topic) {
        await openTeamsOverlay(undefined, ctx);
        return;
      }
      const modes = getModes();
      const modeHint = formatModePresetsGuideline(modes);
      const instruction = [
        `Distill the following task with any necessary repo context, then call \`team\` with at least 2 participants (using distinct models/roles where available) so they collaborate, verify, and return the agreed outcome to me.`,
        ...(modeHint ? [modeHint] : []),
        "",
        `Task: ${topic}`,
      ].join("\n");
      pi.sendUserMessage(instruction, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
    },
  });

  // Slash command: `/teams [id]` opens the live scrollable team viewer overlay.
  pi.registerCommand?.("teams", {
    description: "Watch live multi-agent teams and send in-team guidance",
    handler: async (args, ctx) => {
      await openTeamsOverlay(args.trim() || undefined, ctx);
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
    // Allow direct `@member <msg>` or `@team <msg>` steering when a team is active
    // and no image attachments would be dropped.
    const active = manager.activeTeam();
    const hasImages = Array.isArray(event.images) && event.images.length > 0;
    if (active?.isAcceptingSteer && !hasImages && typeof event.text === "string") {
      const match = event.text.trim().match(/^@([\w-]+)\s+([\s\S]+)$/);
      if (match) {
        const [, handle, body] = match;
        const normalized = handle!.toLowerCase();
        const isBroadcast = normalized === "team" || normalized === "all";
        const memberTarget = isBroadcast ? "all" : active.members.has(handle!) ? handle! : undefined;
        if (memberTarget && active.steer("user", body!.trim(), memberTarget)) {
          ctx.ui?.notify?.(
            `Sent to ${memberTarget === "all" ? "@team" : `@${memberTarget}`} in team ${active.id}.`,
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
    archivedTeams.clear();

    // Hydrate previously archived teams from session history so `/teams` works across resume.
    const entries = ctx.sessionManager?.getEntries?.() ?? [];
    for (const entry of entries) {
      if (entry.type === "custom" && entry.customType === TEAM_ENTRY_TYPE && entry.data && typeof entry.data === "object") {
        const snap = entry.data as TeamArchiveSnapshot;
        if (typeof snap.teamId === "string") archivedTeams.set(snap.teamId, snap);
      }
    }

    if (!ctx.hasUI || ctx.mode !== "tui") return;

    // Register `@team` and `@<member>` autocomplete when a team is actively running.
    // Tag only items created by this provider so ordinary `@file` completions stay untouched,
    // and inherit from `base` via Object.create to preserve all prototype methods.
    const ownItems = new WeakSet<object>();
    ctx.ui.addAutocompleteProvider?.((base) => {
      const provider = Object.create(base) as typeof base;
      provider.getSuggestions = async (lines, cursorLine, cursorCol, options) => {
        const active = manager.activeTeam();
        if (active?.isAcceptingSteer && cursorLine === 0) {
          const prefix = (lines[0] ?? "").slice(0, cursorCol);
          const match = prefix.match(/^@([\w-]*)$/);
          if (match) {
            const query = match[1]!.toLowerCase();
            const items = [
              { value: "@team ", label: "@team", description: `Broadcast to team ${active.id}` },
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
    archivedTeams.clear();
    widgetMounted = false;
    tui = undefined;
    context = undefined;
  });
}
