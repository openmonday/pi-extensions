import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantMessageComponent, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { walkComponentTree } from "../../utils/component-tree.ts";
import { COMPACT_MODE_PATCH_KEY, patchRegistry } from "../../utils/patch-keys.ts";

// AssistantMessageComponent in pi-coding-agent type declarations is value-only;
// access updateContent/lastMessage via structural typing.
type TranscriptComponentInternals = {
	lastMessage?: AssistantMessage;
	updateContent(message: AssistantMessage): void;
	invalidate?(): void;
};

/**
 * Re-render a single constructed component: assistant re-renders with its latest
 * message (compact thinking), and tool forces updateDisplay (its content may
 * still live in an old shell container).
 * Does not swallow errors — callers decide how to handle failures.
 */
export function refreshTranscriptComponent(value: unknown): boolean {
	if (!value || typeof value !== "object") return false;
	if (value instanceof AssistantMessageComponent) {
		const self = value as unknown as TranscriptComponentInternals;
		if (self.lastMessage) self.updateContent(self.lastMessage);
		else self.invalidate?.();
		return true;
	}
	if (value instanceof ToolExecutionComponent) {
		// updateDisplay is private, but it is the only way after resume to move content
		// back into the right shell container (prototype chain already carries the global tool patch).
		(value as unknown as { updateDisplay(): void }).updateDisplay();
		return true;
	}
	return false;
}

/**
 * Walk mounted roots and re-render all constructed assistant/tool components.
 * Used after reload/resume/compaction when pi rebuilds with raw prototypes before patches install.
 * Traverses value.children and value.getMountedRoots?.() (with a seen set to guard against cycles),
 * isolating per-component errors with try/catch so others still update.
 */

/**
 * Patch chain ordering invariant: in compact mode, compact-mode must sit outside
 * compact-thinking (so round summaries can aggregate tool stats). After resume/reload
 * without new messages, message_update won't trigger re-claiming, so assert it before
 * any refresh. Idempotent: no-op if already ordered, and safe in mode=on (outer passes through).
 */
function assertCompactModeOutermost(): void {
	try {
		const patch = patchRegistry.get<{ assertAssistantOwnership?: () => void }>(
			COMPACT_MODE_PATCH_KEY,
		);
		if (patch && typeof patch.assertAssistantOwnership === "function") {
			patch.assertAssistantOwnership();
		}
	} catch {
		// Skip if no compact-mode patch or assertion fails; the tree walk still runs.
	}
}

export function refreshMountedTranscript(tui?: unknown): void {
	if (!tui || typeof (tui as any).getMountedRoots !== "function") return;
	// Fix chain order before refreshing so compact-mode is outermost when updateContent runs.
	assertCompactModeOutermost();
	walkComponentTree(tui, (value: any) => {
		try {
			refreshTranscriptComponent(value);
		} catch {
			// Don't let one component's failure block others; retry on later session_tree/redraw.
		}
	});
}
