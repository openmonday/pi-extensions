import type { Usage } from "@earendil-works/pi-ai";
import {
	type BuildSystemPromptOptions,
	copyToClipboard,
	type ExtensionAPI,
	type ExtensionCommandContext,
	estimateTokens,
	formatSkillsForPrompt,
	getMarkdownTheme,
	type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import {
	type Color,
	Key,
	Markdown,
	matchesKey,
	rgbColor,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { formatDuration, formatTokens, padLine } from "../utils/format.ts";
import { frameBottom, frameDivider, frameHeader, frameRow } from "../utils/frame.ts";
import { setInjectedKeybindings } from "../utils/keybindings.ts";
import { mouseBaseButton, parseSgrMousePacket } from "../utils/sgr-mouse.ts";

export interface UsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

export function summarizeUsage(entries: readonly unknown[]): UsageTotals {
	const total: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	const addUsage = (usage: Partial<Usage> | undefined | null) => {
		if (!usage || typeof usage !== "object") return;
		if (typeof usage.input === "number" && Number.isFinite(usage.input)) total.input += usage.input;
		if (typeof usage.output === "number" && Number.isFinite(usage.output)) total.output += usage.output;
		if (typeof usage.cacheRead === "number" && Number.isFinite(usage.cacheRead))
			total.cacheRead += usage.cacheRead;
		if (typeof usage.cacheWrite === "number" && Number.isFinite(usage.cacheWrite))
			total.cacheWrite += usage.cacheWrite;
		const costTotal = (usage.cost as { total?: unknown } | undefined)?.total;
		if (typeof costTotal === "number" && Number.isFinite(costTotal)) total.cost += costTotal;
	};
	for (const raw of entries) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as {
			type?: unknown;
			message?: { role?: unknown; usage?: Partial<Usage> | null };
			usage?: Partial<Usage> | null;
		};
		if (entry.type === "message") {
			if (entry.message?.role === "assistant") addUsage(entry.message.usage);
		} else {
			addUsage(entry.usage);
		}
	}
	return total;
}

export type ContextPart = {
	label: string;
	tokens: number;
	/** Fixed RGB color value instead of theme tokens to avoid collisions across themes. Rendered with `theme.style({fg: color})`. */
	color: Color;
};

type PreviewKey =
	| "systemPrompt"
	| "memoryFiles"
	| "skills"
	| "tools"
	| "toolResults"
	| "contextFiles";

type ContextPreview = {
	key: PreviewKey;
	label: string;
	title: string;
	content: string;
};

/** Screen origin of Pi's centered overlay. Used when `renderedOverlayLayouts` is unavailable to avoid treating 1-based screen coords as local. */
function centeredOverlayOrigin(
	tui: any,
	margin: number,
	maxHeightPercent: number,
	width: number,
	height: number,
) {
	const termWidth = Math.max(1, tui.terminal?.columns ?? 80);
	const termHeight = Math.max(1, tui.terminal?.rows ?? 24);
	const availWidth = Math.max(1, termWidth - margin * 2);
	const availHeight = Math.max(1, termHeight - margin * 2);
	const maxHeight = Math.max(
		1,
		Math.min(Math.floor((termHeight * maxHeightPercent) / 100), availHeight),
	);
	const effectiveHeight = Math.min(height, maxHeight);
	return {
		col: Math.max(
			margin,
			Math.min(margin + Math.floor((availWidth - width) / 2), termWidth - margin - width),
		),
		row: Math.max(
			margin,
			Math.min(
				margin + Math.floor((availHeight - effectiveHeight) / 2),
				termHeight - margin - effectiveHeight,
			),
		),
	};
}

function localMouseFromSgr(
	tui: any,
	mouse: { code: number; col: number; row: number; final: "M" | "m" },
	fallback: { col: number; row: number },
) {
	// Use the focused component's own layout; picking the topmost layout would skew clicks on lower layers when overlays stack.
	const layouts = Array.isArray(tui.renderedOverlayLayouts) ? tui.renderedOverlayLayouts : [];
	const focused = tui.focusedComponent;
	const layout =
		layouts.findLast((candidate: { entry?: { component?: unknown } }) =>
			focused ? candidate.entry?.component === focused : false,
		) ??
		(focused ? undefined : layouts.at(-1)) ??
		fallback;
	return {
		col: mouse.col - 1 - layout.col,
		row: mouse.row - 1 - layout.row,
		release: mouse.final === "m",
		motion: (mouse.code & 32) !== 0,
		baseButton: mouseBaseButton(mouse.code),
	};
}

function normalizePreviewText(text: string): string {
	return text
		.replace(/\r\n?/g, "\n")
		.replace(/\t/g, "  ")
		.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

export type DialogBounds = { left: number; top: number; width: number };

/** 1-based terminal hitbox of the `[esc]` close button — sits at the right end of the dialog's title line (box row 1). */
export function escCloseHitbox(bounds: DialogBounds): {
	row: number;
	startCol: number;
	endCol: number;
} {
	return {
		row: bounds.top + 1,
		startCol: bounds.left + bounds.width - 5,
		endCol: bounds.left + bounds.width - 1,
	};
}

/**
 * `/context` health tiers (threshold scheme inspired by MiniMax Code's context-visualization `contextHealth`,
 * labels/tiers implemented here): >=95 Nearly full, >=85 Running low (error), >=70 Keep an eye on it (warning),
 * >=45 Comfortable (accent), <45 Plenty of room (success); dim when window is unknown.
 */
export function contextHealth(percent: number | null): {
	label: string;
	color: "success" | "accent" | "warning" | "error" | "dim";
} {
	if (percent === null || !Number.isFinite(percent)) {
		return { label: "Window unavailable", color: "dim" };
	}
	if (percent >= 95) return { label: "Nearly full", color: "error" };
	if (percent >= 85) return { label: "Running low", color: "error" };
	if (percent >= 70) return { label: "Keep an eye on it", color: "warning" };
	if (percent >= 45) return { label: "Comfortable", color: "accent" };
	return { label: "Plenty of room", color: "success" };
}

const COPY_LABEL = "[copy]";
const ESC_LABEL = "[esc]";

/**
 * Session cache-hit summary: `cache 84% hit · 120k read · 8k write`.
 *
 * Matches Anthropic usage accounting: hit rate = `cacheRead / (input + cacheRead + cacheWrite)`.
 * Omitted when there is no cache activity (first turn or prompt caching disabled) to avoid showing `0% hit`.
 */
export function cacheSummary(totals: UsageTotals): string {
	const read = Math.max(0, totals.cacheRead);
	const write = Math.max(0, totals.cacheWrite);
	const prompt = Math.max(0, totals.input) + read + write;
	if (prompt <= 0 || (read <= 0 && write <= 0)) return "";
	const segments = [`cache ${Math.round((read / prompt) * 100)}% hit`];
	if (read > 0) segments.push(`${formatTokens(read)} read`);
	if (write > 0) segments.push(`${formatTokens(write)} write`);
	return segments.join(" · ");
}

/** Overridable in tests; production uses Pi's clipboard helper. */
let copyTextImpl: (text: string) => Promise<void> = (text) => copyToClipboard(text);

export function setPreviewCopyImpl(impl: ((text: string) => Promise<void>) | null): void {
	copyTextImpl = impl ?? ((text) => copyToClipboard(text));
}

let activeContextOverlays = 0;

/** Used by fullscreen input wrapper to forward mouse events to the active context dialog or text preview overlay. */
export function hasActiveTextPreview(): boolean {
	return activeContextOverlays > 0;
}

/** Built-in fullscreen drops back to mouse mode 1002 when opening overlays; re-enable 1003 to receive buttonless hover events. */
function ensureFullscreenMouseMotion(tui: any): void {
	if (tui.mode === "fullscreen") tui.terminal?.write?.("\x1b[?1003h\x1b[?1006h");
}

export async function showTextPreview(
	ctx: Pick<ExtensionCommandContext, "ui">,
	title: string,
	rawContent: string,
): Promise<void> {
	const content = normalizePreviewText(rawContent);
	activeContextOverlays++;
	try {
		await ctx.ui.custom(
			(tui, theme, injectedKeybindings, done) => {
				setInjectedKeybindings(injectedKeybindings);
				ensureFullscreenMouseMotion(tui);
				let scrollOffset = 0;
				let pageSize = 1;
				let totalLines = 1;
				let escHovered = false;
				let copyHovered = false;
				let scrollbarHovered = false;
				let escHitbox: { row: number; startCol: number; endCol: number } | undefined;
				let copyHitbox: { row: number; startCol: number; endCol: number } | undefined;
				let scrollbarHitbox:
					| {
							col: number;
							startRow: number;
							endRow: number;
							thumbStart: number;
							thumbSize: number;
							maxOffset: number;
					  }
					| undefined;
				let scrollbarDragOffset: number | null = null;
				let screenOrigin = { col: 0, row: 0 };
				const markdownView = new Markdown(content, 0, 0, getMarkdownTheme());

				const scrollTo = (nextOffset: number): void => {
					const next = Math.max(0, Math.min(nextOffset, Math.max(0, totalLines - pageSize)));
					if (next === scrollOffset) return;
					scrollOffset = next;
					tui.requestRender();
				};

				const setEscHovered = (hovered: boolean): void => {
					if (hovered === escHovered) return;
					escHovered = hovered;
					tui.requestRender();
				};

				const setCopyHovered = (hovered: boolean): void => {
					if (hovered === copyHovered) return;
					copyHovered = hovered;
					tui.requestRender();
				};

				const setScrollbarHovered = (hovered: boolean): void => {
					if (hovered === scrollbarHovered) return;
					scrollbarHovered = hovered;
					tui.requestRender();
				};

				const copyPreview = (): void => {
					void copyTextImpl(content)
						.then(() => {
							const flash = (tui as { flash?: (message: string) => void }).flash;
							if (typeof flash === "function") flash("Copied!");
							else ctx.ui.notify("Copied preview to clipboard", "info");
						})
						.catch((error: unknown) => {
							ctx.ui.notify(error instanceof Error ? error.message : "Copy failed", "error");
						});
				};

				const dragScrollbarTo = (mouseRow: number): void => {
					if (!scrollbarHitbox || scrollbarDragOffset === null) return;
					const trackSize = scrollbarHitbox.endRow - scrollbarHitbox.startRow + 1;
					const maxThumbStart = Math.max(0, trackSize - scrollbarHitbox.thumbSize);
					const thumbStart = Math.max(
						0,
						Math.min(mouseRow - scrollbarHitbox.startRow - scrollbarDragOffset, maxThumbStart),
					);
					const nextOffset =
						maxThumbStart > 0
							? Math.round((thumbStart / maxThumbStart) * scrollbarHitbox.maxOffset)
							: 0;
					scrollTo(nextOffset);
				};

				/**
				 * Shared preview mouse handler: 1-based screen col/row + decoded button/action.
				 * Both `handleInput` (regular screen raw SGR) and `handleMouse` (overlay event object)
				 * route here so both paths share identical esc/copy/scrollbar/wheel behavior.
				 * Returns true if the input was consumed by the preview.
				 */
				const handlePreviewMouse = (args: {
					col: number;
					row: number;
					release: boolean;
					motion: boolean;
					/** Base button code: 0 = left click, 64/65 = wheel up/down. */
					baseButton: number;
				}): boolean => {
					const { col, row, release, motion, baseButton } = args;
					if (release) {
						scrollbarDragOffset = null;
						setScrollbarHovered(false);
						return true;
					}
					const overEsc = Boolean(
						escHitbox &&
							row === escHitbox.row &&
							col >= escHitbox.startCol &&
							col <= escHitbox.endCol,
					);
					const overCopy = Boolean(
						copyHitbox &&
							row === copyHitbox.row &&
							col >= copyHitbox.startCol &&
							col <= copyHitbox.endCol,
					);
					setEscHovered(overEsc);
					setCopyHovered(overCopy);
					// Keep hover active while dragging so thumb stays highlighted, matching built-in scrollbarDrag.
					setScrollbarHovered(
						Boolean(
							scrollbarHitbox &&
								col === scrollbarHitbox.col &&
								row >= scrollbarHitbox.startRow &&
								row <= scrollbarHitbox.endRow,
						) || scrollbarDragOffset !== null,
					);
					if (baseButton === 0 && !motion) {
						if (overEsc) {
							done(undefined);
							return true;
						}
						if (overCopy) {
							copyPreview();
							return true;
						}
						if (
							scrollbarHitbox &&
							col === scrollbarHitbox.col &&
							row >= scrollbarHitbox.startRow &&
							row <= scrollbarHitbox.endRow
						) {
							const trackRow = row - scrollbarHitbox.startRow;
							const inThumb =
								trackRow >= scrollbarHitbox.thumbStart &&
								trackRow < scrollbarHitbox.thumbStart + scrollbarHitbox.thumbSize;
							scrollbarDragOffset = inThumb
								? trackRow - scrollbarHitbox.thumbStart
								: Math.floor(scrollbarHitbox.thumbSize / 2);
							dragScrollbarTo(row);
							return true;
						}
					}
					if (motion && scrollbarDragOffset !== null) {
						dragScrollbarTo(row);
						return true;
					}
					if (baseButton === 64) {
						scrollTo(scrollOffset - 3);
						return true;
					}
					if (baseButton === 65) {
						scrollTo(scrollOffset + 3);
						return true;
					}
					// Events inside the preview rect that miss controls still belong to the preview: return true so the overlay
					// absorbs the hit and upstream stops dispatching to the underlying transcript.
					return true;
				};

				return {
					invalidate() {
						markdownView.invalidate();
					},
					handleInput(data: string) {
						if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
							done(undefined);
							return;
						}
						if (matchesKey(data, Key.up)) scrollTo(scrollOffset - 1);
						else if (matchesKey(data, Key.down)) scrollTo(scrollOffset + 1);
						else if (matchesKey(data, "pageUp")) scrollTo(scrollOffset - pageSize);
						else if (matchesKey(data, "pageDown")) scrollTo(scrollOffset + pageSize);
						else if (matchesKey(data, Key.home)) scrollTo(0);
						else if (matchesKey(data, Key.end)) scrollTo(totalLines - pageSize);
						else {
							const mouse = parseSgrMousePacket(data);
							if (!mouse) return;
							handlePreviewMouse(localMouseFromSgr(tui, mouse, screenOrigin));
						}
					},
					// Overlay event-object path: upstream `dispatchMouseToOverlay` delivers `event.x/y` as 0-based
					// local coordinates relative to the dialog's top-left corner, sharing the hitbox origin.
					handleMouse(event: any) {
						// A single click emits press + release + synthetic click. Action already ran on press;
						// consume click without re-triggering (otherwise copy/esc would fire twice).
						if (event.type === "click") return { handled: true };
						const wheelUp = event.type === "wheel" && Number(event.wheelDelta) < 0;
						const wheelDown = event.type === "wheel" && Number(event.wheelDelta) > 0;
						handlePreviewMouse({
							col: Number(event.x),
							row: Number(event.y),
							release: event.type === "release",
							motion: event.type === "move" || event.type === "drag",
							baseButton: wheelUp ? 64 : wheelDown ? 65 : event.button === "left" ? 0 : -1,
						});
						return { handled: true };
					},

					render(width: number) {
						const inner = Math.max(1, width - 2);
						const actionsWidth = visibleWidth(`${COPY_LABEL} ${ESC_LABEL}`);
						const bodyInner = Math.max(1, inner - 1);
						const bodyWidth = Math.max(1, bodyInner - 1);
						const terminalHeight = Math.max(1, tui.terminal.rows);
						const availableHeight = Math.max(1, terminalHeight - 4);
						const viewportHeight = Math.min(
							30,
							Math.max(1, Math.floor(terminalHeight * 0.8)),
							availableHeight,
						);
						pageSize = Math.max(1, viewportHeight - 6);
						const wrapped = markdownView.render(bodyWidth);
						totalLines = wrapped.length;
						scrollOffset = Math.min(scrollOffset, Math.max(0, totalLines - pageSize));
						// Hitboxes use 0-based dialog-local coords: title sits on row 1, esc/copy at row end,
						// and scrollbar glyphs inside the right body border (`width - 2` col).
						escHitbox = { row: 1, startCol: width - 6, endCol: width - 2 };
						copyHitbox = {
							row: 1,
							startCol: width - 6 - 1 - visibleWidth(COPY_LABEL),
							endCol: width - 8,
						};
						const visible = wrapped.slice(scrollOffset, scrollOffset + pageSize);
						const border = (text: string) => theme.fg("border", text);
						const scrollable = totalLines > pageSize;
						// Thumb geometry matches upstream `getScrollbarGeometry`: `trackHeight=pageSize`,
						// `contentHeight=totalLines`, `minThumb=min(2,track)`, `thumb=round(track^2/content)`.
						const thumbSize = scrollable
							? Math.max(
									Math.min(2, pageSize),
									Math.min(pageSize, Math.round((pageSize * pageSize) / totalLines)),
								)
							: 0;
						const maxScrollOffset = Math.max(0, totalLines - pageSize);
						const thumbStart =
							scrollable && maxScrollOffset > 0
								? Math.round((scrollOffset / maxScrollOffset) * (pageSize - thumbSize))
								: 0;
						scrollbarHitbox = scrollable
							? {
									col: width - 2,
									startRow: 3,
									endRow: 2 + pageSize,
									thumbStart,
									thumbSize,
									maxOffset: maxScrollOffset,
								}
							: undefined;
						const scrollbar = (row: number): string => {
							if (!scrollable) return " ";
							const inThumb = row >= thumbStart && row < thumbStart + thumbSize;
							// Match upstream: normal thumb is `┃`, hovered/dragging is `█`; track is always `│`.
							const thumbActive = scrollbarHovered || scrollbarDragOffset !== null;
							if (inThumb) return theme.fg("accent", thumbActive ? "█" : "┃");
							return theme.fg("borderMuted", "│");
						};
						const bodyRows = Array.from({ length: pageSize }, (_, row) => {
							const line = visible[row] ?? "";
							return `${border("│")}${padLine(` ${line}`, bodyInner)}${scrollbar(row)}${border("│")}`;
						});
						const start = totalLines === 0 ? 0 : scrollOffset + 1;
						const end = Math.min(totalLines, scrollOffset + pageSize);
						const status = `${start}-${end} / ${totalLines} lines · ↑↓ PgUp/PgDn Home/End`;
						const lines = [
							border(`╭${"─".repeat(inner)}╮`),
							`${border("│")}${padLine(` ${theme.bold(theme.fg("accent", title))}`, inner - actionsWidth)}${theme.fg(copyHovered ? "text" : "muted", COPY_LABEL)} ${theme.fg(escHovered ? "text" : "muted", ESC_LABEL)}${border("│")}`,
							`${border("├")}${border("─".repeat(inner))}${border("┤")}`,
							...bodyRows,
							frameDivider(theme, width),
							frameRow(theme, width, theme.fg("dim", status)),
							frameBottom(theme, width),
						];
						screenOrigin = centeredOverlayOrigin(tui, 2, 80, width, lines.length);
						return lines;
					},
				};
			},
			{
				overlay: true,
				overlayOptions: {
					anchor: "center",
					width: "80%",
					minWidth: 50,
					maxHeight: "80%",
					margin: 2,
				},
				blocked: { kind: "question", message: "Reviewing context" },
			},
		);
	} finally {
		activeContextOverlays--;
	}
}

const tokenEstimate = (value: unknown): number => {
	if (!value) return 0;
	const text = typeof value === "string" ? value : JSON.stringify(value);
	return Math.max(0, Math.ceil(text.length / 4));
};

/** Count only content and sections sent in the request body. Tool schemas go in `tools` and are counted under `Tools definition`. */
function systemMessageTokens(message: {
	content?: unknown;
	sections?: Record<string, string | null> | null;
}): number {
	let chars = typeof message.content === "string" ? message.content.length : 0;
	for (const section of Object.values(message.sections ?? {})) {
		if (typeof section === "string") chars += section.length;
	}
	return Math.ceil(chars / 4);
}

/** Prompt assembly normalizes CRLF to LF; align line endings before matching. */
function normalizeLineEndings(text: string): string {
	return text.replace(/\r\n?/g, "\n");
}

/** Only count snippets actually embedded in the system prompt so source previews aren't double-counted. */
function embeddedTokens(prompt: string, chunk: string): number {
	if (!chunk || !prompt.includes(chunk)) return 0;
	return tokenEstimate(chunk);
}

export function capParts(parts: ContextPart[], target: number, fixedPrefix = 0): ContextPart[] {
	const fixed = parts.slice(0, fixedPrefix);
	const variable = parts.slice(fixedPrefix);
	const fixedTokens = fixed.reduce((sum, part) => sum + part.tokens, 0);
	const variableTarget = Math.max(0, target - fixedTokens);
	const estimated = variable.reduce((sum, part) => sum + part.tokens, 0);
	if (estimated <= variableTarget || estimated === 0) return parts;
	if (variableTarget === 0) {
		return [...fixed, ...variable.map((part) => ({ ...part, tokens: 0 }))];
	}

	let previous = 0;
	let cumulative = 0;
	const capped = variable.map((part, index) => {
		cumulative += part.tokens;
		const next =
			index === variable.length - 1
				? variableTarget
				: Math.round((cumulative / estimated) * variableTarget);
		const tokens = next - previous;
		previous = next;
		return { ...part, tokens };
	});
	return [...fixed, ...capped];
}

/** Compact token count (consolidated from `utils/format`, re-exported for compatibility). */
export { formatTokens };

export function resolveUsedTokens(
	usage: { tokens: number | null; percent: number | null } | undefined,
	estimated: number,
	contextWindow: number,
): number {
	const reported = usage?.tokens;
	const fromPercent =
		usage?.percent !== null && usage?.percent !== undefined && contextWindow > 0
			? Math.round((usage.percent / 100) * contextWindow)
			: undefined;
	let resolved = reported ?? fromPercent ?? estimated;
	if (reported !== null && reported !== undefined && fromPercent !== undefined) {
		// Some providers return anomalous `totalTokens`; prefer percentage when it disagrees with the status bar.
		const tolerance = Math.max(32, Math.round(contextWindow * 0.001));
		if (Math.abs(reported - fromPercent) > tolerance) resolved = fromPercent;
	}
	// Both tokens and percent may come from anomalous usage; fall back to content estimate if clearly under-scaled.
	if (estimated > 0 && resolved < estimated * 0.25) return estimated;
	return resolved;
}

type ContextBreakdown = {
	parts: ContextPart[];
	previews: Record<PreviewKey, string>;
};

function previewValue(value: unknown): string {
	if (typeof value === "string") return value;
	return `\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;
}

/** Assemble counts and previews synchronously from the actual request's `systemPrompt`, `tools`, and `messages`. */
export function collectContextBreakdown(
	ctx: ExtensionCommandContext,
	allTools: ToolInfo[],
): ContextBreakdown {
	const options = (ctx.getSystemPromptOptions?.() ?? {}) as BuildSystemPromptOptions;
	const selectedTools = new Set(options.selectedTools ?? ["read", "bash", "edit", "write"]);
	const toolDefinitionPreview: string[] = [];
	const toolResultPreview: string[] = [];
	const contextPreview: string[] = [];
	const systemPromptPreview: string[] = [];
	let toolDefinitionTokens = 0;
	let toolResultTokens = 0;
	let contextTokens = 0;
	let systemTokens = 0;

	const memoryPreview: string[] = [];
	const contextFiles = options.contextFiles ?? [];
	for (const file of contextFiles) {
		memoryPreview.push(`## ${file.path}\n\n${previewValue(file.content)}`);
	}

	const skills = options.skills ?? [];
	const skillsText = formatSkillsForPrompt(skills).trim();

	for (const tool of allTools) {
		if (!selectedTools.has(tool.name)) continue;
		const definition = {
			name: tool.name,
			description: tool.description,
			parameters: tool.parameters,
		};
		toolDefinitionTokens += tokenEstimate(definition);
		toolDefinitionPreview.push(`## Definition: ${tool.name}\n\n${previewValue(definition)}`);
	}

	let memoryTokens = 0;
	let skillsTokens = 0;
	for (const projected of ctx.sessionManager.buildSessionProjection().entries) {
		const source = projected.sourceEntry;
		for (const message of projected.messages) {
			if (message.role === "system") {
				systemTokens += systemMessageTokens(message);
				// Split Memory / Skills by actual projected section text, complementing system prompt delta without double-counting.
				const sections = (message.sections ?? {}) as Record<string, string | null>;
				const projectContext =
					typeof sections.project_context === "string"
						? normalizeLineEndings(sections.project_context)
						: "";
				for (const file of contextFiles) {
					const chunk = `<project_instructions path="${file.path}">\n${normalizeLineEndings(file.content)}\n</project_instructions>`;
					memoryTokens += embeddedTokens(projectContext, chunk);
					systemTokens -= embeddedTokens(projectContext, chunk);
				}
				const skillsSection =
					typeof sections.skills === "string" ? normalizeLineEndings(sections.skills) : "";
				skillsTokens += embeddedTokens(skillsSection, skillsText);
				systemTokens -= embeddedTokens(skillsSection, skillsText);
				systemPromptPreview.push(
					(source.type === "compaction"
						? "## System prompt snapshot at compaction\n\n"
						: "## System prompt update\n\n") +
						previewValue({
							content: message.content,
							sections: message.sections,
							toolsAdded: (message.toolsAdded ?? []).map((tool: { name?: string }) => tool?.name),
							toolsRemoved: (message.toolsRemoved ?? []).map(
								(tool: { name?: string }) => tool?.name,
							),
						}),
				);
			} else if (message.role === "assistant") {
				contextTokens += estimateTokens(message);
				for (const block of message.content) {
					if (block.type === "toolCall") {
						contextPreview.push(
							`## Assistant tool call: ${block.name}\n\n${previewValue(block.arguments)}`,
						);
					} else if (block.type === "text") {
						contextPreview.push(`## Assistant\n\n${block.text}`);
					} else if (block.type === "thinking") {
						contextPreview.push(`## Assistant thinking\n\n${block.thinking}`);
					}
				}
			} else if (message.role === "toolResult") {
				toolResultTokens += estimateTokens(message);
				toolResultPreview.push(
					`## Result: ${message.toolName}\n\n${previewValue(message.content)}`,
				);
			} else if (message.role === "bashExecution") {
				contextTokens += estimateTokens(message);
				contextPreview.push(
					`## Bash\n\nCommand:\n\n${previewValue(message.command)}\n\nOutput:\n\n${previewValue(message.output)}`,
				);
			} else if (message.role === "branchSummary" || message.role === "compactionSummary") {
				contextTokens += estimateTokens(message);
				contextPreview.push(`## ${message.role}\n\n${message.summary}`);
			} else {
				contextTokens += estimateTokens(message);
				contextPreview.push(`## ${message.role}\n\n${previewValue(message.content)}`);
			}
		}
	}

	systemTokens = Math.max(0, systemTokens);
	return {
		parts: [
			{ label: "System prompt", tokens: systemTokens, color: rgbColor(0x79, 0xc0, 0xff) },
			{ label: "Memory", tokens: memoryTokens, color: rgbColor(0xff, 0x7b, 0x72) },
			{ label: "Skills", tokens: skillsTokens, color: rgbColor(0xcb, 0x92, 0x14) },
			{
				label: "Tools definition",
				tokens: toolDefinitionTokens,
				color: rgbColor(0x37, 0xb3, 0x4a),
			},
			{ label: "Tool results", tokens: toolResultTokens, color: rgbColor(0xf7, 0x78, 0xba) },
			{ label: "Context", tokens: contextTokens, color: rgbColor(0xf0, 0x88, 0x3e) },
		] satisfies ContextPart[],
		previews: {
			systemPrompt:
				systemPromptPreview.join("\n\n") ||
				(typeof ctx.getSystemPrompt === "function" ? ctx.getSystemPrompt() : "") ||
				"No system prompt.",
			memoryFiles: memoryPreview.join("\n\n") || "No memory files in context.",
			skills: skillsText || "No skills in context.",
			tools: toolDefinitionPreview.join("\n\n") || "No active tool definitions.",
			toolResults: toolResultPreview.join("\n\n") || "No tool results in the current context.",
			contextFiles: contextPreview.join("\n\n") || "No conversation context.",
		},
	};
}

