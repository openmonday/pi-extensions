/**
 * Streaming pending diff preview: while edit/write is executing (`argsComplete && isPartial`),
 * immediately display an in-memory projected diff without waiting for disk write.
 *
 * Design (aligned with pi-tool-display pending preview):
 * - Enters only when `argsComplete && isPartial`; missing args / oversized files /
 *   projection failure return `{ reason }`, falling back to the regular Pending row.
 * - edit: each `edits[].oldText` must match exactly once in the **original file** without
 *   overlapping (matching native edit semantics), applied back-to-front to get `newContent`.
 * - write: `args.content` is `newContent`; non-existent files preview as newly created.
 * - Rendering reuses `renderWriteDiffResult(previousContent/newContent)` for identical
 *   LCS / budget / layout as the settled state.
 * - Reads via `statSync` capped at 1MB + UTF-8 decode + mtime content cache;
 *   components are cached in `context.state` by `args fingerprint + expanded` for reuse.
 */
import { existsSync, readFileSync, realpathSync, type Stats, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { DisplayConfigInput } from "./diff-renderer.ts";
import { renderWriteDiffResult } from "./diff-write-render.ts";

/** Source file size limit for preview (relaxed to 1MB vs write-execution's 512KB comparable cap). */
export const MAX_PENDING_PREVIEW_BYTES = 1_000_000;

/** Max cached file contents (keyed by path + mtime). */
const MAX_PREVIEW_FILE_CACHE = 20;

type FileCacheEntry = { mtimeMs: number; size: number; content: string };
const fileCache = new Map<string, FileCacheEntry>();

function readPreviewFile(absolutePath: string): { content: string } | { reason: string } {
	let stat: Stats;
	try {
		stat = statSync(absolutePath);
	} catch (error: any) {
		return { reason: error?.code === "ENOENT" ? "file not found" : "unable to stat file" };
	}
	if (!stat.isFile()) return { reason: "not a regular file" };
	if (stat.size > MAX_PENDING_PREVIEW_BYTES) {
		return { reason: `file exceeds ${MAX_PENDING_PREVIEW_BYTES} bytes` };
	}
	const cached = fileCache.get(absolutePath);
	if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
		return { content: cached.content };
	}
	let content: string;
	try {
		content = readFileSync(absolutePath, "utf8");
	} catch {
		return { reason: "unable to read file as UTF-8 text" };
	}
	// Strip BOM so the first diff line does not include invisible characters (matches upstream pi-tool-display).
	if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
	fileCache.set(absolutePath, { mtimeMs: stat.mtimeMs, size: stat.size, content });
	while (fileCache.size > MAX_PREVIEW_FILE_CACHE) {
		const oldest = fileCache.keys().next().value;
		if (oldest === undefined) break;
		fileCache.delete(oldest);
	}
	return { content };
}

/** Clear file cache (for tests and infrequent resets). */
export function clearPendingPreviewFileCache(): void {
	fileCache.clear();
}

/** Expand leading `~` home directory (matches upstream pi-tool-display). */
function expandHome(rawPath: string): string {
	if (rawPath === "~") return homedir();
	if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
		return resolve(homedir(), rawPath.slice(2));
	}
	return rawPath;
}

function resolvePreviewPath(
	rawPath: unknown,
	cwd: string,
): { absolute: string } | { reason: string } {
	if (typeof rawPath !== "string" || !rawPath) return { reason: "missing path" };
	const expanded = expandHome(rawPath);
	const absolute = isAbsolute(expanded) ? expanded : resolve(cwd || process.cwd(), expanded);
	// Symlink escape check: resolved path must stay within workspace (check parent dir when file
	// doesn't exist yet for overwrite-create; ignore resolution errors so missing-file fallback handles them).
	try {
		const root = realpathSync(cwd || process.cwd());
		let probe = absolute;
		try {
			probe = realpathSync(absolute);
		} catch {
			probe = realpathSync(dirname(absolute));
		}
		const rel = relative(root, probe);
		if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
			return { reason: "path escapes workspace" };
		}
	} catch {
		// Do not fail on resolution errors: missing file / permission errors degrade via reason below.
	}
	return { absolute };
}

