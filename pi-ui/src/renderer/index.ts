import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { drainCompatIssues } from "../compat/pi-internals.ts";
import {
	type CompactStyleMode,
	type Config,
	config,
	consumeConfigLoadError,
	formatConfigStatus,
	normalizeConfig,
	setConfig,
	updateConfig,
} from "../config/config.ts";
import { foreignPatchOnAssistant, formatDiagnostics } from "../config/diagnostics.ts";
import { showCcstylePanel } from "../config/panel.ts";
import type { CompactThinkingController } from "../feature/thinking/compact.ts";
import { showTextPreview } from "../feature/context.ts";
import { installMainScreenDoRenderPatch, isLazyProxyTui } from "../utils/fullscreen-detect.ts";
import { installDottedParagraphs, refreshDottedParagraphs } from "./assistant-paragraphs.ts";
import {
	type CompactModeHooks,
	type CompactThinkingQuery,
	installCompactMode,
	refreshCompactModeComponents,
} from "./compact/mode.ts";
import {
	type DefaultModeHooks,
	installDefaultMode,
	installToolExpandedBackground,
} from "./default-mode.ts";
import { installCleanCopy } from "./mouse/clean-copy-patch.ts";
import { setHoveredToolGroup, setHoveredToolIo } from "./mouse/hover.ts";
import {
	ensureFullscreenViewportInput,
	installToolMouseInteraction,
	resetToolHoverState,
	restoreFullscreenViewportInput,
	scheduleSessionRender,
	TOOL_MOUSE_DISABLE,
	teardownToolMouseInteraction,
} from "./mouse/interaction.ts";
import { getToolMouseTui, noteNewTranscriptItem } from "./mouse/scroll.ts";
import {
	disposeStickyPromptPatches,
	installStickyPromptPatches,
	setStickyPromptTheme,
} from "./mouse/sticky-prompt.ts";
import { installStreamThrottle } from "./stream-throttle.ts";
import { setCodeBlockTheme } from "./tool/code-block.ts";
import { installWriteOverride, WriteExecutionMetadataStore } from "./tool/diff/index.ts";
import { prewarmShikiHighlight } from "./tool/diff/shiki-highlight.ts";
import { installToolGrouping, type ToolGroupingHooks } from "./tool/grouping.ts";
import {
	installMessageDisplayRendering,
	refreshMessageDisplays,
	setMessageDisplayTheme,
} from "./tool/message-display.ts";
import {
	installSubagentNotificationRenderer,
	refreshSubagentNotifications,
} from "./tool/subagent-notification.ts";
import {
	clearAllAnimations,
	clearLiveToolCalls,
	noteStreamingToolCalls,
	retireLiveToolCall,
} from "./tool/tool-state.ts";
import { disposeTranscriptGutter, refreshTranscriptGutter } from "./transcript/gutter.ts";
import { installTranscriptMode, teardownTranscriptMode } from "./transcript/mode.ts";
import { installUserMessageRender, refreshUserMessages } from "./user-message.ts";

/**
 * Claude Code Style for pi — assembly entry point.
 *
 * mode=on      -> default-mode (tool-card styling + expanded background)
 * mode=compact -> compact-mode (collapsed message summaries)
 * shared       -> tool-grouping / message-display / subagent-notification / mouse / write override
 */

let compactModeHooks: CompactModeHooks | undefined;

/** Shiki prewarm delay: let first paint and initial input take CPU before loading the highlighter. */
const SHIKI_PREWARM_DELAY_MS = 2_000;

function refreshCurrentTranscript(ctx?: any, toolGrouping?: ToolGroupingHooks): void {
	const tui = getToolMouseTui();
	refreshTranscriptGutter(tui);
	toolGrouping?.refresh(tui);
	refreshMessageDisplays(tui);
	refreshSubagentNotifications(tui);
	refreshUserMessages(tui);
	refreshDottedParagraphs(tui);
	refreshCompactModeComponents(tui);
	compactModeHooks?.refresh();
	tui?.requestRender?.(true);
	ctx?.ui?.requestRender?.(true);
}

function syncCompactMode(ctx: any): void {
	refreshCompactModeComponents(getToolMouseTui());
	compactModeHooks?.sync(ctx);
}

