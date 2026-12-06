/**
 * Compact mode: each assistant message with toolCalls collapses into an accumulating
 * summary line (`Ran for 8s, bash×2, read×2`), edit/write render standalone title rows
 * (`✓ write <path> (+25 -0)`), and ordinary tools have no standalone row when collapsed.
 * When expanded (Ctrl+O / fullscreen click), assistant text renders natively and thinking +
 * tool cards go into a state-tinted panel (restoring compact-thinking / native Pi or
 * dedicated renderers inside). edit/write reuse mode=on rich diff and
 * `editDiffCollapsedLines` / `writeDiffCollapsedLines` / `expandedPreviewMaxLines`.
 * Agent/Task family: calls count toward summary only; tool cards stay collapsed (avoids pending->done height flicker).
 * edit/write and ask_user_question stay outer: excluded from summary counts and keep standalone rows when collapsed.
 * Once an outer row appears in a message, the current round finishes in place (no settle grace period)
 * and subsequent messages start a new round: the summary line therefore folds one contiguous run of tool calls.
 * Once settled, this round's outer rows sit below the summary line, which covers the preceding tool run;
 * while running, they stay in place and the summary pins at the writable bottom edge.
 * User messages are hard round boundaries: when a steer message lands mid-round or a prior round ends without text,
 * the round closes in place and later messages start a new round. Custom notices/summaries are neither members
 * nor intruders: they stay in place between segments without breaking stats or being relocated.
 * Bottom Agents/Tasks panels are handled by independent pi-subagents/pi-tasks widgets, not hoisted from tool cards.
 *
 * Live watch state (round running / settle grace period): text matches collapsed form; summary line and
 * a single slot card (`⎿` + newest block: growing thinking preview, or latest tool in round with running preferred)
 * mount at the end of the round in the transcript container (tail component, after anchor/tools and before next message).
 * Thinking grows in place without rotating; slot swaps only when a new thinking block or tool call arrives.
 * Mounting the summary at the tail is deliberate: while running it stays at the writable viewport bottom,
 * so on completion `Running...` flips to `Ran for` in place in scrollback; inside anchor it could be pushed
 * out of the viewport by tools/diffs and freeze. (Standalone unmounted anchors fall back to in-component behavior.)
 *
 * Tool counts: `read` deduplicated by non-empty path; others counted by call (first-seen order); edit/write excluded.
 * Duration = elapsed round wall clock; `Running...` while active, `Ran for` when done.
 * abort/error/length status lines mount outside the summary so folding never hides them.
 * Final agent round summary is owned exclusively by feature/agent-summary (bash/read/edit (incl. write)/other).
 *
 * Patch lifecycle follows repo conventions: Symbol ownership, dispose restores only methods still
 * owned by this installation, and re-entry guards prevent residual closure recursion across /reload.
 */
