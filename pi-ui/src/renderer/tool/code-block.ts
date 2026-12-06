import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { getMarkdownPrototype } from "../../compat/pi-internals.ts";
import { config } from "../../config/config.ts";
import { stripAnsi } from "../../utils/ansi-text.ts";
import { CODE_BLOCK_PATCH, patchRegistry } from "../../utils/patch-keys.ts";

/**
 * Assistant code block styling: wraps Pi's native Markdown ```fence blocks in
 * rounded theme-colored boxes (ported from cc-my-pi `tool-chrome.ts` box chrome,
 * without copy zones or `Alt+C` hints — styling only).
 *
 * Pi's native behavior (`@earendil-works/pi-tui` Markdown): code blocks render as
 * three parts: ` ```lang `, `  <code> `, ` ``` `, with fence lines styled via
 * `codeBlockBorder`. This module post-processes lines returned by `Markdown.render(width)`,
 * replacing fence pairs with `╭── lang ──╮ / │ code │ / ╰──╯` colored from the UI
 * theme accent (same color as spinner verbs, synced via `setCodeBlockTheme`).
 */

// Fixed gray fallback when theme is unavailable.
export const FALLBACK_BORDER_COLOR = "\x1b[38;5;238m";
const LANG_FG = "\x1b[38;2;95;95;95m";
const RESET = "\x1b[0m";
const TRANSPARENT_RESET = `${RESET}\x1b[49m`;
const ITALIC = "\x1b[3m";

type UiThemeLike = { getFgAnsi?: (key: string) => string };

/** UI theme synced by renderer/index on session_start, etc. (same source as spinner; updates live on theme switch). */
let uiTheme: UiThemeLike | undefined;

export function setCodeBlockTheme(theme: unknown): void {
	uiTheme = theme as UiThemeLike | undefined;
}

/** Prefer theme accent color (blue under cc-dark, matching spinner verbs). */
function resolveAccentBorder(): string | undefined {
	const getFg = uiTheme?.getFgAnsi;
	if (typeof getFg !== "function") return undefined;
	for (const key of ["borderAccent", "accent"]) {
		try {
			const value = getFg.call(uiTheme, key);
			if (typeof value === "string" && value.length > 0) return value;
		} catch {
			/* ignore and try next key */
		}
	}
	return undefined;
}

/**
 * Border color resolution: UI theme accent -> Markdown `codeBlockBorder` sample -> fixed gray.
 * Note that `codeBlockBorder` is dark gray in cc-dark, so it should not be the first choice.
 */