function applyStyleMode(mode: CompactStyleMode, ctx: any, toolGrouping?: ToolGroupingHooks): void {
	updateConfig({ mode });
	if (mode === "off") {
		// Native rendering: clear hover/click and disable mouse reporting to restore terminal wheel scrolling.
		resetToolHoverState();
		setHoveredToolGroup(null);
		setHoveredToolIo(null, null);
		// Lazy Proxy (regular/fullscreen) does not own reporting: regular keeps terminal scrollback
		// and fullscreen belongs to official TUI, so neither should be disabled here.
		const tui = getToolMouseTui();
		if (tui && !isLazyProxyTui(tui)) {
			tui.terminal?.write?.(TOOL_MOUSE_DISABLE);
		}
		// Remove fullscreen viewport wrapper: wheel step returns to official default and click/hover revert to official.
		restoreFullscreenViewportInput(tui);
	} else {
		// Switching back to on/compact: reinstall viewport wrapper (removed when off) to restore click/hover.
		ensureFullscreenViewportInput(getToolMouseTui());
		if (mode === "compact") {
			// Entering compact: collect current transcript first, then sync global expand state and patch ownership.
			syncCompactMode(ctx);
		}
	}
	// Resync immediately, then again one frame later (matching session_start) after panels/custom UI
	// unmount and main transcript remounts so switching never requires /reload.
	refreshCurrentTranscript(ctx, toolGrouping);
	scheduleSessionRender(() => {
		if (mode === "compact") syncCompactMode(ctx);
		refreshCurrentTranscript(ctx, toolGrouping);
	});
	ctx.ui.notify(`Claude Code style: ${mode}`, "info");
}