/**
 * Project edits using native edit semantics: each `oldText` must appear exactly once
 * in the original content without overlapping; apply back-to-front. Returns `{ reason }` on failure.
 */
function projectEdits(
	previousContent: string,
	edits: unknown,
): { content: string } | { reason: string } {
	if (!Array.isArray(edits) || edits.length === 0) return { reason: "missing edits" };
	const spans: Array<{ start: number; end: number; newText: string }> = [];
	for (const edit of edits) {
		const oldText = (edit as any)?.oldText;
		const newText = (edit as any)?.newText;
		if (typeof oldText !== "string" || !oldText || typeof newText !== "string") {
			return { reason: "incomplete edit block" };
		}
		const first = previousContent.indexOf(oldText);
		if (first < 0) return { reason: "oldText does not match file" };
		if (previousContent.indexOf(oldText, first + oldText.length) >= 0) {
			return { reason: "oldText matches more than once" };
		}
		spans.push({ start: first, end: first + oldText.length, newText });
	}
	spans.sort((a, b) => a.start - b.start);
	for (let i = 1; i < spans.length; i++) {
		if (spans[i]!.start < spans[i - 1]!.end) return { reason: "edits overlap" };
	}
	let content = previousContent;
	for (let i = spans.length - 1; i >= 0; i--) {
		const span = spans[i]!;
		content = content.slice(0, span.start) + span.newText + content.slice(span.end);
	}
	return { content };
}

export type PendingPreviewPlan =
	| {
			filePath: string;
			previousContent: string;
			fileExistedBefore: boolean;
			newContent: string;
	  }
	| { reason: string };

/** Compute a preview plan from tool name, args, and workspace file; returns `{ reason }` if any step fails. */
export function planPendingPreview(toolName: string, args: any, cwd: string): PendingPreviewPlan {
	const pathResult = resolvePreviewPath(args?.path ?? args?.file_path, cwd);
	if ("reason" in pathResult) return pathResult;
	const { absolute } = pathResult;

	if (toolName === "write") {
		if (typeof args?.content !== "string") return { reason: "missing content" };
		if (!existsSync(absolute)) {
			return {
				filePath: absolute,
				previousContent: "",
				fileExistedBefore: false,
				newContent: args.content,
			};
		}
		const read = readPreviewFile(absolute);
		if ("reason" in read) return read;
		return {
			filePath: absolute,
			previousContent: read.content,
			fileExistedBefore: true,
			newContent: args.content,
		};
	}

	if (toolName === "edit") {
		const read = readPreviewFile(absolute);
		if ("reason" in read) return read;
		const projected = projectEdits(read.content, args?.edits);
		if ("reason" in projected) return projected;
		return {
			filePath: absolute,
			previousContent: read.content,
			fileExistedBefore: true,
			newContent: projected.content,
		};
	}

	return { reason: `unsupported tool ${toolName}` };
}

/** Synchronous FNV-1a hash (adapted from cc-tools `hashText`): fingerprint via length+hash without stringifying full text. */
type PreviewHashState = { text: string; length: number; hash: number };
/**
 * Prefix state from the previous hash: streaming writes append small chunks per frame, so
 * FNV-1a can resume and scan only the appended suffix instead of hashing 1MB from scratch every frame.
 */
let lastPreviewHash: PreviewHashState | null = null;

export function hashPreviewText(text: string): string {
	const previous = lastPreviewHash;
	let start = 0;
	let hash = 2166136261;
	if (
		previous &&
		text.length >= previous.length &&
		text.slice(0, previous.length) === previous.text
	) {
		start = previous.length;
		hash = previous.hash;
	}
	for (let index = start; index < text.length; index++) {
		hash ^= text.charCodeAt(index);
		hash = Math.imul(hash, 16777619);
	}
	lastPreviewHash = { text, length: text.length, hash };
	return (hash >>> 0).toString(36);
}

export type PendingPreviewRenderInput = {
	expanded: boolean;
	isHovered?: () => boolean;
	invalidate?: () => void;
	displayConfig: DisplayConfigInput;
	theme: any;
};

