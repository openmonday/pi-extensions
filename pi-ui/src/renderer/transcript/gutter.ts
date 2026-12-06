/**
 * Transcript right-edge gutter (implemented uniformly at the container layer).
 *
 * Transcript content (text, tables, code blocks, tool cards, user messages) all
 * live under pi's chatContainer; official Container.render(width) passes width
 * verbatim to children, pushing content flush to the right screen edge. Here we
 * wrap render / handleMouse on the container instance to shift width to
 * `width - TRANSCRIPT_RIGHT_GUTTER`: right edge indents 2 columns, left edge stays
 * flush at col 0 (only line wrapping changes).
 *
 * Scoped strictly to the transcript container: status bar, input box, header, and
 * sibling containers stay full-width. Detected by direct children containing transcript
 * messages (assistant/user/tool/custom/skill/group); empty transcripts are a safe
 * no-op and get picked up on refreshCurrentTranscript / message_update / session rescan.
 * Rescans are idempotent via an instance symbol marker.
 *
 * Mouse consistency: regular mode hit-testing uses painted lines (tracks gutter
 * automatically); fullscreen height recalculation uses componentAtLocalRow in
 * mouse/layout.ts, which applies the same width shift via transcriptMappingWidth
 * so wrap counts match rendered lines (no y drift; x stays aligned since left edge is fixed).
 */
import {
	AssistantMessageComponent,
	CustomMessageComponent,
	SkillInvocationMessageComponent,
	ToolExecutionComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
	patchRegistry,
	TRANSCRIPT_GUTTER_PATCH_KEY,
	TRANSCRIPT_GUTTER_SLOTS,
} from "../../utils/patch-keys.ts";
import { ToolGroupComponent } from "../tool/grouping.ts";

/** Right-edge gutter columns for transcript (right only; left stays flush). Tunable constant. */
export const TRANSCRIPT_RIGHT_GUTTER = 2;

/** Shifted child width: floor at 1 on ultra-narrow terminals to avoid render(0) wrap loops. */
function gutterWidth(width: number): number {
	return Math.max(1, width - TRANSCRIPT_RIGHT_GUTTER);
}

/** Transcript message components used to identify direct children of the transcript container. */
function isTranscriptMessage(value: any): boolean {
	return (
		value instanceof AssistantMessageComponent ||
		value instanceof UserMessageComponent ||
		value instanceof ToolExecutionComponent ||
		value instanceof CustomMessageComponent ||
		value instanceof SkillInvocationMessageComponent ||
		value instanceof ToolGroupComponent
	);
}

/** Whether a container has the transcript right gutter installed (used by mouse layout height mapping). */
export function isTranscriptGutterContainer(value: any): boolean {
	return Boolean(value && typeof value === "object" && TRANSCRIPT_GUTTER_PATCH_KEY in value);
}

/**
 * Entry width for fullscreen height mapping: drill down with gutter-reduced width
 * from the gutter container to match actual render wrapping; pass through elsewhere
 * (including cases where a parent already rendered with full width).
 */
export function transcriptMappingWidth(component: any, width: number): number {
	return isTranscriptGutterContainer(component) ? gutterWidth(width) : width;
}

type TranscriptGutterPatch = {
	originalRender: (...args: any[]) => any;
	originalHandleMouse?: (...args: any[]) => any;
	wrappedRender: (...args: any[]) => any;
	wrappedHandleMouse?: (...args: any[]) => any;
	hadOwnRender: boolean;
	hadOwnHandleMouse?: boolean;
};

function gutterSlots(): Set<any> {
	return patchRegistry.ensure(TRANSCRIPT_GUTTER_SLOTS, () => new Set<any>());
}

function hasOwn(target: any, key: string): boolean {
	return Object.hasOwn(target, key);
}