import {
	AssistantMessageComponent,
	CustomMessageComponent,
	SkillInvocationMessageComponent,
	ToolExecutionComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { Spacer } from "@earendil-works/pi-tui";
import { getAssistantMessagePrototype, getToolExecutionPrototype } from "../../compat/pi-internals.ts";
import { config } from "../../config/config.ts";
import { subscribeTicker } from "../../feature/shell/spinner/ticker.ts";
import { isTranscriptComponent } from "../transcript/scope.ts";

const COMPACT_ROUND_TAIL_KEY = Symbol.for("ccstyle.compactRoundTail");

/** Compact round tail lines (summary + slot card) mounted in chat; skipped by the transcript viewer. */
export function isCompactRoundTail(value: unknown): boolean {
	return Boolean(value && typeof value === "object" && (value as any)[COMPACT_ROUND_TAIL_KEY]);
}

import { walkComponentTree } from "../../utils/component-tree.ts";
import {
	ASSISTANT_REENTRY_KEY,
	ASSISTANT_SET_EXPANDED_KEY,
	ASSISTANT_TOGGLE_ROUND_KEY,
	COMPACT_MODE_PATCH_KEY,
	COMPACT_THINKING_PATCH_KEY,
	PATCH_NAME_KEY,
	PROTOTYPE_ORIGINAL_KEY,
	patchRegistry,
	TOOL_GROUPING_PARENT_KEY,
} from "../../utils/patch-keys.ts";
import { compactRoundCard } from "./card.ts";
import {
	appendStopStatus,
	compactAssistantLineComponent,
	compactLiveSlot,
} from "./live.ts";
import {
	buildMessagesSummary,
	type CompactThinkingQuery,
	EDIT_WRITE_TOOLS,
	messageStopStatus,
	OUTER_TOOLS,
	roundStopStatus,
} from "./summary.ts";
import { compactEditWriteLines } from "./tool-lines.ts";
import { getToolMouseTui } from "../mouse/scroll.ts";
import type { WriteExecutionMetadataStore } from "../tool/diff/write-execution.ts";
import { isLiveToolCall, scheduleAnimation } from "../tool/tool-state.ts";
import { refreshTranscriptComponent } from "../transcript/refresh.ts";

export { stripSlotHint } from "./card.ts";
export type { CompactThinkingQuery } from "./summary.ts";
export {
	animateCompactThinkingText,
	buildMessageSummary,
	formatThoughtDuration,
	messageStopStatus,
	styleCompactThinkingText,
} from "./summary.ts";

/** Pi's native components and extensions may hold separate pi-tui copies; check Spacer beyond instanceof. */
function isSpacerComponent(value: any): boolean {
	return value instanceof Spacer || value?.constructor?.name === "Spacer";
}

/**
 * Grace period (ms) before collapsing after a round ends. Text tokens often arrive before toolCalls;
 * folding immediately would flash collapse-then-reopen. Replaced immediately if a new round starts during the window.
 */
const FOLD_SETTLE_MS = 250;
/** Fallback retry delay when a round still shows Running after agent_settled (Codex settle watchdog pattern). */
const SETTLE_WATCHDOG_MS = 2_000;

function isAssistantComponent(value: any): boolean {
	return value instanceof AssistantMessageComponent;
}

function isToolComponent(value: any): boolean {
	return value instanceof ToolExecutionComponent;
}

/** Once a member leaves a round it is no longer part of the outer panel, so clicking other cards won't skip collapsing it. */
function clearRoundAnchor(component: any): void {
	if (!component || Object.getOwnPropertyDescriptor(component, "roundAnchor")?.get) return;
	delete component.roundAnchor;
}

function detachAssistantExpansion(component: any): void {
	if (
		typeof component?.[ASSISTANT_SET_EXPANDED_KEY] !== "function" ||
		component.setExpanded !== component[ASSISTANT_SET_EXPANDED_KEY]
	) {
		return;
	}
	delete component.setExpanded;
	delete component[ASSISTANT_SET_EXPANDED_KEY];
	delete component[ASSISTANT_TOGGLE_ROUND_KEY];
	delete component[ASSISTANT_REENTRY_KEY];
	clearRoundAnchor(component);
}

/** Used by mouse-interaction to identify clickable compact assistant rows (active in compact mode only). */
export function isCompactAssistantComponent(value: unknown): boolean {
	if (config.mode !== "compact" || !value || typeof value !== "object") return false;
	const component = value as any;
	return (
		typeof component[ASSISTANT_SET_EXPANDED_KEY] === "function" &&
		component.setExpanded === component[ASSISTANT_SET_EXPANDED_KEY]
	);
}

export type CompactModeHooks = {
	/** Sync after session events: ownership, global expand state, mounted components. */
	sync(ctx: any): void;
	/** Re-render all tracked assistant/tool components (used on mode switch). */
	refresh(): void;
	/** Re-claim assistant patch in compact mode (sits above compact-thinking). */
	assertOwnership(): void;
	/** Re-render the assistant message containing toolCallId (refresh when thinking finishes). */
	refreshToolCallMessage(toolCallId: string | undefined): void;
	/**
	 * Settle trailing round when session is idle. After replay/style-switch/reload,
	 * no subsequent message arrives to close the final message; query session liveness instead of guessing from shape.
	 */
	settleIdleRound(): void;
	/** Agent finished this run: settle any trailing round still in live state so it doesn't stay Running. */
	settleFinishedRound(): void;
	shutdown(): void;
};

type CompactModeInstallDeps = {
	query?: CompactThinkingQuery;
	writeMetadata: WriteExecutionMetadataStore;
	/** Whether session is idle; injected in tests, production uses ctx.isIdle. */
	isIdle?: () => boolean;
};

type CompactModePatch = {
	active: boolean;
	prototype: any;
	assistantInstalled: (...args: any[]) => any;
	assistantOriginal: (...args: any[]) => any;
	assistantNative: (...args: any[]) => any;
	toolInstalledRender: (width: number) => string[];
	toolInstalledUpdateDisplay: () => void;
	toolOriginalRender: (width: number) => string[];
	toolOriginalUpdateDisplay: () => void;
	assertAssistantOwnership: () => void;
	dispose: () => void;
};

const trackedAssistantComponents = new Set<any>();
const trackedToolComponents = new Set<any>();
let hoveredAssistantComponent: any;

/**
 * Round tail record: summary line (plus slot card when live) mounted as a sibling
 * at the end of the round in the transcript container rather than inside anchor.
 * Mutable content inside anchor stops reaching scrollback once tools/diffs push it
 * above the viewport (regular main screen diffs only the visible region), freezing
 * `Running` on the last frame before eviction; the tail stays at the writable bottom
 * so `Ran for` lands in scrollback history.
 * Held at module level (like trackedAssistantComponents) for dedup and cleanup across /reload.
 */
type MountedRoundTail = {
	host: any;
	container: any;
	parts: any[];
	round: any;
};
const tailByAnchor = new WeakMap<object, MountedRoundTail>();
const mountedTails = new Set<MountedRoundTail>();

export function setHoveredCompactAssistant(component: any): boolean {
	if (hoveredAssistantComponent === component) return false;
	hoveredAssistantComponent = component;
	return true;
}

/**
 * Called when a tool inside an expanded whole-round card is clicked to expand:
 * lets compact's forced collapse allow this one and collapses any other expanded
 * tool in the same round (single-expand). No-op for tools outside rounds.
 */
let roundToolExpansion: { markUserExpanded(tool: any): void } | undefined;

export function markCompactRoundToolExpanded(tool: any): void {
	roundToolExpansion?.markUserExpanded(tool);
}

/**
 * Bind the leading separator blank row to the expanded panel on the same tail
 * so it doesn't split behind anchor text (panel on tail, blank stuck in message).
 * Having childAtRow return null marks it a panel member and routes missed hits to the outer panel.
 */
function panelBoundSpacer(): any {
	return {
		render: () => [""],
		childAtRow: () => null,
		invalidate() {},
	};
}

/** Marker for panels whose viewport needs re-pinning on collapse. */
const panelViewportBeforeExpand = new WeakSet<object>();

function capturePanelViewport(card: any): void {
	if (!card) return;
	panelViewportBeforeExpand.add(card);
}

function restorePanelViewport(card: any): void {
	if (!panelViewportBeforeExpand.delete(card)) return;
	const view = getToolMouseTui()?.getPrimaryScrollView?.();
	if (!view) return;
	// Do not restore pre-expand snapshot: user may have scrolled inside the panel while expanded, so jumping back would feel jumpy.
	// Panel sits below summary line, so collapsing only removes rows below it; keep current scrollTop so summary stays put;
	// if clamped to the new bottom, scrollTo automatically restores followingEnd (and clears followSuppressedAtEnd).
	if (typeof view.scrollTo === "function" && typeof view.scrollTop === "number") {
		view.scrollTo(view.scrollTop);
	}
}

/** expanded is captured in rich diff closure; cache collapsed/expanded slots separately to avoid per-frame parseDiff. */
function ensureAssistantSetExpanded(component: any): void {
	if (
		typeof component[ASSISTANT_SET_EXPANDED_KEY] === "function" &&
		component.setExpanded === component[ASSISTANT_SET_EXPANDED_KEY]
	) {
		return;
	}
	if (typeof component.setExpanded === "function") {
		detachAssistantExpansion(component);
		if (typeof component.setExpanded === "function") return;
	}
	const installed = function (this: any, expanded: boolean) {
		if (config.mode !== "compact") {
			detachAssistantExpansion(this);
			return;
		}
		const toggleRound = this[ASSISTANT_TOGGLE_ROUND_KEY];
		if (typeof toggleRound === "function") {
			toggleRound(expanded);
			return;
		}
		this.expanded = expanded;
		if (typeof this.updateContent === "function" && this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	};
	component[ASSISTANT_SET_EXPANDED_KEY] = installed;
	component.setExpanded = installed;
}

function collectMountedComponents(root: any): void {
	if (!root || typeof root !== "object") return;
	const assistants = new Set<any>();
	const tools = new Set<any>();
	walkComponentTree(root, (value: any) => {
		if (isAssistantComponent(value)) {
			assistants.add(value);
			// Install setExpanded on instances only in compact mode to avoid Ctrl+O/mouse regressions under on/off.
			if (config.mode === "compact") ensureAssistantSetExpanded(value);
		} else if (isToolComponent(value)) {
			tools.add(value);
		}
	});
	// Only replace tracked sets when components are actually found. When panels/custom UI are open, root often lacks
	// transcript, so clearing then would drop instances registered during live updateContent/updateDisplay and
	// force /reload after /ccstyle toggles.
	if (assistants.size > 0 || tools.size > 0) {
		trackedAssistantComponents.clear();
		trackedToolComponents.clear();
		for (const component of assistants) trackedAssistantComponents.add(component);
		for (const component of tools) trackedToolComponents.add(component);
	} else if (config.mode === "compact") {
		for (const component of trackedAssistantComponents) ensureAssistantSetExpanded(component);
	}
}

export function installCompactMode(deps: CompactModeInstallDeps): CompactModeHooks {
	const previous = patchRegistry.get<CompactModePatch>(COMPACT_MODE_PATCH_KEY);
	if (previous) previous.dispose();

	const assistantPrototype = getAssistantMessagePrototype();
	const toolPrototype = getToolExecutionPrototype();
	// Missing Pi internals: bail out of the compact patch suite and fall back to native rendering.
	if (!assistantPrototype || !toolPrototype) {
		return {
			sync() {},
			refresh() {},
			assertOwnership() {},
			refreshToolCallMessage() {},
			settleIdleRound() {},
			settleFinishedRound() {},
			shutdown() {},
		};
	}
	const patch: CompactModePatch = {
		active: true,
		prototype: assistantPrototype,
		assistantInstalled: undefined as any,
		assistantOriginal: assistantPrototype.updateContent,
		assistantNative: assistantPrototype.updateContent,
		toolInstalledRender: undefined as any,
		toolInstalledUpdateDisplay: undefined as any,
		toolOriginalRender: toolPrototype.render,
		toolOriginalUpdateDisplay: toolPrototype.updateDisplay,
		assertAssistantOwnership: () => {},
		dispose: () => {},
	};

	const passThroughAssistant = (component: any, message: any, isStreaming?: boolean): any => {
		const self = component as any;
		if (self[ASSISTANT_REENTRY_KEY] === patch)
			return patch.assistantNative.call(component, message, isStreaming);
		self[ASSISTANT_REENTRY_KEY] = patch;
		try {
			return patch.assistantOriginal.call(component, message, isStreaming);
		} finally {
			delete self[ASSISTANT_REENTRY_KEY];
		}
	};

	type CompactRound = {
		anchor: any;
		messages: Map<any, any>;
		detachedMessages: any[];
		active: boolean;
		suppressedToolIds: Set<string>;
		/** Tool IDs rendered inline in the live slot; returned to outer layer when the round ends with the slot. */
		liveSlotToolIds: Set<string>;
		/** End timestamp of the post-finish grace period; stays in live watch state until elapsed. */
		settleUntil?: number;
		/** Finish requested while round still has live work (streaming message or running tool): fulfill when idle. */
		endRequest?: { endTimestamp?: number };
		/** Outer tool call (edit/write/ask) appeared in this segment: seal here and do not merge later messages. */
		outerSealed?: boolean;
		/** Message already has toolCall while tool component has not mounted yet: redraw slot on first updateDisplay. */
		pendingLiveTool?: boolean;
		foldTimer?: ReturnType<typeof setTimeout>;
		/** Round wall-clock origin so Running duration increments continuously. */
		startedAt: number;
		/** Process wall-clock origin when this round was seen; message timestamps don't advance during tool runs. */
		wallStartedAt: number;
		endedAt?: number;
		/** Round tail row (summary + live slot) mounted at the round's end in the transcript container. */
		tail?: MountedRoundTail;
	};
	/** Generation counter for post-agent_settled settle watchdog: multiple settles on one round honor only the latest. */
	let settleGeneration = 0;
	let activeRound: CompactRound | undefined;
	let roundByComponent = new WeakMap<object, CompactRound>();
	/** Rounds created in this pass (including adopted ones): registry for sweeping orphan tails. */
	const liveRounds = new Set<CompactRound>();
	const expandedRoundToolIds = new Set<string>();
	/** Round tools explicitly opened by user; forced collapse preserves these IDs. */
	const explicitRoundToolIds = new Set<string>();
	const liveSlotToolIds = new Set<string>();
	const pendingFoldRounds = new Set<CompactRound>();
	let uiRef: { requestRender?: (force?: boolean) => void } | undefined;
	let roundTickUnsubscribe: (() => void) | null = null;
	let lastRoundTickAt = 0;
	/** 1-second round summary clock + Running shimmer cadence (250ms on shared ticker). */
	const ROUND_TICK_INTERVAL_MS = 250;
	let idleRef: (() => boolean) | undefined = deps.isIdle;

	/** All rounds seen by this process: active, created in this pass, settling, or still holding a mounted tail. */
	const allRounds = (): CompactRound[] => {
		const rounds = new Set<CompactRound>();
		if (activeRound) rounds.add(activeRound);
		for (const round of liveRounds) rounds.add(round);
		for (const round of pendingFoldRounds) rounds.add(round);
		for (const tail of mountedTails) {
			const round = tail.round as CompactRound | undefined;
			if (round) rounds.add(round);
		}
		return [...rounds];
	};

	/** Session idle state: source of truth for round liveness; assume busy if unavailable (safer to keep Running). */
	const sessionIdle = (): boolean => {
		try {
			return idleRef?.() === true;
		} catch {
			return false;
		}
	};

	const roundWallMs = (round: CompactRound): number => {
		const end = round.active ? Date.now() : (round.endedAt ?? Date.now());
		return Math.max(1, end - round.startedAt);
	};

	const summarize = (messages: Iterable<any>, runningActive?: boolean, round?: CompactRound) =>
		buildMessagesSummary(
			messages,
			deps.query,
			runningActive,
			round ? roundWallMs(round) : undefined,
		);

	const stopRoundTick = (): void => {
		roundTickUnsubscribe?.();
		roundTickUnsubscribe = null;
	};

	/** Keep ticking while any round needs it: active rounds increment duration, deferred endRequests wait for work to finish. */
	const roundTickNeeded = (): boolean => {
		for (const round of allRounds()) {
			if (round.active || round.endRequest !== undefined) return true;
		}
		return false;
	};

	// Self-driven tick: getter recomputes wall clock during render and drives Running shimmer (setCompactSummaryActive).
	// Runs on the shared 90ms ticker (acting once every 250ms accumulated) instead of spawning a separate timer.
	const ensureRoundTick = (): void => {
		if (roundTickUnsubscribe) return;
		lastRoundTickAt = Date.now();
		roundTickUnsubscribe = subscribeTicker(() => {
			if (!patch.active || !roundTickNeeded()) {
				stopRoundTick();
				return;
			}
			const now = Date.now();
			if (now - lastRoundTickAt < ROUND_TICK_INTERVAL_MS) return;
			lastRoundTickAt = now;
			for (const round of allRounds()) retryDeferredFinalize(round);
			settleStrandedRounds();
			try {
				// Non-force: preserve fullscreen layout cache and diff rendering.
				uiRef?.requestRender?.();
			} catch {
				/* no UI */
			}
		});
	};

	/** Live watch state: active round, or round still within its post-finish grace period (slot card still on screen). */
	const roundLive = (round: CompactRound): boolean =>
		round.active || (round.settleUntil !== undefined && Date.now() < round.settleUntil);

	const clearFoldTimer = (round: CompactRound): void => {
		if (round.foldTimer !== undefined) {
			clearTimeout(round.foldTimer);
			round.foldTimer = undefined;
		}
		round.settleUntil = undefined;
		pendingFoldRounds.delete(round);
	};

	/** Valid timestamp for round boundary adoption: must look like epoch ms (rejects stub or seconds values). */
	const isUsableTimestamp = (value: unknown): value is number =>
		typeof value === "number" &&
		Number.isFinite(value) &&
		value >= 1_600_000_000_000 &&
		value <= Date.now() + 60_000;

	/** End round active state without repainting. Later message timestamps preserve replay duration;
	 * same-message timestamps stay fixed and live rounds use process wall clock so history isn't closed to "now".
	 * While the round still has live work, record endRequest only — flipping to `Ran for` early would report running tools as finished. */
	const finalizeRound = (round: CompactRound, endTimestamp?: number): boolean => {
		clearFoldTimer(round);
		if (roundHasLiveWork(round)) {
			round.endRequest ??= { endTimestamp };
			return false;
		}
		round.endRequest = undefined;
		round.active = false;
		if (round.endedAt === undefined) {
			let fallback = 0;
			for (const message of roundMessages(round)) {
				if (isUsableTimestamp(message?.timestamp) && message.timestamp > fallback) {
					fallback = message.timestamp;
				}
			}
			const stamped = isUsableTimestamp(endTimestamp) ? endTimestamp : fallback;
			if (stamped > round.startedAt) round.endedAt = stamped;
			else if (typeof round.wallStartedAt === "number") {
				round.endedAt = round.startedAt + Math.max(0, Date.now() - round.wallStartedAt);
			} else round.endedAt = Math.max(round.startedAt, Date.now());
		}
		if (activeRound === round) {
			activeRound = undefined;
			// Another active round or pending finalization still running: keep shimmer and ticker alive.
			const stillLive = roundTickNeeded();
			deps.query?.setCompactSummaryActive?.(stillLive);
			if (!stillLive) stopRoundTick();
		}
		return true;
	};

	/**
	 * End round active state; when render=true, wait FOLD_SETTLE_MS grace period before collapsing.
	 * Grouping semantics stay intact: activeRound yields immediately so new messages won't join a closing round.
	 * Skips entirely while live work remains: round stays live until work completes.
	 */
	const endRound = (round: CompactRound, render = false, endTimestamp?: number): void => {
		const wasActive = round.active;
		if (!finalizeRound(round, endTimestamp)) return;
		if (!render || !wasActive) {
			if (render) renderRound(round);
			return;
		}
		if (round.foldTimer !== undefined) return;
		round.settleUntil = Date.now() + FOLD_SETTLE_MS;
		pendingFoldRounds.add(round);
		round.foldTimer = setTimeout(() => {
			round.foldTimer = undefined;
			round.settleUntil = undefined;
			pendingFoldRounds.delete(round);
			renderRound(round);
		}, FOLD_SETTLE_MS);
	};

	/**
	 * Fulfill a pending endRequest: once work finishes, finalize and repaint immediately so summary flips from Running to Ran for.
	 * Hooked into tool finish and tick without creating another timer.
	 */
	const retryDeferredFinalize = (round: CompactRound): boolean => {
		const request = round.endRequest;
		if (!request || roundHasLiveWork(round)) return false;
		endRound(round, true, request.endTimestamp);
		renderRound(round);
		return true;
	};

	/**
	 * Seal a segment cut by an outer row (edit/write/ask): finalize immediately without grace period.
	 * The grace period exists for "text token arrives before toolCall" double transitions; at an outer boundary
	 * the summary segment is already complete, so collapse immediately for `Ran for` and remove the slot card.
	 * If tools in this round are still running, queue endRequest so summary keeps `Running` until they finish.
	 */
	const sealRound = (round: CompactRound, endTimestamp?: number): void => {
		finalizeRound(round, endTimestamp);
		renderRound(round);
	};

	/** Immediately collapse rounds still in grace period when a new round takes over, merging two transitions into one. */
	const flushSettle = (): void => {
		for (const round of [...pendingFoldRounds]) {
			clearFoldTimer(round);
			renderRound(round);
		}
	};

	const renderAssistantWithoutThinking = (
		component: any,
		message: any,
		isStreaming?: boolean,
	): any => {
		const content = Array.isArray(message?.content) ? message.content : [];
		const result = passThroughAssistant(
			component,
			{
				...message,
				content: content.filter((item: any) => item?.type !== "thinking"),
			},
			isStreaming,
		);
		component.lastMessage = message;
		return result;
	};

	/** Single-expand in compact: collapse one expanded tool card. */
	const collapseTool = (tool: any): void => {
		if (typeof tool?.setExpanded === "function") tool.setExpanded(false);
		else {
			tool.expanded = false;
			tool.updateDisplay?.();
		}
	};

	/** Collapse expanded tool cards matching a predicate. */
	const collapseTools = (shouldCollapse: (tool: any) => boolean): void => {
		for (const tool of trackedToolComponents) {
			if (tool.expanded === true && shouldCollapse(tool)) collapseTool(tool);
		}
	};

	const markRoundToolUserExpanded = (tool: any): void => {
		const id = String(tool?.toolCallId ?? "");
		if (!id || !expandedRoundToolIds.has(id)) return;
		for (const other of trackedToolComponents) {
			const otherId = String(other?.toolCallId ?? "");
			if (other === tool || !expandedRoundToolIds.has(otherId) || other.expanded !== true) continue;
			explicitRoundToolIds.delete(otherId);
			collapseTool(other);
		}
		explicitRoundToolIds.add(id);
	};
	roundToolExpansion = { markUserExpanded: markRoundToolUserExpanded };

	const roundMessages = (round: CompactRound): any[] => [
		...round.messages.values(),
		...round.detachedMessages,
	];

	const roundToolCallIds = (round: CompactRound): Set<string> => {
		const ids = new Set<string>();
		for (const message of roundMessages(round)) {
			for (const item of Array.isArray(message?.content) ? message.content : []) {
				if (item?.type === "toolCall" && typeof item.id === "string") ids.add(item.id);
			}
		}
		return ids;
	};

	/**
	 * Whether the round still has live work: member messages still streaming or round tools lacking final results.
	 * Finalization must wait for work to finish, otherwise the summary reports running tools as `Ran for`.
	 * pendingLiveTool covers the gap where toolCall is in the message before its component mounts: wait for it even after stream stops.
	 * Recomputed only in renderRoundLive when components are missing; idle replay won't spawn components so it won't stick on Running.
	 */
	const roundHasLiveWork = (round: CompactRound): boolean => {
		if (round.pendingLiveTool && !sessionIdle()) return true;
		for (const component of round.messages.keys()) {
			if (component?.isStreaming === true) return true;
		}
		const ids = roundToolCallIds(round);
		if (ids.size === 0) return false;
		for (const tool of trackedToolComponents) {
			const id = tool?.toolCallId;
			if (typeof id !== "string" || !ids.has(id)) continue;
			if (isRunningTool(tool)) return true;
			// Component mounted before markExecutionStarted: declared ID is still waiting for dispatch.
			if (!sessionIdle() && isLiveToolCall(id) && (!tool.result || tool.isPartial === true)) {
				return true;
			}
		}
		return false;
	};

	/**
	 * Mount summary line only when there is content to summarize: ordinary tools (outside edit/write/ask) or non-empty thinking.
	 * Rounds with only outer cards don't mount one — those cards expand individually and an empty summary would only jump the view.
	 */
	const roundHasSummaryContent = (round: CompactRound): boolean => {
		for (const message of roundMessages(round)) {
			for (const item of Array.isArray(message?.content) ? message.content : []) {
				if (item?.type === "thinking" && String(item.thinking ?? "").trim()) return true;
				if (
					item?.type === "toolCall" &&
					typeof item.name === "string" &&
					!OUTER_TOOLS.has(item.name)
				) {
					return true;
				}
			}
		}
		return false;
	};

	/**
	 * Transcript container owning anchor (pi chatContainer).
	 * Prefer the parent pointer attached by grouping patch on addChild; otherwise search tui tree for direct parent.
	 */
	const tailContainerOf = (anchor: any): any => {
		const keyed = anchor?.[TOOL_GROUPING_PARENT_KEY];
		if (keyed && Array.isArray(keyed.children) && keyed.children.includes(anchor)) {
			return keyed;
		}
		let found: any;
		walkComponentTree(getToolMouseTui(), (value: any) => {
			if (found) return false;
			if (Array.isArray(value?.children) && value.children.includes(anchor)) {
				found = value;
				return false;
			}
			return undefined;
		});
		return found;
	};

	/** Direct parent container in the tree; cached container can go stale after TUI switch/reparent. */
	const containerOfHost = (host: any): any => {
		let found: any;
		walkComponentTree(getToolMouseTui(), (value: any) => {
			if (found) return false;
			if (Array.isArray(value?.children) && value.children.includes(host)) {
				found = value;
				return false;
			}
			return undefined;
		});
		return found;
	};

	/** Round member check: assistant component in this round, or tool (incl. group container) belonging to this round. */
	const roundMemberMatcher = (round: CompactRound): ((value: any) => boolean) => {
		const ids = roundToolCallIds(round);
		const matchesTool = (value: any): boolean =>
			typeof value?.toolCallId === "string" && ids.has(value.toolCallId);
		return (value: any): boolean =>
			round.messages.has(value) ||
			matchesTool(value) ||
			(Array.isArray(value?.children) && value.children.some(matchesTool));
	};

	/** User messages (including skill invocation blocks) are hard round boundaries. */
	const isUserMessageComponent = (value: any): boolean =>
		value instanceof UserMessageComponent || value instanceof SkillInvocationMessageComponent;

	/**
	 * Transparent rows inside a round: custom notices (system hints, extension injections) are neither members
	 * nor intruders. When landing between two members they stay in place without breaking stats or relocating below summary.
	 * Only user messages are hard boundaries; summary/compaction blocks close at their own message boundaries.
	 */
	const isTransparentComponent = (value: any): boolean => value instanceof CustomMessageComponent;

	/**
	 * Whether a user message separates the new component from existing round members (indicating a new round:
	 * a steer message landed mid-round, or the prior round ended without text before a new user prompt).
	 * Returns false while the component is unmounted (re-evaluated on session replay refresh).
	 */
	const crossesUserMessage = (round: CompactRound, component: any): boolean => {
		const container = tailContainerOf(round.anchor);
		const children = container?.children;
		if (!Array.isArray(children)) return false;
		const index = children.indexOf(component);
		if (index < 0) return false;
		const isMember = roundMemberMatcher(round);
		for (let i = index - 1; i >= 0; i--) {
			if (isMember(children[i])) return false;
			if (isUserMessageComponent(children[i])) return true;
		}
		return false;
	};

	/**
	 * Active round eligible to merge into. Returns undefined if separated by a user message so the caller
	 * closes the old round and starts a new one — preventing rounds from spanning user messages and moving them past the tail.
	 */
	const joinableActiveRound = (component: any): CompactRound | undefined =>
		activeRound && !crossesUserMessage(activeRound, component) ? activeRound : undefined;

	/** Get merge target; close old round first if separated by a user message (single transition on grace period, new round takes over immediately). */
	const joinOrCreateRound = (component: any, message: any): CompactRound => {
		const joinable = joinableActiveRound(component);
		if (!joinable && activeRound) finishRound(activeRound, message?.timestamp);
		return joinable ?? createRound(component, message);
	};

	/** Actual container holding the tail host; fall back to tree search if cached container is stale. */
	const tailHostContainer = (tail: MountedRoundTail): any =>
		containerOfHost(tail.host) ??
		(tail.container?.children?.includes?.(tail.host) === true ? tail.container : undefined);

	/** Detach tail from its actual container so stale caches don't leave orphaned rows on the tree. */
	const removeTailHost = (tail: MountedRoundTail): void => {
		tailHostContainer(tail)?.removeChild?.(tail.host);
	};

	const ensureTailHost = (round: CompactRound): MountedRoundTail => {
		if (round.tail) return round.tail;
		// Remove any stale round tail left on the same anchor (after reset/rebuild) to prevent duplicate summaries.
		const stale = tailByAnchor.get(round.anchor);
		if (stale) {
			removeTailHost(stale);
			mountedTails.delete(stale);
			tailByAnchor.delete(round.anchor);
		}
		const tail: MountedRoundTail = { host: undefined, container: undefined, parts: [], round };
		const host: any = {
			[COMPACT_ROUND_TAIL_KEY]: true,
			outputPad: Number(round.anchor?.outputPad) || 0,
			children: [],
			render: (width: number) => tail.parts.flatMap((part: any) => part?.render?.(width) ?? []),
			childAtRow(localRow: number, width: number) {
				let offset = 0;
				for (const part of tail.parts) {
					const lines = part?.render?.(width);
					const count = Array.isArray(lines) ? lines.length : 0;
					if (localRow < offset + count) {
						return part?.childAtRow?.(localRow - offset, width) ?? null;
					}
					offset += count;
				}
				return null;
			},
			invalidate: () => {
				for (const part of tail.parts) part?.invalidate?.();
			},
		};
		Object.defineProperty(host, "expanded", {
			configurable: true,
			get: () => tail.round?.anchor?.expanded === true,
			set: (value: boolean) => {
				const anchor = tail.round?.anchor;
				if (anchor) anchor.expanded = value;
			},
		});
		// Click/hover ownership shares the expand entry with anchor; toggle rebuilds on each renderRound, forward by lookup.
		// Dereference dynamically via tail.round since anchor may be swapped during adopt/rebuild.
		ensureAssistantSetExpanded(host);
		Object.defineProperty(host, "roundAnchor", {
			configurable: true,
			get: () => tail.round?.anchor,
		});
		host[ASSISTANT_TOGGLE_ROUND_KEY] = (expanded: boolean) =>
			tail.round?.anchor?.[ASSISTANT_TOGGLE_ROUND_KEY]?.(expanded);
		tail.host = host;
		tailByAnchor.set(round.anchor, tail);
		mountedTails.add(tail);
		round.tail = tail;
		return tail;
	};

	/** Outer rows sit below the summary line; exclude them as pre-summary members during positioning. */
	const isOuterToolRow = (ids: Set<string>, value: any): boolean =>
		typeof value?.toolCallId === "string" &&
		ids.has(value.toolCallId) &&
		OUTER_TOOLS.has(String(value.toolName ?? ""));

	/**
	 * Position the tail host. Target: live round (running/grace period) & collapsed -> container end,
	 * pinning the counter at the writable bottom edge so arriving prompt/custom items land above it
	 * instead of pushing it off-bottom into two split lines; otherwise (settled or expanded round) ->
	 * before this round's first outer row (outer rows cut the segment so summary covers preceding tools),
	 * or after the last member if no outer rows; intruders move below the summary line. Expanded rounds
	 * don't pin to end even while live: expanded cards belong at round origin, not pushed between later messages.
	 * Skip container mutation if tail is already in position: expand/collapse only swaps tail.parts, and
	 * unnecessary remove/insert cycles are what cause summary lines to jump.
	 */
	const syncTailPosition = (round: CompactRound): void => {
		const tail = round.tail;
		if (!tail?.host) return;
		const container =
			tail.container?.children?.includes?.(round.anchor) === true
				? tail.container
				: tailContainerOf(round.anchor);
		if (!container || !Array.isArray(container.children)) return;
		tail.container = container;
		const children = container.children as any[];
		const ids = roundToolCallIds(round);
		const live = roundLive(round);
		const isMember = roundMemberMatcher(round);
		// After settling, this round's outer rows (edit/write/ask) move below the summary line;
		// while running, they stay put so the summary pins at the writable bottom edge.
		const staysAbove = (value: any): boolean =>
			isMember(value) && (!isOuterToolRow(ids, value) || live);
		const pinToEnd = live && round.anchor?.expanded !== true;
		/** Summary lands before the first outer row: the outer row closes that tool segment here. */
		const outerFirst = (list: any[]): number => {
			if (live) return -1;
			for (let i = 0; i < list.length; i++) if (isOuterToolRow(ids, list[i])) return i;
			return -1;
		};
		const current = children.indexOf(tail.host);
		// Compute target index before touching the tail; skip the whole block if already in place.
		let last = -1;
		for (let i = 0; i < children.length; i++) {
			if (children[i] === tail.host || !staysAbove(children[i])) continue;
			last = i;
		}
		const outer = outerFirst(children);
		// Move forward if an outer row sits above summary; if already below, don't cross it again or it ping-pongs each frame.
		let desired = pinToEnd || last < 0 ? children.length - 1 : last + 1;
		if (!pinToEnd && outer >= 0 && outer < current) desired = outer;
		if (current === desired) return;
		if (current >= 0) children.splice(current, 1);
		let first = -1;
		last = -1;
		for (let i = 0; i < children.length; i++) {
			if (!staysAbove(children[i])) continue;
			if (first < 0) first = i;
			last = i;
		}
		const lastMember = last >= 0 ? children[last] : undefined;
		const intruders: any[] = [];
		for (let i = last - 1; i > first; i--) {
			// User messages always stay put: moving them would push someone else's message underneath.
			// Same for custom notices: transparent rows in the round, neither counted nor relocated.
			if (
				staysAbove(children[i]) ||
				isUserMessageComponent(children[i]) ||
				isTransparentComponent(children[i])
			) {
				continue;
			}
			intruders.unshift(children.splice(i, 1)[0]);
		}
		if (lastMember) last = children.indexOf(lastMember);
		const outerAfter = outerFirst(children);
		const insertAt = outerAfter >= 0 ? outerAfter : last < 0 ? children.length : last + 1;
		if (pinToEnd) {
			// Live round: push intruders after last member, tail stays at container end.
			children.splice(insertAt, 0, ...intruders);
			children.push(tail.host);
		} else {
			children.splice(insertAt, 0, tail.host, ...intruders);
		}
		tail.host[TOOL_GROUPING_PARENT_KEY] = container;
	};

	const unmountRoundTail = (round: CompactRound): void => {
		const tail = round.tail;
		if (!tail) return;
		round.tail = undefined;
		removeTailHost(tail);
		mountedTails.delete(tail);
		if (tailByAnchor.get(round.anchor) === tail) tailByAnchor.delete(round.anchor);
	};

	/**
	 * pi appends new tool cards at container end (after the tail): push the owning round's
	 * tail back to the end on updateDisplay. Only live/grace-period rounds still spawn tools.
	 */
	const syncTailForTool = (toolCallId: string): void => {
		if (!toolCallId) return;
		for (const round of allRounds()) {
			if (!roundToolCallIds(round).has(toolCallId)) continue;
			// Work finished after tool settled: fulfill pending endRequest immediately so summary flips to Ran for.
			if (retryDeferredFinalize(round)) return;
			// Slot was drawn on message_update before tool component existed: fill it once component arrives.
			// Streaming arg updates take this path too so the slot card updates its content.
			if (round.pendingLiveTool || roundLive(round)) renderRound(round);
			else if (round.tail) syncTailPosition(round);
			return;
		}
	};

	/**
	 * Inherit prior round across refresh rebuilds: resetRounds clears the index without detaching
	 * compact tails, so leftover tails carry the old round. Replaying the same message on the same
	 * component (lastMessage replay) counts as a rebuild — keep wall-clock start, detached tool history,
	 * and the tail component itself; already-ended rounds go straight to collapsed state (no swing back
	 * to Running or re-playing grace period), while active ones reattach wall clock so Running keeps ticking.
	 */
	const adoptPriorRound = (round: CompactRound, message: any): void => {
		let prior: CompactRound | undefined;
		for (const tail of mountedTails) {
			const stale = tail.round as CompactRound | undefined;
			if (
				stale &&
				// Match component first: replay may produce a new message object (session reload/rebuild),
				// so checking message identity alone would miss adopting the round and strand its summary.
				(stale.anchor === round.anchor ||
					stale.messages.has(round.anchor) ||
					stale.detachedMessages.includes(message))
			) {
				prior = stale;
				break;
			}
		}
		if (!prior) return;
		round.startedAt = prior.startedAt;
		if (typeof prior.wallStartedAt === "number") round.wallStartedAt = prior.wallStartedAt;
		if (prior.detachedMessages.length) round.detachedMessages.push(...prior.detachedMessages);
		if (!prior.active) {
			round.active = false;
			round.endedAt = prior.endedAt ?? round.startedAt;
		}
		const tail = prior.tail;
		if (tail) {
			prior.tail = undefined;
			if (tailByAnchor.get(prior.anchor) === tail) tailByAnchor.delete(prior.anchor);
			tail.round = round;
			tailByAnchor.set(round.anchor, tail);
			round.tail = tail;
		}
	};

	/** Create a new live round: start timestamp uses real message time (Date.now would collapse a whole replayed turn to 1ms). */
	const createRound = (anchor: any, message: any): CompactRound => {
		const round: CompactRound = {
			anchor,
			messages: new Map(),
			detachedMessages: [],
			active: true,
			suppressedToolIds: new Set(),
			liveSlotToolIds: new Set(),
			startedAt: isUsableTimestamp(message?.timestamp) ? message.timestamp : Date.now(),
			wallStartedAt: Date.now(),
		};
		liveRounds.add(round);
		activateRound(round);
		adoptPriorRound(round, message);
		return round;
	};

	/**
	 * Tail mount entry: makeParts produces content by render state (collapsed: [summary], live:
	 * [summary, slotCard]); identity determines hover/click owner (host in tail mode, hit-test lands
	 * directly on it). When anchor is unmounted from any container (standalone render), fall back to
	 * contentContainer to match previous behavior.
	 */
	const mountRoundTail = (round: CompactRound, makeParts: (identity: any) => any[]): void => {
		if (!tailContainerOf(round.anchor)) {
			// anchor is not in any container (standalone/unmounted): fall back inside anchor to match prior behavior.
			unmountRoundTail(round);
			for (const part of makeParts(round.anchor)) {
				round.anchor?.contentContainer?.addChild?.(part);
			}
			return;
		}
		const tail = ensureTailHost(round);
		tail.parts = makeParts(tail.host);
		tail.host.children = tail.parts;
		syncTailPosition(round);
	};

	/**
	 * Trailing block is still thinking = thinking is still growing; any following text or toolCall ends it.
	 * Live watch mode previews only this; finished thinking folds into the summary line with no Thought row left on screen.
	 */
	const hasTrailingThinking = (message: any): boolean => {
		const content = Array.isArray(message?.content) ? message.content : [];
		for (let i = content.length - 1; i >= 0; i--) {
			const item = content[i];
			if (item?.type === "thinking") return true;
			if (item?.type === "toolCall") return false;
			if (item?.type === "text" && String(item.text ?? "").trim()) return false;
		}
		return false;
	};

	/** Running tool: execution started and no final result yet. */
	const isRunningTool = (tool: any): boolean =>
		tool?.executionStarted === true && (!tool.result || tool.isPartial === true);

	/**
	 * Live watch state: body + summary render like collapsed, adding one slot card below summary.
	 * - Thinking: preview only the last message still thinking (its block is the newest content);
	 * - Tool: takes the slot only when no thinking is active; running preferred, else latest in round (kept when done);
	 * - Slot holds a single block (thinking or tool), rotating only on a new thinking block or tool call;
	 * - All round tools are owned by the slot card so the outer layer renders no standalone rows.
	 * Visibility is decided solely here; on round end (renderRound inactive), only the slot card disappears.
	 */
	const renderRoundLive = (
		round: CompactRound,
		stopStatus: { text: string; kind: string } | string | undefined,
		getSummary: () => string,
	): void => {
		// Message still thinking = newest active content; takes slot priority.
		let previewComponent: any;
		for (const [component, message] of round.messages) {
			if (hasTrailingThinking(message)) previewComponent = component;
		}

		const thinkingKids: any[] = [];
		for (const [component, message] of round.messages) {
			if (component === previewComponent) {
				passThroughAssistant(component, message);
				const kids = Array.isArray(component.contentContainer?.children)
					? [...component.contentContainer.children]
					: [];
				component.contentContainer?.clear?.();
				// Extract only thinking preview blocks into the slot; finished thinking folds into the summary line.
				for (const kid of kids) {
					if (typeof kid?.setHintHovered === "function") thinkingKids.push(kid);
				}
			}
			// Text renders in place per message regardless of round fold state; abort/error on non-anchor
			// members still rolls up to the outer anchor without repeating per member.
			renderAssistantWithoutThinking(
				component,
				component === round.anchor ? message : { ...message, stopReason: "stop" },
			);
		}

		const toolsById = new Map<string, any>();
		for (const tool of trackedToolComponents) {
			if (typeof tool?.toolCallId === "string") toolsById.set(tool.toolCallId, tool);
		}
		let runningTool: any;
		let lastTool: any;
		let missingTool = false;
		for (const [, message] of round.messages) {
			for (const item of Array.isArray(message?.content) ? message.content : []) {
				if (item?.type !== "toolCall" || typeof item.id !== "string") continue;
				const tool = toolsById.get(item.id);
				// edit/write keep their own compact rows and do not enter the slot.
				if (OUTER_TOOLS.has(String(tool?.toolName ?? item.name ?? ""))) continue;
				round.liveSlotToolIds.add(item.id);
				liveSlotToolIds.add(item.id);
				// pi's message_update calls updateContent before constructing tool components: counted this frame,
				// but component won't enter the slot until updateDisplay. Flag it to repaint once the component arrives.
				if (!tool) {
					missingTool = true;
					continue;
				}
				lastTool = tool;
				if (isRunningTool(tool)) runningTool = tool;
			}
		}
		round.pendingLiveTool = missingTool;
		// Single block in slot: active thinking is newest; otherwise latest tool in round (grows in place while running, kept when done).
		const slotTool = thinkingKids.length > 0 ? undefined : (runningTool ?? lastTool);
		const cardItems: Array<{ child?: any; tool?: any }> = slotTool
			? [{ tool: slotTool }]
			: thinkingKids.map((child) => ({ child }));

		const anchor = round.anchor;
		const pad = Number(anchor.outputPad) || 0;
		// Mount summary + slot card as the round tail (end of round in transcript container, not inside anchor):
		// stays at the writable viewport bottom while running so `Ran for` lands in scrollback in place,
		// instead of leaving a frozen `Running` frame pushed above the viewport.
		mountRoundTail(round, (identity) => {
			const parts: any[] = [
				compactAssistantLineComponent(identity, getSummary, deps.query, {
					isHovered: () => hoveredAssistantComponent === identity,
				}),
			];
			if (cardItems.length > 0) {
				parts.push(
					compactLiveSlot(
						compactRoundCard(
							cardItems,
							(tool, innerWidth) => patch.toolOriginalRender.call(tool, innerWidth),
							false,
							true,
						),
						pad,
					),
				);
			}
			return parts;
		});
		appendStopStatus(anchor, stopStatus);
	};

	const renderRound = (round: CompactRound): void => {
		const messages = roundMessages(round);
		const stopStatus = roundStopStatus(messages);
		if (stopStatus) endRound(round);
		// While Running, recompute duration on every render (with wall-clock floor); fixed once ended.
		// During grace period the round is already settled, so summary gives `Ran for` while slot card lingers briefly.
		const getSummary = () => summarize(roundMessages(round), round.active, round);
		const summary = getSummary();
		for (const id of round.suppressedToolIds) expandedRoundToolIds.delete(id);
		round.suppressedToolIds.clear();
		// When the round collapses (or is not expanded), forget the user's single-expand choice and collapse
		// panel-owned tools together: without the second step, a clicked tool keeps expanded=true, hits the
		// pass-through branch in toolInstalledRender, and renders as an extra standalone card once the panel closes.
		if (round.anchor.expanded !== true) {
			const ids = roundToolCallIds(round);
			for (const id of ids) explicitRoundToolIds.delete(id);
			collapseTools(
				(tool) =>
					ids.has(String(tool.toolCallId ?? "")) && !OUTER_TOOLS.has(String(tool.toolName ?? "")),
			);
		}
		for (const id of round.liveSlotToolIds) liveSlotToolIds.delete(id);
		round.liveSlotToolIds.clear();
		// Leave pendingLiveTool for renderRoundLive to recompute: clearing here would erase the trigger
		// during the very repaint triggered by the arriving tool component, leaving the slot empty.

		for (const [component, message] of round.messages) {
			component.lastMessage = message;
			ensureAssistantSetExpanded(component);
			// Tail uses a getter pointing to anchor; members use the same property name so inner tool clicks recognize the same round.
			if (!Object.getOwnPropertyDescriptor(component, "roundAnchor")?.get) {
				component.roundAnchor = round.anchor;
			}
			component[ASSISTANT_TOGGLE_ROUND_KEY] = (expanded: boolean) => {
				const wasExpanded = round.anchor.expanded === true;
				if (expanded && !wasExpanded) capturePanelViewport(round.anchor);
				for (const member of round.messages.keys()) member.expanded = expanded;
				if (!expanded) {
					for (const id of round.suppressedToolIds) expandedRoundToolIds.delete(id);
					round.suppressedToolIds.clear();
				}
				renderRound(round);
				if (!expanded && wasExpanded) restorePanelViewport(round.anchor);
			};
		}

		if (round.anchor.expanded === true) {
			// Rounds with no summarizable content never enter expanded state: no summary line exists, and expanding would pull body text back to round start.
			if (!roundHasSummaryContent(round)) {
				for (const member of round.messages.keys()) member.expanded = false;
				round.anchor.expanded = false;
			}
		}
		if (round.anchor.expanded === true) {
			// Expanded content stays at the summary line's position: after the round's last member (including write/edit).
			// Putting it inside anchor would jump to round start and overlap intermediate write/edit cards.
			// When anchor isn't mounted in transcript, fall back inside anchor.
			const mounted = Boolean(tailContainerOf(round.anchor));
			const toolsById = new Map<string, any>();
			for (const tool of trackedToolComponents) {
				if (typeof tool?.toolCallId === "string") toolsById.set(tool.toolCallId, tool);
			}
			// Assistant text renders natively outside the panel (panel holds only thinking + tool cards).
			// Group contiguous thinking/tool runs into panels; emit text before panels, otherwise thinking
			// inside a message ([thinking, text, toolCall]) would sit above the text.
			const anchorChildren: any[] = [];
			let cardItems: Array<{ child?: any; tool?: any }> = [];
			// Pure spacer runs don't split a panel; return them to the owning message component
			// (usually the leading blank line before the previous text block).
			const flushPanel = (spacerOwner: any = round.anchor) => {
				if (cardItems.length === 0) return;
				if (cardItems.every((item) => !item.tool && isSpacerComponent(item.child))) {
					for (const item of cardItems) {
						spacerOwner?.contentContainer?.addChild?.(item.child);
					}
				} else {
					// Leave 1 outer blank row above the panel: panel bg matches userMessage, so without space they
					// look merged; top padding inside the card adds 1 row to keep top/bottom symmetric.
					// That blank must move with the panel (childAtRow participates in panel split), hence panelBoundSpacer.
					anchorChildren.push(panelBoundSpacer());
					anchorChildren.push(
						compactRoundCard(
							cardItems,
							(tool, innerWidth) => patch.toolOriginalRender.call(tool, innerWidth),
							// Whole-round expanded card: inner tool rows map to the tool component for secondary click-to-expand.
							true,
						),
					);
				}
				cardItems = [];
			};
			// Outside blocks (text + its leading blank) render in place on their own component: when expanded,
			// assistant text does not migrate across messages, nor does it split the panel — cardItems spans
			// across messages so the round's thinking/tools form one shared panel at the end instead of fragmenting.
			const takeChild = (component: any, child: any, outside: boolean) => {
				if (!outside) {
					cardItems.push({ child });
					return;
				}
				component.contentContainer?.addChild?.(child);
			};
			const placedToolIds = new Set<string>();
			const placeTool = (id: string, fallbackName?: string) => {
				const tool = toolsById.get(id);
				if (!tool || OUTER_TOOLS.has(String(tool.toolName ?? fallbackName ?? ""))) return;
				if (placedToolIds.has(id)) return;
				placedToolIds.add(id);
				cardItems.push({ tool });
			};
			type LocalEntry = { outside: boolean; child?: any; toolId?: string; toolName?: string };
			for (const [component, message] of round.messages) {
				passThroughAssistant(component, message);
				const kids = Array.isArray(component.contentContainer?.children)
					? [...component.contentContainer.children]
					: [];
				component.contentContainer?.clear?.();
				const cursor = { i: 0 };
				let inThinkingRun = false;
				// Collect this message's items first so text (with leading Spacer) always emits before panel items.
				const local: LocalEntry[] = [];
				const takeRun = (outside: boolean) => {
					while (cursor.i < kids.length && isSpacerComponent(kids[cursor.i])) {
						local.push({ outside, child: kids[cursor.i++] });
					}
					if (cursor.i < kids.length) local.push({ outside, child: kids[cursor.i++] });
				};
				for (const item of Array.isArray(message?.content) ? message.content : []) {
					if (item?.type === "thinking") {
						if (!String(item.thinking ?? "").trim()) continue;
						if (!inThinkingRun) {
							takeRun(false);
							inThinkingRun = true;
						}
						continue;
					}
					inThinkingRun = false;
					if (item?.type === "text" && String(item.text ?? "").trim()) {
						takeRun(true);
						continue;
					}
					if (item?.type === "toolCall" && typeof item.id === "string") {
						local.push({ outside: false, toolId: item.id, toolName: item.name });
					}
				}
				while (cursor.i < kids.length) local.push({ outside: false, child: kids[cursor.i++] });
				for (const entry of local) if (entry.outside) takeChild(component, entry.child, true);
				for (const entry of local) {
					if (entry.outside) continue;
					if (entry.toolId) placeTool(entry.toolId, entry.toolName);
					else takeChild(component, entry.child, false);
				}
			}
			for (const message of round.detachedMessages) {
				for (const item of Array.isArray(message?.content) ? message.content : []) {
					if (item?.type === "toolCall" && typeof item.id === "string") {
						placeTool(item.id, item.name);
					}
				}
			}
			const ids = roundToolCallIds(round);
			for (const id of ids) {
				round.suppressedToolIds.add(id);
				expandedRoundToolIds.add(id);
				if (!placedToolIds.has(id)) placeTool(id);
			}
			// Round expansion opens only the outer card. Ordinary tools stay collapsed so long outputs don't
			// recursively fill the screen; tools explicitly opened by user (explicitRoundToolIds) are preserved.
			collapseTools(
				(tool) =>
					ids.has(String(tool.toolCallId ?? "")) &&
					!OUTER_TOOLS.has(String(tool.toolName ?? "")) &&
					!explicitRoundToolIds.has(String(tool.toolCallId ?? "")),
			);
			flushPanel();
			// anchorChildren holds only panel parts (spacer + panelBoundSpacer are childAtRow components):
			// mount panel at the summary line's spot; text already sits on each component.
			if (mounted) {
				if (anchorChildren.length > 0) mountRoundTail(round, () => anchorChildren);
				else unmountRoundTail(round);
			} else {
				unmountRoundTail(round);
				for (const child of anchorChildren) round.anchor.contentContainer.addChild(child);
			}
			// Tools inside expanded card show their own error; keep abort/length on outer layer so it isn't hidden in a collapsed tool.
			appendStopStatus(round.anchor, stopStatus);
			return;
		}

		if (roundLive(round)) {
			// Live watch state: single slot card (active thinking preview + current tool), removed automatically when round ends.
			renderRoundLive(round, stopStatus, getSummary);
			return;
		}

		for (const [component, message] of round.messages) {
			if (component === round.anchor) {
				renderAssistantWithoutThinking(component, message);
				// Do not mount empty summary (getter can also be briefly empty at Running start).
				// Likewise skip rounds that only have outer cards: summary has nothing to aggregate.
				if ((summary || round.active) && (round.active || roundHasSummaryContent(round))) {
					mountRoundTail(round, (identity) => [
						compactAssistantLineComponent(identity, getSummary, deps.query, {
							isHovered: () => hoveredAssistantComponent === identity,
						}),
					]);
				} else {
					unmountRoundTail(round);
				}
				// Tool rows are hidden when collapsed: abort/error/length must mount outside the summary.
				appendStopStatus(component, stopStatus);
			} else {
				// Member text likewise stays on its own component; stop status is reported once on the outer anchor.
				renderAssistantWithoutThinking(component, { ...message, stopReason: "stop" });
			}
		}
	};

	const activateRound = (round: CompactRound): void => {
		flushSettle();
		round.active = true;
		if (!round.startedAt) round.startedAt = Date.now();
		delete round.endedAt;
		activeRound = round;
		deps.query?.setCompactSummaryActive?.(true);
		ensureRoundTick();
	};

	/** End round active state; when render=true, wait FOLD_SETTLE_MS grace period before collapsing. */
	const finishRound = (round: CompactRound, endTimestamp?: number): void =>
		endRound(round, true, endTimestamp);

	/**
	 * Post-replay/rebuild reconciliation: any tail in mountedTails whose round isn't in this pass's
	 * round list is an un-adopted orphan (missing anchor component, replaced message object, or out-of-order replay);
	 * detach it in place. Adopted tails already transferred their round to the new round and are excluded.
	 */
	const sweepOrphanTails = (): void => {
		for (const tail of [...mountedTails]) {
			const round = tail.round as CompactRound | undefined;
			// Keep if the round is still in this pass's list and no newer tail for the same anchor superseded it.
			if (round && liveRounds.has(round)) {
				const anchor = round.anchor;
				if (!anchor || tailByAnchor.get(anchor) === tail) continue;
			}
			removeTailHost(tail);
			mountedTails.delete(tail);
			if (round?.anchor && tailByAnchor.get(round.anchor) === tail) {
				tailByAnchor.delete(round.anchor);
			}
			if (round?.tail === tail) round.tail = undefined;
		}
	};

	const resetRounds = (): void => {
		for (const round of [...pendingFoldRounds]) clearFoldTimer(round);
		activeRound = undefined;
		liveRounds.clear();
		roundByComponent = new WeakMap();
		expandedRoundToolIds.clear();
		explicitRoundToolIds.clear();
		liveSlotToolIds.clear();
		// Tails are transcript sibling components: keep as static rows in compact mode (matching in-anchor
		// summaries; ensureTailHost deduplicates on same-anchor rebuild); detach outside compact so compact
		// summaries never leak into default rendering.
		for (const tail of [...mountedTails]) {
			const container = tailHostContainer(tail);
			if (!container) {
				mountedTails.delete(tail);
				continue;
			}
			tail.container = container;
			if (config.mode === "compact") continue;
			container.removeChild(tail.host);
			mountedTails.delete(tail);
			if (tail.round?.tail === tail) tail.round.tail = undefined;
			if (tail.round?.anchor && tailByAnchor.get(tail.round.anchor) === tail) {
				tailByAnchor.delete(tail.round.anchor);
			}
		}
		deps.query?.setCompactSummaryActive?.(false);
		stopRoundTick();
	};

	/**
	 * Fallback: resetRounds drops round indices while keeping mounted tails, so a round not adopted on replay
	 * would stay active forever — its tail showing `Running...` (duration still climbing) without taking new tools.
	 * Settle any live round that is neither activeRound nor in pendingFoldRounds so it never sticks on screen.
	 */
	const settleStrandedRounds = (): void => {
		for (const tail of [...mountedTails]) {
			const round = tail.round as CompactRound | undefined;
			if (!round?.active || round === activeRound || pendingFoldRounds.has(round)) continue;
			endRound(round, true);
		}
	};

	/**
	 * Settle the trailing round when the session is idle. During rebuild pass, messages still merge in order
	 * (multiple messages in one turn combine into one summary), and we reconcile only at pass end: if the
	 * session isn't running, the trailing message won't grow more content, so `Running` would be stale.
	 */
	const settleTrailingRound = (): void => {
		if (!sessionIdle()) return;
		const round = activeRound;
		if (!round) return;
		finalizeRound(round);
		renderRound(round);
	};

	patch.assistantInstalled = function (this: any, message: any, isStreaming?: boolean) {
		const self = this as any;
		// Same as compact-thinking: losing isStreaming causes mermaid streaming mis-renders to flicker.
		if (isStreaming !== undefined) self.isStreaming = isStreaming;
		if (self[ASSISTANT_REENTRY_KEY] === patch) {
			return patch.assistantNative.call(this, message, isStreaming);
		}
		self.lastMessage = message;
		// Viewer copy: bypass round tracking and render full message natively.
		if (isTranscriptComponent(this)) return passThroughAssistant(this, message, isStreaming);
		trackedAssistantComponents.add(this);
		if (!patch.active || config.mode !== "compact") {
			return passThroughAssistant(this, message, isStreaming);
		}
		if (!self.contentContainer || typeof self.contentContainer.clear !== "function") {
			return passThroughAssistant(this, message, isStreaming);
		}

		const content = Array.isArray(message?.content) ? message.content : [];
		const hasToolCalls = content.some((item: any) => item?.type === "toolCall");
		const hasOuterToolCall = content.some(
			(item: any) => item?.type === "toolCall" && OUTER_TOOLS.has(String(item?.name ?? "")),
		);
		const hasInnerToolCall = content.some(
			(item: any) => item?.type === "toolCall" && !OUTER_TOOLS.has(String(item?.name ?? "")),
		);
		const hasThinkingContent = content.some(
			(item: any) => item?.type === "thinking" && String(item?.thinking ?? "").trim(),
		);
		const hasText = content.some(
			(item: any) => item?.type === "text" && typeof item.text === "string" && item.text.trim(),
		);
		self.hasToolCalls = hasToolCalls;

		if (hasToolCalls) {
			let round = roundByComponent.get(this);
			if (!round) {
				// Outer row splits the summary segment: when this message has outer calls and can join activeRound,
				// close the old round in place (no grace period). An outer-only segment (edit-only message) neither
				// merges nor opens a round — it has no summarizable content and a round would mount an empty summary;
				// placing the summary before this row is enough.
				const joinable = joinableActiveRound(this);
				if (joinable && hasOuterToolCall && !hasInnerToolCall && !hasThinkingContent) {
					joinable.outerSealed = true;
					sealRound(joinable, message?.timestamp);
					return passThroughAssistant(this, message);
				}
				if (hasInnerToolCall || hasThinkingContent) {
					// Whether this message has text is not a round boundary: in pi's streaming protocol the same
					// assistant message arrives repeatedly as text+toolCall and toolCall-only.
					// Merge into activeRound only while this component isn't in a round yet; if separated by a user
					// message (steer / prior round lacked text), joinOrCreateRound closes old and opens new.
					round = joinOrCreateRound(this, message);
					roundByComponent.set(this, round);
					round.messages.set(this, message);
					if (isUsableTimestamp(message.timestamp) && message.timestamp < round.startedAt) {
						round.startedAt = message.timestamp;
					}
					if (hasOuterToolCall) {
						// Message carries its own outer call: it is the last slot of this segment; later messages start a new one.
						round.outerSealed = true;
						sealRound(round, message?.timestamp);
						return undefined;
					}
					renderRound(round);
					return undefined;
				}
				// Outer-only segment with no joinable active round: don't create a round; text/tools stay in place.
				if (activeRound) finishRound(activeRound, message?.timestamp);
				return passThroughAssistant(this, message);
			}
			if (hasOuterToolCall && !round.outerSealed && roundLive(round)) {
				// Outer call appeared mid-stream after the message entered the segment (thinking first, then toolCall):
				// seal the segment in place, keep this message in the original segment at message granularity, and let later messages start a new one.
				// Cannot diff against the prior message in round.messages: streaming messages mutate the same content
				// array instance, so the prior copy already reflects the new outer call.
				round.outerSealed = true;
				sealRound(round, message?.timestamp);
			}
			round.messages.set(this, message);
			if (isUsableTimestamp(message.timestamp) && message.timestamp < round.startedAt) {
				round.startedAt = message.timestamp;
			}
			renderRound(round);
			return undefined;
		}

		if (hasText) {
			const round = roundByComponent.get(this);
			const previousMessage = round?.messages.get(this);
			// Text while still streaming is not a round boundary: a message often emits text before toolCalls,
			// so closing now would spawn another summary line next frame and split one piece of work in two.
			// Render as a member for now and decide once streaming ends (isStreaming=false).
			if (round && previousMessage && self.isStreaming === true) {
				round.messages.set(this, message);
				renderRound(round);
				return undefined;
			}
			if (round && previousMessage && (round.anchor !== this || round.messages.size > 1)) {
				// Once final answer begins, restore native text on this component; its finished thinking
				// remains in the prior round's summary instead of spawning a standalone Thought row again.
				round.messages.delete(this);
				clearRoundAnchor(this);
				round.detachedMessages.push(previousMessage);
				roundByComponent.delete(this);
				finishRound(round, message.timestamp);
				return renderAssistantWithoutThinking(this, message);
			}
			if (round) {
				// Anchor still holds a slot card in live watch state; re-render to retract it.
				endRound(round, true, message.timestamp);
				roundByComponent.delete(this);
				clearRoundAnchor(this);
				return passThroughAssistant(this, message);
			}
			if (activeRound) finishRound(activeRound, message.timestamp);
			return renderAssistantWithoutThinking(this, message);
		}

		const hasThinking = content.some((item: any) => item?.type === "thinking");
		if (hasThinking) {
			let round = roundByComponent.get(this);
			if (!round) {
				round = joinOrCreateRound(this, message);
				roundByComponent.set(this, round);
			}
			round.messages.set(this, message);
			if (isUsableTimestamp(message.timestamp) && message.timestamp < round.startedAt) {
				round.startedAt = message.timestamp;
			}
			renderRound(round);
			return undefined;
		}

		// Abort/error/length with no visible content: outer status line directly, and close any active round.
		const loneStatus = messageStopStatus(message);
		if (loneStatus) {
			if (activeRound) finishRound(activeRound, message.timestamp);
			self.contentContainer.clear();
			appendStopStatus(this, loneStatus);
			return undefined;
		}

		self.contentContainer.clear();
		return undefined;
	};

	patch.toolInstalledRender = function (this: any, width: number) {
		if (!patch.active || config.mode !== "compact" || isTranscriptComponent(this)) {
			return patch.toolOriginalRender.call(this, width);
		}
		const name = String(this.toolName ?? "");
		if (OUTER_TOOLS.has(name)) {
			// edit/write use compact's rich diff; ask_user_question uses default mode's dedicated renderer.
			// Both stay in the outer layer, excluded from summaries and expanded panels.
			if (EDIT_WRITE_TOOLS.has(name)) {
				const pending = !this.result || this.isPartial === true;
				// Also animate during the waiting window (streaming declaration or pending dispatch), else row freezes on frame 1.
				if (pending && (this.executionStarted || isLiveToolCall(this.toolCallId)))
					scheduleAnimation(this);
				return compactEditWriteLines(this, width, deps.writeMetadata);
			}
			return patch.toolOriginalRender.call(this, width);
		}
		// Agent/Task treated like ordinary tools: hidden when collapsed (live panel uses its own widget).
		if (expandedRoundToolIds.has(String(this.toolCallId ?? ""))) return [];
		// Live watch state: round tools render inline in the slot card, no standalone outer row,
		// so cards never mount/unmount repeatedly as tools complete.
		if (liveSlotToolIds.has(String(this.toolCallId ?? ""))) return [];
		// Ordinary tools hide standalone rows when collapsed (counted in summary); standalone expansion uses original renderer.
		if (this.expanded === true) {
			return patch.toolOriginalRender.call(this, width);
		}
		return [];
	};

	patch.toolInstalledUpdateDisplay = function (this: any) {
		// Viewer copy: immune to round expansion rules and excluded from component tracking.
		if (isTranscriptComponent(this)) return patch.toolOriginalUpdateDisplay.call(this);
		const id = String(this.toolCallId ?? "");
		if (
			patch.active &&
			config.mode === "compact" &&
			(expandedRoundToolIds.has(id) || liveSlotToolIds.has(id))
		) {
			// Keep user-opened tools expanded; keep others (including global expand and live-slot-owned) collapsed.
			// The slot card claims id on message update; when the component arrives later, setExpanded would open an extra outer card.
			if (this.expanded !== true) explicitRoundToolIds.delete(id);
			else if (!explicitRoundToolIds.has(id)) this.expanded = false;
		}
		const result = patch.toolOriginalUpdateDisplay.call(this);
		if (!patch.active) return result;
		trackedToolComponents.add(this);
		if (config.mode === "compact") syncTailForTool(id);
		return result;
	};

	patch.assertAssistantOwnership = () => {
		// compact must stay outermost: reclaim from compact-thinking wrapper, or from original/native
		// after mode=on/off yielded ownership. Never hijack unknown external wrappers to avoid recursion.
		if (!patch.active || assistantPrototype.updateContent === patch.assistantInstalled) return;
		const current = assistantPrototype.updateContent;
		if ((current as any)[COMPACT_THINKING_PATCH_KEY] === true) {
			patch.assistantOriginal = current;
			assistantPrototype.updateContent = patch.assistantInstalled;
			return;
		}
		if (current === patch.assistantOriginal || current === patch.assistantNative) {
			assistantPrototype.updateContent = patch.assistantInstalled;
		}
	};

	(patch.assistantInstalled as any)[PROTOTYPE_ORIGINAL_KEY] = patch.assistantNative;
	(patch.assistantInstalled as any)[PATCH_NAME_KEY] = "compact";

	patch.dispose = () => {
		if (!patch.active) return;
		patch.active = false;
		if (roundToolExpansion?.markUserExpanded === markRoundToolUserExpanded) {
			roundToolExpansion = undefined;
		}
		if (assistantPrototype.updateContent === patch.assistantInstalled) {
			assistantPrototype.updateContent = patch.assistantOriginal;
		}
		if (toolPrototype.render === patch.toolInstalledRender) {
			toolPrototype.render = patch.toolOriginalRender;
		}
		if (toolPrototype.updateDisplay === patch.toolInstalledUpdateDisplay) {
			toolPrototype.updateDisplay = patch.toolOriginalUpdateDisplay;
		}
		patchRegistry.dispose(COMPACT_MODE_PATCH_KEY, patch);
		for (const component of trackedAssistantComponents) detachAssistantExpansion(component);
		trackedAssistantComponents.clear();
		trackedToolComponents.clear();
		hoveredAssistantComponent = undefined;
		resetRounds();
	};

	assistantPrototype.updateContent = patch.assistantInstalled;
	toolPrototype.render = patch.toolInstalledRender;
	toolPrototype.updateDisplay = patch.toolInstalledUpdateDisplay;
	patchRegistry.install(COMPACT_MODE_PATCH_KEY, patch);

	const syncGlobalExpanded = (ctx: any): void => {
		let globalExpanded = false;
		try {
			globalExpanded = ctx?.ui?.getToolsExpanded?.() === true;
		} catch {
			// Keep collapsed in tests or without a UI context.
		}
		for (const component of trackedAssistantComponents) component.expanded = globalExpanded;
		for (const component of trackedToolComponents) component.expanded = globalExpanded;
	};

	return {
		sync(ctx: any) {
			if (!patch.active) return;
			uiRef = ctx?.ui;
			if (typeof ctx?.isIdle === "function") idleRef = () => ctx.isIdle() === true;
			resetRounds();
			// Always keep patch on the chain: mode=on/off passes through while still recording lastMessage
			// and tracked sets so switching /ccstyle back to compact never requires /reload.
			patch.assertAssistantOwnership();
			if (config.mode === "compact") syncGlobalExpanded(ctx);
			else hoveredAssistantComponent = undefined;
			refreshTrackedComponents();
			sweepOrphanTails();
			settleTrailingRound();
		},
		refresh() {
			if (!patch.active) return;
			resetRounds();
			patch.assertAssistantOwnership();
			if (config.mode !== "compact") hoveredAssistantComponent = undefined;
			refreshTrackedComponents();
			sweepOrphanTails();
			settleTrailingRound();
		},
		assertOwnership() {
			if (!patch.active) return;
			patch.assertAssistantOwnership();
		},
		refreshToolCallMessage(toolCallId: string | undefined) {
			if (!patch.active || typeof toolCallId !== "string" || !toolCallId) return;
			for (const component of [...trackedAssistantComponents]) {
				const message = component.lastMessage;
				const contains =
					Array.isArray(message?.content) &&
					message.content.some((item: any) => item?.type === "toolCall" && item.id === toolCallId);
				if (!contains) continue;
				try {
					component.updateContent?.(message);
				} catch {
					trackedAssistantComponents.delete(component);
				}
			}
		},
		settleIdleRound() {
			if (!patch.active || config.mode !== "compact") return;
			settleTrailingRound();
		},
		settleFinishedRound() {
			if (!patch.active || config.mode !== "compact") return;
			const round = activeRound;
			if (!round) return;
			// Start grace period: summary flips to Ran for immediately while slot card lingers briefly before collapsing.
			endRound(round, true);
			renderRound(round);
			// Watchdog: agent_settled is authoritative, yet if finalize was rejected by pending live work
			// (stuck endRequest) or a frame was dropped, the round stays showing Running.
			// Retry endRound once after a delay (idempotent: finalize still rejects if live work remains).
			// Matches Codex "authoritative settle + watchdog fallback" pattern.
			const generation = ++settleGeneration;
			const stuck = round;
			setTimeout(() => {
				if (!patch.active || generation !== settleGeneration) return;
				if (stuck.active === true || stuck.endRequest !== undefined) {
					endRound(stuck, true);
					renderRound(stuck);
				}
			}, SETTLE_WATCHDOG_MS).unref?.();
		},
		shutdown() {
			patch.dispose();
		},
	};
}

function refreshTrackedComponents(): void {
	for (const component of [...trackedAssistantComponents]) {
		try {
			if (config.mode !== "compact") detachAssistantExpansion(component);
			refreshTranscriptComponent(component);
		} catch {
			trackedAssistantComponents.delete(component);
		}
	}
	for (const component of [...trackedToolComponents]) {
		try {
			// Shared helper runs updateDisplay; invalidate is compact-mode's tracking semantics.
			refreshTranscriptComponent(component);
			component.invalidate?.();
		} catch {
			trackedToolComponents.delete(component);
		}
	}
}

/** Used by renderer/index.ts after session events to collect components rebuilt by /reload. */
export function refreshCompactModeComponents(root: any): void {
	collectMountedComponents(root);
}