export function resolveBorderColor(mdTheme: unknown): string {
	const accent = resolveAccentBorder();
	if (accent) return accent;
	try {
		const theme = mdTheme as { codeBlockBorder?: (text: string) => string } | undefined;
		const sample = theme?.codeBlockBorder?.("─");
		if (typeof sample === "string") {
			const prefix = sample.match(/^((?:\x1b\[[0-9;]*m)+)/)?.[1];
			if (prefix) return prefix;
		}
	} catch {
		/* ignore and use fallback color */
	}
	return FALLBACK_BORDER_COLOR;
}

/** Unboxed languages: empty fences and plain text markers strip fence markers only and keep raw content. */
export const PLAIN_FENCE_LANGS = new Set(["text", "txt", "plain", "plaintext", ""]);

type FenceLine = { kind: "open" | "close"; language: string };

/** Parse a rendered fence line (strip ANSI added by theme before matching). */
export function parseRenderedFenceLine(line: string): FenceLine | undefined {
	const plain = stripAnsi(line).trim();
	if (plain === "```") return { kind: "close", language: "" };
	if (!plain.startsWith("```")) return undefined;
	const rest = plain.slice(3).trim();
	if (rest.includes("`")) return undefined;
	return { kind: "open", language: rest };
}

/** Normalize language label: lowercase, or "" if empty (no label header). */
export function formatCodeBlockLanguageLabel(language: string): string {
	const raw = language.trim();
	if (!raw) return "";
	return raw.toLowerCase();
}

export function roundedCodeBlockTop(
	width: number,
	language: string,
	border: string = FALLBACK_BORDER_COLOR,
): string {
	if (width <= 1) return `${border}│${TRANSPARENT_RESET}`;
	const label = formatCodeBlockLanguageLabel(language);
	if (!label || width < 10) {
		const inner = Math.max(0, width - 2);
		return `${border}╭${"─".repeat(inner)}╮${TRANSPARENT_RESET}`;
	}
	// Leave breathing room around the top label: `╭── label ──…╮` (6 fixed chars + label + fill).
	const visibleLabel = truncateToWidth(label, Math.max(1, width - 8), "…");
	const styledLabel = `${LANG_FG}${ITALIC}${visibleLabel}${RESET}${TRANSPARENT_RESET}`;
	const labelW = visibleWidth(styledLabel);
	const fill = "─".repeat(Math.max(0, width - 6 - labelW));
	return `${border}╭── ${TRANSPARENT_RESET}${styledLabel} ${border}${fill}╮${TRANSPARENT_RESET}`;
}

export function roundedCodeBlockBottom(
	width: number,
	border: string = FALLBACK_BORDER_COLOR,
): string {
	if (width <= 1) return `${border}│${TRANSPARENT_RESET}`;
	const inner = Math.max(0, width - 2);
	return `${border}╰${"─".repeat(inner)}╯${TRANSPARENT_RESET}`;
}

export function borderedCodeBlockLine(
	line: string,
	width: number,
	border: string = FALLBACK_BORDER_COLOR,
): string {
	const innerWidth = Math.max(1, width - 4);
	let content = line;
	if (visibleWidth(content) > innerWidth) {
		content = truncateToWidth(content, innerWidth, "", false);
	}
	const padding = " ".repeat(Math.max(0, innerWidth - visibleWidth(content)));
	return `${border}│${TRANSPARENT_RESET} ${content}${padding} ${border}│${TRANSPARENT_RESET}`;
}

export function boxRenderedCodeBlock(
	bodyLines: string[],
	language: string,
	width: number,
	border: string = FALLBACK_BORDER_COLOR,
): string[] {
	const safeWidth = Math.max(4, Number.isFinite(width) ? Math.floor(width) : 0);
	return [
		roundedCodeBlockTop(safeWidth, language, border),
		...bodyLines.map((line) => borderedCodeBlockLine(line, safeWidth, border)),
		roundedCodeBlockBottom(safeWidth, border),
	];
}

/**
 * Line-level post-processing: fence pairs -> rounded box; plain languages strip
 * markers only; unclosed fences stay verbatim. Non-fence lines pass through unchanged.
 */
export function sanitizeRenderedTextBlockLines(
	lines: string[],
	width?: number,
	border: string = resolveBorderColor(undefined),
): string[] {
	const result: string[] = [];
	let i = 0;
	const canBox = typeof width === "number" && width > 0;
	while (i < lines.length) {
		const fence = parseRenderedFenceLine(lines[i]);
		// Top-level bare ` ``` `: treat as open (empty language) by toggle semantics so it
		// shares the same flow as ` ```lang `; PLAIN_FENCE_LANGS ensures empty lang only strips markers.
		const openLang =
			fence?.kind === "open" ? fence.language : fence?.kind === "close" ? "" : undefined;
		if (openLang !== undefined) {
			const language = openLang;
			const hideBox = PLAIN_FENCE_LANGS.has(language.trim().toLowerCase());
			const body: string[] = [];
			i++;
			let closed = false;
			while (i < lines.length) {
				const close = parseRenderedFenceLine(lines[i]);
				if (close?.kind === "close") {
					closed = true;
					i++;
					break;
				}
				// Hit a new open before closing: preserve the previous block verbatim so no lines are swallowed.
				if (close?.kind === "open") break;
				body.push(lines[i]);
				i++;
			}
			if (!closed) {
				// Unclosed: preserve original lines (including the opening fence line itself).
				result.push(lines[i - body.length - 1]);
				result.push(...body);
				continue;
			}
			if (hideBox) {
				result.push(...body);
			} else if (canBox && (body.length > 0 || language.trim())) {
				result.push(...boxRenderedCodeBlock(body, language, width, border));
			} else {
				result.push(...body);
			}
			continue;
		}
		if (fence?.kind === "close") {
			// Orphan closing fence: preserve verbatim so no lines are dropped.
			result.push(lines[i]);
			i++;
			continue;
		}
		result.push(lines[i]);
		i++;
	}
	return result;
}

type MarkdownRenderFn = (width: number) => string[];

const RENDER_WRAPPED = Symbol.for("pi.ccstyle.code-block-render-wrapped");

/**
 * Patch `Markdown.render` to box code blocks: idempotent (safe across `/reload`),
 * passes through to native when `mode === "off"`. Installed permanently without dispose
 * (toggling checks `config.mode` live).
 */
export function installCodeBlockBox(): void {
	const prototype = getMarkdownPrototype() as
		| (Record<string | symbol, unknown> & { render?: unknown })
		| undefined;
	// Pi internal interface missing: skip code block boxing and keep native Markdown rendering.
	if (!prototype) return;
	if ((prototype.render as unknown as Record<symbol, unknown>)?.[RENDER_WRAPPED]) {
		patchRegistry.ensure(CODE_BLOCK_PATCH, () => ({ active: true }));
		return;
	}
	const original = prototype.render as unknown as MarkdownRenderFn;
	if (typeof original !== "function") return;
	const installed = function (this: unknown, width: number): string[] {
		const lines = original.call(this, width);
		if (!Array.isArray(lines) || lines.length === 0) return lines;
		if (config.mode === "off") return lines;
		try {
			const border = resolveBorderColor((this as { theme?: unknown } | undefined)?.theme);
			return sanitizeRenderedTextBlockLines(lines, width, border);
		} catch {
			return lines;
		}
	};
	(installed as unknown as Record<symbol, unknown>)[RENDER_WRAPPED] = true;
	prototype.render = installed as unknown;
	patchRegistry.install(CODE_BLOCK_PATCH, { active: true });
}
