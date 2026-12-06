/**
 * Component markers for the transcript viewer layer.
 *
 * The viewer builds fresh copies of existing chat components to render them
 * without chat-area rules: compact round folding and component tracking,
 * compact-thinking tracking, and expanded line-count limits.
 *
 * Copy construction and rendering run inside withTranscriptScope; after
 * construction, markTranscriptComponent tags the instance so timer-driven
 * redraws (e.g. animations) outside the scope are still covered.
 */

const TRANSCRIPT_STATE_KEY = "ccstyleTranscript";
const marked = new WeakSet<object>();
let depth = 0;

/** Run inside the transcript viewer scope so components constructed or rendered are treated as viewer copies. */
export function withTranscriptScope<T>(run: () => T): T {
	depth++;
	try {
		return run();
	} finally {
		depth--;
	}
}

/** Mark an instance as a viewer copy and record it on rendererState for renderers that only receive context. */
export function markTranscriptComponent(component: any): void {
	if (!component || typeof component !== "object") return;
	marked.add(component);
	const state = component.rendererState;
	if (state && typeof state === "object") state[TRANSCRIPT_STATE_KEY] = true;
}

/** Whether a component is a viewer copy (or currently inside the transcript viewer scope). */
export function isTranscriptComponent(component: unknown): boolean {
	return (
		depth > 0 || (typeof component === "object" && component !== null && marked.has(component))
	);
}

/** Max lines for expanded content: unlimited for viewer copies, otherwise use configured limit. */
export function expandedLineLimit(limit: number, context?: any): number {
	if (depth > 0 || context?.state?.[TRANSCRIPT_STATE_KEY] === true) return Number.MAX_SAFE_INTEGER;
	return limit;
}