export default function contextUsageExtension(pi: ExtensionAPI) {
	pi.registerCommand("context", {
		description: "Show the current context-window distribution",
		handler: async (_args, ctx) => {
			const usage = ctx.getContextUsage();
			const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
			const tools = pi.getAllTools();
			const breakdown = collectContextBreakdown(ctx, tools);
			const estimated = breakdown.parts.reduce((sum, part) => sum + part.tokens, 0);
			// System / Memory / Skills / Tools definition are fixed; keep their values unscaled in `capParts`.
			const fixedTokens = breakdown.parts.slice(0, 4).reduce((sum, part) => sum + part.tokens, 0);
			const used = Math.max(resolveUsedTokens(usage, estimated, contextWindow), fixedTokens);
			const parts = capParts(breakdown.parts, used, 4);
			const attributed = parts.reduce((sum, part) => sum + part.tokens, 0);
			const other = Math.max(0, used - attributed);
			const free = Math.max(0, contextWindow - used);
			const allParts = [
				...parts,
				{ label: "Other", tokens: other, color: rgbColor(0x92, 0x9e, 0xab) },
				{ label: "Free space", tokens: free, color: rgbColor(0x76, 0x84, 0x94) },
			];
			let cacheLine = "";
			try {
				cacheLine = cacheSummary(summarizeUsage(ctx.sessionManager.getBranch()));
			} catch {
				// Omit cache line when session isn't readable (embedded/restoring).
			}
			const compactionLine = "";

			if (ctx.mode !== "tui") {
				const lines = allParts.map((part) => `${part.label}: ${formatTokens(part.tokens)} tokens`);
				if (cacheLine) lines.push(cacheLine);
				if (compactionLine) lines.push(compactionLine);
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			const rawPreviews: ContextPreview[] = [
				{
					key: "systemPrompt",
					label: "System prompt",
					title: "System Prompt",
					content: breakdown.previews.systemPrompt,
				},
				{
					key: "memoryFiles",
					label: "Memory",
					title: "Memory Files",
					content: breakdown.previews.memoryFiles,
				},
				{
					key: "skills",
					label: "Skills",
					title: "Skills",
					content: breakdown.previews.skills,
				},
				{
					key: "tools",
					label: "Tools definition",
					title: "Tools definition",
					content: breakdown.previews.tools,
				},
				{
					key: "toolResults",
					label: "Tool results",
					title: "Tool Results",
					content: breakdown.previews.toolResults,
				},
				{
					key: "contextFiles",
					label: "Context",
					title: "Context",
					content: breakdown.previews.contextFiles,
				},
			];
			const previews = rawPreviews.map((preview) => ({
				...preview,
				content: normalizePreviewText(preview.content),
			}));
			const previewByKey = new Map(previews.map((preview) => [preview.key, preview]));
			const visiblePreviews = previews.filter((preview) =>
				allParts.some((part) => part.label === preview.label),
			);
			let selectedPreviewIndex = 0;

			while (true) {
				// Count the main dialog as an active overlay so fullscreen input lets mouse packets reach row clicks.
				activeContextOverlays++;
				let action: unknown;
				try {
					action = await ctx.ui.custom(
						(tui, theme, injectedKeybindings, done) => {
							setInjectedKeybindings(injectedKeybindings);
							ensureFullscreenMouseMotion(tui);
							let previewHitboxes: Array<{
								key: PreviewKey;
								row: number;
								startCol: number;
								endCol: number;
							}> = [];
							let escHitbox: { row: number; startCol: number; endCol: number } | undefined;
							let escHovered = false;
							let hoveredKey: PreviewKey | undefined;
							let screenOrigin = { col: 0, row: 0 };

							/** Shared mouse handler for the context main dialog: `handleInput` (raw SGR) and `handleMouse`
							 * (overlay event object) share hover/select/close behavior. Returns true if consumed. */
							const handleDialogMouse = (args: {
								col: number;
								row: number;
								release: boolean;
								motion: boolean;
								baseButton: number;
							}): boolean => {
								const { col, row, release, motion, baseButton } = args;
								if (release) return true;
								if (motion) {
									const overEsc = Boolean(
										escHitbox &&
											row === escHitbox.row &&
											col >= escHitbox.startCol &&
											col <= escHitbox.endCol,
									);
									const hovered = previewHitboxes.find(
										(candidate) =>
											row === candidate.row && col >= candidate.startCol && col <= candidate.endCol,
									);
									if (overEsc !== escHovered || hovered?.key !== hoveredKey) {
										escHovered = overEsc;
										hoveredKey = hovered?.key;
										tui.requestRender();
									}
									return true;
								}
								if (baseButton !== 0) return true;
								if (
									escHitbox &&
									row === escHitbox.row &&
									col >= escHitbox.startCol &&
									col <= escHitbox.endCol
								) {
									done(undefined);
									return true;
								}
								const hitbox = previewHitboxes.find(
									(candidate) =>
										row === candidate.row && col >= candidate.startCol && col <= candidate.endCol,
								);
								if (hitbox) {
									selectedPreviewIndex = Math.max(
										0,
										visiblePreviews.findIndex((preview) => preview.key === hitbox.key),
									);
									done(hitbox.key);
								}
								return true;
							};

							return {
								invalidate() {},
								handleInput(data: string) {
									if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
										done(undefined);
										return;
									}
									if (matchesKey(data, Key.up) && visiblePreviews.length > 0) {
										selectedPreviewIndex =
											(selectedPreviewIndex - 1 + visiblePreviews.length) % visiblePreviews.length;
										tui.requestRender();
										return;
									}
									if (matchesKey(data, Key.down) && visiblePreviews.length > 0) {
										selectedPreviewIndex = (selectedPreviewIndex + 1) % visiblePreviews.length;
										tui.requestRender();
										return;
									}
									if (matchesKey(data, Key.enter)) {
										done(visiblePreviews[selectedPreviewIndex]?.key);
										return;
									}
									const mouse = parseSgrMousePacket(data);
									if (!mouse) return;
									handleDialogMouse(localMouseFromSgr(tui, mouse, screenOrigin));
								},
								// Overlay event-object path: `event.x/y` are 0-based dialog-local coordinates, matching hitbox origin.
								// `click` is synthetic press+release; action already ran on press, so just consume.
								handleMouse(event: any) {
									if (event.type === "click") return { handled: true };
									handleDialogMouse({
										col: Number(event.x),
										row: Number(event.y),
										release: event.type === "release",
										motion: event.type === "move" || event.type === "drag",
										baseButton: event.button === "left" ? 0 : -1,
									});
									return { handled: true };
								},
								render(width: number) {
									const inner = Math.max(1, width - 2);
									const percent = contextWindow > 0 ? (used / contextWindow) * 100 : 0;
									const title = "Context Usage";
									const subtitle = `${formatTokens(used)} / ${formatTokens(contextWindow)} tokens (${percent.toFixed(1)}%)`;
									const barWidth = Math.max(1, Math.min(60, inner - 2));
									let remaining = barWidth;
									const segments = allParts
										.map((part, index) => {
											const cells =
												index === allParts.length - 1
													? remaining
													: Math.min(
															remaining,
															Math.round((part.tokens / Math.max(1, contextWindow)) * barWidth),
														);
											remaining -= cells;
											return theme.style("█".repeat(Math.max(0, cells)), { fg: part.color });
										})
										.join("");
									const amountCells = allParts.map((part) => {
										const pct = contextWindow > 0 ? (part.tokens / contextWindow) * 100 : 0;
										const tokens = formatTokens(part.tokens).padStart(7);
										const percent = `${pct.toFixed(1).padStart(5)}%`;
										return { tokens, percent, plain: `${tokens}  ${percent}` };
									});
									// Right-align number columns: cap label at `rowWidth - numbersWidth - prefix - margin`.
									const amountWidth = Math.max(
										...amountCells.map((cell) => visibleWidth(cell.plain)),
									);
									const labelWidth = Math.min(
										24,
										Math.max(...allParts.map((part) => part.label.length)),
										Math.max(1, inner - amountWidth - 5),
									);
									const selectedLabel = visiblePreviews[selectedPreviewIndex]?.label;
									const partRows = allParts.map((part, index) => {
										const swatch = theme.style("■", { fg: part.color });
										const label = part.label.padEnd(labelWidth);
										const amount = amountCells[index];
										const selected = part.label === selectedLabel;
										const hoverLabel = visiblePreviews.find((p) => p.key === hoveredKey)?.label;
										const prefix = selected ? "› " : "  ";
										// `frameRow` content budget is `width - 4` (`= inner - 2`); right-align number columns (upstream b3c8c4a),
										// dim tokens and keep percentage normal, padding before background color so highlight fills the row.
										const left = `${prefix}${swatch} ${label}`;
										const gap = Math.max(
											1,
											inner - 3 - visibleWidth(left) - visibleWidth(amount?.plain ?? ""),
										);
										const right = `${theme.fg("dim", amount?.tokens ?? "")}  ${amount?.percent ?? ""}`;
										const row = padLine(
											`${left}${" ".repeat(gap)}${right}`,
											Math.max(0, inner - 2),
										);
										const painted = selected
											? theme.bg("selectedBg", row)
											: part.label === hoverLabel
												? theme.bg("customMessageBg", row)
												: row;
										return frameRow(theme, width, painted);
									});
									const health = contextHealth(contextWindow > 0 ? percent : null);
									const lines = [
										frameHeader(theme, width, title, {
											meta: "[esc]",
											metaColor: escHovered ? "text" : "muted",
										}),
										frameRow(
											theme,
											width,
											`${theme.fg("muted", subtitle)}${theme.fg(health.color, ` · ${health.label}`)}`,
										),
										...(cacheLine ? [frameRow(theme, width, theme.fg("dim", cacheLine))] : []),
										...(compactionLine
											? [frameRow(theme, width, theme.fg("dim", compactionLine))]
											: []),
										frameDivider(theme, width),
										frameRow(theme, width, segments),
										frameRow(theme, width, ""),
										...partRows,
										frameDivider(theme, width),
										frameRow(
											theme,
											width,
											theme.fg("dim", "↑↓ select · Click / Enter to preview · [esc] close"),
										),
										frameBottom(theme, width),
									];

									const terminalHeight = Math.max(1, tui.terminal.rows);
									const maxHeight = Math.min(
										Math.max(1, Math.floor(terminalHeight * 0.9)),
										Math.max(1, terminalHeight - 2),
									);
									const visibleHeight = Math.min(lines.length, maxHeight);
									// Hitboxes use 0-based dialog-local coords: `esc` occupies the last 5 cols before `│` on title row (row 1);
									// preview rows match `partRows` (top border=0, title=1, ├=2, segments=3, blank=4, parts start at 5; shifted by 1 per extra info line).
									const partStart = 5 + (cacheLine ? 1 : 0) + (compactionLine ? 1 : 0);
									escHitbox = { row: 1, startCol: width - 6, endCol: width - 2 };
									previewHitboxes = visiblePreviews.flatMap((preview) => {
										const partIndex = allParts.findIndex((part) => part.label === preview.label);
										const line = partStart + partIndex;
										return partIndex >= 0 && line < visibleHeight
											? [
													{
														key: preview.key,
														row: line,
														startCol: 0,
														endCol: width - 1,
													},
												]
											: [];
									});
									screenOrigin = centeredOverlayOrigin(tui, 1, 90, width, visibleHeight);

									return lines;
								},
							};
						},
						{
							overlay: true,
							overlayOptions: {
								anchor: "center",
								width: 64,
								minWidth: 44,
								maxHeight: "90%",
								margin: 1,
							},
							blocked: { kind: "question", message: "Reviewing context" },
						},
					);
				} finally {
					activeContextOverlays--;
				}

				if (!action) break;
				const preview = previewByKey.get(action as PreviewKey);
				if (!preview) continue;

				await showTextPreview(ctx, preview.title, preview.content);
			}
		},
	});
}