export default function (
	pi: ExtensionAPI,
	configOverride?: Partial<Config>,
	compactThinking?: CompactThinkingController,
) {
	// Optional override: integration tests do not rely on user global config.
	if (configOverride) setConfig(normalizeConfig({ ...config, ...configOverride }));
	const writeExecutionMetadata = new WriteExecutionMetadataStore();
	const mouseOwner = {};
	let installation:
		| {
				defaultMode: DefaultModeHooks;
				toolGrouping: ToolGroupingHooks;
				compactMode: CompactModeHooks;
				disposeMessageDisplay: () => void;
				disposeSubagentNotificationRenderer: () => void;
				disposeToolExpandedBackground: () => void;
				disposeDottedParagraphs: () => void;
				disposeStreamThrottle: () => void;
				disposeUserMessage: () => void;
		  }
		| undefined;

	// Deferred installs run outside any handler: Pi invalidates captured ctx on switch/fork/tree/shutdown,
	// so reading stale ctx in callbacks throws uncaught errors. Track, cancel, and swallow uniformly
	// (matching cc-my-pi `e4af1d6` #10).
	const deferredSessionWork = new Set<ReturnType<typeof setTimeout>>();
	const scheduleDeferred = (work: () => void, delayMs = 0): void => {
		const timer = setTimeout(() => {
			deferredSessionWork.delete(timer);
			try {
				work();
			} catch {
				/* stale ctx after session lifecycle change */
			}
		}, delayMs);
		deferredSessionWork.add(timer);
	};
	const cancelDeferredSessionWork = (): void => {
		for (const timer of deferredSessionWork) clearTimeout(timer);
		deferredSessionWork.clear();
	};
	pi.on("session_before_switch", () => {
		cancelDeferredSessionWork();
	});
	pi.on("session_before_fork", () => {
		cancelDeferredSessionWork();
	});
	pi.on("session_before_tree", () => {
		cancelDeferredSessionWork();
	});

	const ensureTuiInstallation = (ctx: any) => {
		if (ctx?.mode !== "tui" || !ctx?.hasUI) return undefined;
		// Rendering layer (tool styles/grouping) uses prototype/component patches; official fullscreen
		// layout renders these same components, so install for both modes.
		if (installation) return installation;
		// Differential render patch for regular main screen: changes above viewport no longer trigger scrollback-clearing fullRender.
		installMainScreenDoRenderPatch();
		// Sticky user prompt header: marker injection + fullscreen frame compositing.
		installStickyPromptPatches();
		// Fullscreen selection copy: strip tree lines / code boxes / expand hints (toggleable in /ccstyle).
		installCleanCopy();
		const defaultMode = installDefaultMode(writeExecutionMetadata);
		const toolGrouping = installToolGrouping(() => config.mode === "on");
		const compactMode = installCompactMode({
			query: compactThinking as CompactThinkingQuery | undefined,
			writeMetadata: writeExecutionMetadata,
		});
		compactModeHooks = compactMode;
		const disposeMessageDisplay = installMessageDisplayRendering();
		// pi-subagents completion notifications: replace lookup result instead of registering, so we own it regardless of load order and restore native on off.
		const disposeSubagentNotificationRenderer = installSubagentNotificationRenderer();
		const disposeUserMessage = installUserMessageRender();
		// Expanded background must install after compact-mode and dispose before compact on shutdown.
		const disposeToolExpandedBackground = installToolExpandedBackground();
		// Dotted paragraphs wrap outside compact-mode (install after, tear down before) and take downstream updateContent.
		const disposeDottedParagraphs = installDottedParagraphs();
		// Stream throttle wraps outside that: coalesce intermediate message_update frames only, pass final frames through.
		const streamThrottle = installStreamThrottle();
		// Shiki prewarm: dynamic import + WASM + dual themes load once (~100-200ms).
		// Defer until idle after first paint to avoid startup contention; usually finishes before
		// the first diff expands, falling back to lazy load otherwise. Session switches cancel pending prewarm.
		scheduleDeferred(() => prewarmShikiHighlight(), SHIKI_PREWARM_DELAY_MS);
		installation = {
			defaultMode,
			toolGrouping,
			compactMode,
			disposeMessageDisplay,
			disposeSubagentNotificationRenderer,
			disposeToolExpandedBackground,
			disposeDottedParagraphs,
			disposeStreamThrottle: streamThrottle.dispose,
			disposeUserMessage,
		};
		return installation;
	};

	pi.registerCommand("ccstyle", {
		description: "Configure Claude Code style and rich diff options",
		getArgumentCompletions: (prefix) => {
			const topLevel = [
				{ value: "on", label: "on", description: "Enable Claude Code style" },
				{
					value: "compact",
					label: "compact",
					description: "One summary line per assistant message",
				},
				{ value: "off", label: "off", description: "Use Pi's native renderer" },
				{ value: "status", label: "status", description: "Show full configuration" },
				{ value: "diag", label: "diag", description: "Show runtime and patch diagnostics" },
				{ value: "panel", label: "panel", description: "Open interactive settings panel" },
			];
			return topLevel.filter((item) => item.value.startsWith(prefix));
		},
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			if (!arg || arg === "panel" || arg === "on" || arg === "compact" || arg === "off") {
				if (ctx?.mode !== "tui" || !ctx?.hasUI) {
					ctx.ui?.notify?.("/ccstyle requires TUI mode", "warning");
					return;
				}
				const hooks = ensureTuiInstallation(ctx);
				if (!hooks) return;
				if (!arg || arg === "panel") {
					await showCcstylePanel(
						ctx,
						{ applyStyleMode, refreshCurrentTranscript },
						hooks.toolGrouping,
						compactThinking,
					);
				} else {
					applyStyleMode(arg as CompactStyleMode, ctx, hooks.toolGrouping);
				}
				return;
			}
			if (arg === "status") {
				ctx.ui.notify(`Claude Code style: ${formatConfigStatus(config)}`, "info");
				return;
			}
			if (arg === "diag") {
				const text = formatDiagnostics();
				if (ctx?.mode === "tui" && ctx?.hasUI && typeof ctx.ui?.custom === "function") {
					await showTextPreview(ctx, "ccstyle diag", text);
				} else {
					ctx.ui?.notify?.(text, "info");
				}
				return;
			}
			ctx.ui.notify("Usage: /ccstyle [on|compact|off|status|diag|panel]", "warning");
		},
	});

	pi.on("message_update", async (event) => {
		// Record tool IDs during declaration (before assistant message finishes): these tool rows are waiting to start
		// so the spinner should run even before Pi invokes markExecutionStarted.
		if (event.message?.role === "assistant") noteStreamingToolCalls(event.message);
		// Transcript right gutter: container detection relies on message components, so rescan after the first message lands
		// (shallow BFS hits immediately once installed; negligible overhead).
		refreshTranscriptGutter(getToolMouseTui());
		// compact-thinking wraps another layer on top of compact during session_start;
		// extension events dispatch before interactive-mode updateContent, so re-claim ownership here first.
		if (config.mode === "compact" && event.message?.role === "assistant") {
			compactModeHooks?.assertOwnership();
		}
	});

	// Accumulated count for jump-to-bottom button: +1 per block added while away from bottom.
	pi.on("message_start", async (event) => {
		const role = event.message?.role;
		// toolResult is rendered inside its tool card rather than as a standalone block; skip to avoid double counting.
		if (role === "user" || role === "assistant" || role === "custom") noteNewTranscriptItem();
	});

	pi.on("tool_execution_end", async (event) => {
		retireLiveToolCall(event?.toolCallId);
		if (config.mode !== "compact") return;
		// Refresh with a defer after Agent/other tools end so compact-thinking settles its final state first.
		const toolCallId: string | undefined = event?.toolCallId;
		scheduleDeferred(() => {
			compactModeHooks?.refreshToolCallMessage(toolCallId);
		});
	});

	pi.on("session_start", async (_event, ctx) => {
		// Toast once at startup if config file is corrupted (cleared on read so it stops bothering once fixed).
		try {
			const loadError = consumeConfigLoadError();
			if (loadError && ctx?.mode === "tui" && ctx?.hasUI) {
				ctx.ui.notify?.(loadError, "warning");
			}
		} catch {
			/* noop */
		}
		// Defer write ownership check one tick: other extensions also register tools in session_start and may not
		// be visible yet when this handler runs; registering early would collide (first-wins registry) and silently
		// drop the other extension's write. Wait until all session_start handlers finish for an authoritative check.
		scheduleDeferred(() => {
			installWriteOverride(pi, writeExecutionMetadata, (owner) => {
				// Make conflict visible: once another extension owns write, we yield rich diffs.
				ctx.ui?.notify?.(
					`ccstyle: write tool is owned by ${owner.path || owner.source}; rich diff yielded`,
					"warning",
				);
			});
		});
		const hooks = ensureTuiInstallation(ctx);
		// Warn once when required Pi internals are missing: prefer native fallback over silently broken state.
		const compatIssues = drainCompatIssues();
		if (compatIssues.length > 0) {
			const summary = compatIssues.map((issue) => `${issue.feature}: ${issue.missing}`).join(", ");
			// "What happened + how to fix": follows hermes error-surface pattern — give next steps
			// (downgrade/upgrade/diag) rather than only naming the symbol so drift isn't mistaken for an extension bug.
			ctx.ui?.notify?.(
				`ccstyle: incompatible with current Pi version; falling back to native rendering (${summary}). ` +
					`Run /ccstyle diag for details, or /ccstyle off temporarily.`,
				"warning",
			);
		}
		// Active patch-collision check: if we installed patches yet the top of updateContent isn't our named wrapper,
		// another UI extension loaded later and took over (e.g. pi-open-tui / pi-ui-extension / pi-diff).
		// Defer one tick until all session_start handlers finish (same as write ownership check).
		scheduleDeferred(() => {
			try {
				if (foreignPatchOnAssistant()) {
					ctx.ui?.notify?.(
						"ccstyle: another UI extension is wrapped outside ours; tool cards and diffs may not render. Run /ccstyle diag to inspect the patch chain.",
						"warning",
					);
				}
			} catch {
				/* ignore detection failure */
			}
		});
		// Mouse interaction is independent of the render layer: in fullscreen the render layer may yield (hooks undefined)
		// while tool click / jump-to-bottom still need installing; keep after render-layer install to preserve order.
		if (ctx?.mode === "tui" && ctx?.hasUI) installToolMouseInteraction(ctx, mouseOwner);
		// Transcript viewer shares input listening with mouse interaction; install alongside it.
		installTranscriptMode(ctx);
		if (!hooks) return;
		hooks.toolGrouping.setTheme(ctx.ui.theme);
		setMessageDisplayTheme(ctx.ui.theme);
		setCodeBlockTheme(ctx.ui.theme);
		setStickyPromptTheme(ctx.ui.theme);
		ctx.ui.setStatus("ccstyle", undefined);
		// Collect resumed transcript first, then sync compact patches and global expand state.
		syncCompactMode(ctx);
		// Transcript right gutter: messages are already on the tree on resume, rescan immediately;
		// if tui ref or components aren't ready yet, next-frame scheduleSessionRender covers it.
		refreshTranscriptGutter(getToolMouseTui());
		// compact-thinking's session_start runs after this handler (wrapping another updateContent layer above us);
		// defer another sync so compact ends up outermost. History replay also finishes after this: sync settles
		// the trailing round based on ctx.isIdle() because no later message arrives to close it.
		scheduleDeferred(() => syncCompactMode(ctx));
		// History replay runs after session_start; defer settling the trailing round until replay finishes,
		// otherwise with no following message its summary stays stuck on Running.
		scheduleDeferred(() => compactModeHooks?.settleIdleRound());
		scheduleSessionRender(() => {
			hooks.toolGrouping.refresh(getToolMouseTui());
			refreshTranscriptGutter(getToolMouseTui());
			// /reload and /resume rebuild transcript before session_start: swap our renderer onto mounted notification cards.
			refreshSubagentNotifications(getToolMouseTui());
		});
	});

	pi.on("session_compact", async (_event, ctx) => {
		const hooks = ensureTuiInstallation(ctx);
		// Compaction rebuilds the transcript without session_start. Rebind after
		// other TUI extensions may have replaced the root input dispatcher.
		if (ctx?.mode === "tui" && ctx?.hasUI) installToolMouseInteraction(ctx, mouseOwner);
		installTranscriptMode(ctx);
		if (!hooks) return;
		hooks.toolGrouping.setTheme(ctx.ui.theme);
		setMessageDisplayTheme(ctx.ui.theme);
		setCodeBlockTheme(ctx.ui.theme);
		setStickyPromptTheme(ctx.ui.theme);
		syncCompactMode(ctx);
		refreshTranscriptGutter(getToolMouseTui());
		scheduleSessionRender(() => {
			syncCompactMode(ctx);
			hooks.toolGrouping.refresh(getToolMouseTui());
			refreshTranscriptGutter(getToolMouseTui());
		});
	});

	pi.on("session_tree", async (_event, ctx) => {
		// Sync both on current frame and next frame after session tree rebuild to replace stale component refs.
		if (ctx?.mode !== "tui" || !ctx?.hasUI) return;
		syncCompactMode(ctx);
		refreshTranscriptGutter(getToolMouseTui());
		scheduleSessionRender(() => {
			syncCompactMode(ctx);
			refreshTranscriptGutter(getToolMouseTui());
		});
	});

	pi.on("tool_execution_start", async (_event, ctx) => {
		installation?.toolGrouping.setTheme(ctx.ui.theme);
		setCodeBlockTheme(ctx.ui.theme);
		noteNewTranscriptItem();
	});

	pi.on("turn_end", async () => {
		clearLiveToolCalls();
	});

	pi.on("agent_end", async () => {
		clearLiveToolCalls();
	});
	pi.on("agent_settled", async () => {
		// Settle only after retries/recovery/queued continuations finish so ongoing turns aren't marked finished early.
		// Once settled, close any trailing round that had no text finish (tool-only round) so it doesn't stay Running.
		compactModeHooks?.settleFinishedRound();
	});

	pi.on("session_shutdown", async () => {
		cancelDeferredSessionWork();
		writeExecutionMetadata.clear();
		// Clear on shutdown before early return on installation; leftover IDs would animate in the next session.
		clearLiveToolCalls();
		// Mouse interaction is independent of render layer: under fullscreen installation is undefined,
		// yet onTerminalInput listeners and handleViewportInput wrappers still need disposal.
		teardownToolMouseInteraction(mouseOwner);
		// Right gutter is an instance-level wrapper independent of render-layer ownership; dispose before guard.
		disposeTranscriptGutter();
		// Ctrl+O transcript mode is also independent of render-layer ownership.
		teardownTranscriptMode();
		const current = installation;
		if (current?.defaultMode.isOwner() !== true) return;
		current.defaultMode.shutdown();
		current.toolGrouping.shutdown();
		current.disposeToolExpandedBackground();
		// Dotted paragraphs sit outside compact: unwrap them first to return updateContent to compact, then unwrap compact.
		current.disposeStreamThrottle();
		current.disposeDottedParagraphs();
		current.compactMode.shutdown();
		compactModeHooks = undefined;
		current.disposeMessageDisplay();
		current.disposeUserMessage();
		current.disposeSubagentNotificationRenderer();
		disposeStickyPromptPatches();
		clearAllAnimations();
		installation = undefined;
	});
}

// ---- Public exports: symbols consumed by entry point / tests ----
export { getCompactThinkingConfig } from "../config/config.ts";
export {
	preservesOriginalRenderer,
	shouldRenderRichDiff,
} from "./default-mode.ts";
export { installToolMouseInteraction } from "./mouse/interaction.ts";
export {
	isMcpToolDefinition,
	mcpToolTitle,
} from "./tool/mcp-title.ts";
export { SHOW_MORE_LABEL } from "./tool/result.ts";
export {
	ExpandedToolIoView,
	ExpandedToolResultText,
	formatToolInputArgs,
} from "./tool/tool-io.ts";