/** Instance-level wrap of render / handleMouse (idempotent: already-marked instances just register and return). */
function patchTranscriptContainer(container: any): void {
	const slots = gutterSlots();
	slots.add(container);
	if (isTranscriptGutterContainer(container)) return;
	const originalRender = container.render;
	if (typeof originalRender !== "function") {
		slots.delete(container);
		return;
	}
	const hadOwnRender = hasOwn(container, "render");
	const wrappedRender = function (this: any, width: number): any {
		return originalRender.call(this, gutterWidth(width));
	};
	const patch: TranscriptGutterPatch = { originalRender, wrappedRender, hadOwnRender };
	container.render = wrappedRender;
	const originalHandleMouse = container.handleMouse;
	if (typeof originalHandleMouse === "function") {
		const hadOwnHandleMouse = hasOwn(container, "handleMouse");
		// Shift width only: left edge is fixed so x passes through; height/y come from parent at shifted row count.
		const wrappedHandleMouse = function (this: any, event: any): any {
			const translated =
				event && typeof event.width === "number"
					? { ...event, width: gutterWidth(event.width) }
					: event;
			return originalHandleMouse.call(this, translated);
		};
		patch.originalHandleMouse = originalHandleMouse;
		patch.wrappedHandleMouse = wrappedHandleMouse;
		patch.hadOwnHandleMouse = hadOwnHandleMouse;
		container.handleMouse = wrappedHandleMouse;
	}
	container[TRANSCRIPT_GUTTER_PATCH_KEY] = patch;
}

/** Restore wrappers; leave untouched if another extension wrapped on top (keeps render/mouse consistent). */
function unpatchTranscriptContainer(container: any): void {
	const patch = container[TRANSCRIPT_GUTTER_PATCH_KEY] as TranscriptGutterPatch | undefined;
	if (!patch) return;
	const renderIsOurs = container.render === patch.wrappedRender;
	const mouseIsOurs =
		!patch.wrappedHandleMouse || container.handleMouse === patch.wrappedHandleMouse;
	if (!renderIsOurs || !mouseIsOurs) return;
	if (patch.hadOwnRender) container.render = patch.originalRender;
	else delete container.render;
	if (patch.wrappedHandleMouse) {
		if (patch.hadOwnHandleMouse) container.handleMouse = patch.originalHandleMouse;
		else delete container.handleMouse;
	}
	delete container[TRANSCRIPT_GUTTER_PATCH_KEY];
}

/**
 * Find the transcript container from the tui root via BFS, stopping at the first container
 * whose direct children include a message component (chatContainer under documentContainer, depth <= 4).
 * Returns null on empty trees or non-TUI objects.
 */
function findTranscriptContainer(root: any): any {
	if (!root || typeof root !== "object") return null;
	const seen = new Set<any>();
	const queue: any[] = [root];
	for (let index = 0; index < queue.length; index++) {
		const node = queue[index];
		if (!node || typeof node !== "object" || seen.has(node)) continue;
		seen.add(node);
		if (Array.isArray(node)) {
			for (const child of node) queue.push(child);
			continue;
		}
		const children = node.children;
		if (Array.isArray(children)) {
			if (children.some(isTranscriptMessage)) return node;
			for (const child of children) queue.push(child);
		}
		try {
			const mounted = node.getMountedRoots?.();
			if (Array.isArray(mounted)) {
				for (const mountedRoot of mounted) queue.push(mountedRoot);
			}
		} catch {
			// A lazy Proxy mid-renderer-switch may temporarily lack mounted roots.
		}
	}
	return null;
}

/** Scan and install the right gutter (idempotent); safe no-op for null/non-TUI/empty transcript. */
export function refreshTranscriptGutter(root: any): void {
	// Container on a given TUI tree is stable: return early on cache hit to avoid running BFS
	// on every message_update (per-token during streaming). Force a full scan every 64 calls
	// to self-heal if the container is ever replaced.
	if (cachedRoot === root && cachedContainer && isTranscriptGutterContainer(cachedContainer)) {
		scansSinceRefresh++;
		if (scansSinceRefresh < FULL_SCAN_EVERY) return;
	}
	scansSinceRefresh = 0;
	const container = findTranscriptContainer(root);
	cachedRoot = root ?? null;
	cachedContainer = container ?? null;
	if (container) patchTranscriptContainer(container);
}

let cachedRoot: any = null;
let cachedContainer: any = null;
let scansSinceRefresh = 0;
const FULL_SCAN_EVERY = 64;

/** Dispose all right-gutter wrappers (called together on session_shutdown). */
export function disposeTranscriptGutter(): void {
	cachedRoot = null;
	cachedContainer = null;
	scansSinceRefresh = 0;
	const slots = patchRegistry.get<Set<any>>(TRANSCRIPT_GUTTER_SLOTS);
	if (!slots) return;
	for (const container of slots) unpatchTranscriptContainer(container);
	patchRegistry.dispose(TRANSCRIPT_GUTTER_SLOTS, slots);
}