/**
 * Streaming debounce window: minimum interval between recomputations while fingerprints keep changing.
 * Only affects intermediate streaming frames (preview lags by at most this much); first frame,
 * slow streams, and settled state behave identically to unthrottled rendering.
 */
export const PENDING_PREVIEW_DEBOUNCE_MS = 150;

const DEBOUNCE_KEY = "__ccPendingPreviewDebounce";

type DebounceRecord = {
	timer: ReturnType<typeof setTimeout> | null;
	computedAt: number;
};

function getDebounceRecord(state: Record<string, any>): DebounceRecord {
	const record = state[DEBOUNCE_KEY] as DebounceRecord | undefined;
	if (record) return record;
	const fresh: DebounceRecord = { timer: null, computedAt: 0 };
	state[DEBOUNCE_KEY] = fresh;
	return fresh;
}

function clearDebounceTimer(record: DebounceRecord): void {
	if (record.timer) {
		clearTimeout(record.timer);
		record.timer = null;
	}
}

/**
 * Streaming preview component: animated `Pending…` row + in-memory projected diff.
 * Reuses cached component from `context.state` when args fingerprint (including `expanded`)
 * matches, avoiding re-running Myers. On cache miss within the debounce window, returns the
 * previous component (if any) and schedules a single trailing timer so the screen always reflects
 * the latest content once streaming pauses. Returns undefined on failure to fall back to Pending row.
 */
export function renderPendingDiffPreview(
	toolName: string,
	context: any,
	input: PendingPreviewRenderInput,
): any | undefined {
	const args = context?.args;
	if (!args || typeof args !== "object") return undefined;
	// `write` content can be large: fingerprint with length+hash instead of JSON-stringifying full text each frame.
	const writeContent = toolName === "write" ? args.content : undefined;
	const fingerprint = JSON.stringify({
		tool: toolName,
		path: args.path ?? args.file_path ?? null,
		edits: toolName === "edit" ? (args.edits ?? null) : undefined,
		content:
			typeof writeContent === "string"
				? `len:${writeContent.length}:${hashPreviewText(writeContent)}`
				: (writeContent ?? null),
		expanded: input.expanded,
	});
	const state = (context.state ?? {}) as Record<string, any>;
	context.state = state;
	const cacheKey = "__ccPendingPreview";
	const cached = state[cacheKey];
	if (cached && cached.fingerprint === fingerprint && cached.component) return cached.component;

	const debounce = getDebounceRecord(state);
	const now = Date.now();
	if (cached?.component && now - debounce.computedAt < PENDING_PREVIEW_DEBOUNCE_MS) {
		// Streaming burst: return stale component and schedule a single trailing timer for recompute.
		// Visual outcome is unchanged: the final settled frame always reflects latest content.
		clearDebounceTimer(debounce);
		if (typeof input.invalidate === "function") {
			const invalidate = input.invalidate;
			debounce.timer = setTimeout(() => {
				debounce.timer = null;
				try {
					invalidate();
				} catch {
					/* Component unmounted; ignore */
				}
			}, PENDING_PREVIEW_DEBOUNCE_MS);
			(debounce.timer as any)?.unref?.();
		}
		return cached.component;
	}

	const plan = planPendingPreview(toolName, args, context?.cwd);
	if ("reason" in plan) return undefined;
	const component = renderWriteDiffResult(
		plan.newContent,
		{
			expanded: input.expanded,
			filePath: plan.filePath,
			// edit collapsed header shows filename (matching final edit render); write keeps overwritten/created.
			headerLabel: toolName === "edit" ? basename(plan.filePath) : undefined,
			previousContent: plan.previousContent,
			fileExistedBeforeWrite: plan.fileExistedBefore,
			isHovered: input.isHovered,
			invalidate: input.invalidate,
		},
		input.displayConfig,
		input.theme,
		"",
	);
	state[cacheKey] = { fingerprint, component };
	debounce.computedAt = Date.now();
	clearDebounceTimer(debounce);
	return component;
}
