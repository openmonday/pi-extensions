/**
 * Clean fullscreen selection copy: strip render-layer decorations from copied text,
 * leaving only the actual body content.
 *
 * Handles three decoration categories added during fork / Pi rendering:
 * 1. Tool card tree guides: `├ `, `└ `, indented continuation `│ `, `⎿ `;
 * 2. Code boxes: `╭── lang ──╮` / `│ code │` / `╰──╯` -> keep code lines only;
 * 3. Collapse/expand hints: hint-only lines such as `… N more lines`,
 *    `… (N earlier lines)`, `click to render all`, plus trailing ` · click to show more`.
 *
 * Conservative boundary: **never** strip `│ ` at column 0 (Markdown blockquotes rely
 * on it), and **never** alter indentation, `+`/`-` diff markers, or other body whitespace.
 * Only act on indented tree-guide prefixes.
 */

/** Tree-guide prefix: optional indentation + one guide char + optional space. `▏` is the legacy thinking left rail. */
const TREE_GUIDE_RE = /^([ \t]*)(?:│|├|└|▏)[ \t]?/;

/** Trailing expand/collapse hint: `… · click to show more`, `ctrl+o to collapse`. */
const HINT_SUFFIX_RE =
	/[ \t]*(?:·[ \t]*)?(?:(?:click|ctrl\+[a-z0-9+/]+|alt\+[a-z0-9+/]+)[ \t]+to[ \t]+(?:show more|render all|collapse))[ \t]*$/i;

/** Bare right-aligned thinking header status: `  3 steps` / `  expand` (legacy right-aligned compat). */
const META_SUFFIX_RE = /[ \t]{2,}(?:expand|collapse|\d+[ \t]+steps?)[ \t]*$/i;

/** Inline metadata on thinking status lines: ` · 2 steps`, ` · 3 steps · expand` (repeatable). */
const INLINE_META_SUFFIX_RE = /(?:[ \t]+·[ \t]+(?:\d+[ \t]+steps?|expand|collapse))+[ \t]*$/i;

/** Hint-only lines (discarded when nothing remains after stripping suffixes). */
const HINT_ONLY_RES: RegExp[] = [
	/^(?:…[ \t]*)?\+?\d+[ \t]+more[ \t]+(?:diff[ \t]+)?lines?(?:[ \t]*·.*)?$/,
	/^…[ \t]*\(\d+[ \t]+earlier[ \t]+lines?\)$/,
	/^…[ \t]*\d+[ \t]+earlier[ \t]+(?:calls?|lines?)$/,
	/^…[ \t]*\d+[ \t]+earlier[ \t]+lines?[ \t]+hidden$/,
	/^…[ \t]*\+\d+[ \t]*more[ \t]+lines?$/,
	/^(?:↑[ \t]*)?click[ \t]+to[ \t]+(?:show more|render all|collapse)$/i,
	/^(?:↑[ \t]*)?collapse$/i,
];

/** Code-box top/bottom borders: `╭…╮` / `╰…╯` (surrounding whitespace allowed). */
const BOX_TOP_RE = /^[ \t]*╭.*╮[ \t]*$/;
const BOX_BOTTOM_RE = /^[ \t]*╰.*╯[ \t]*$/;

function trimEnd(line: string): string {
	return line.replace(/[ \t]+$/, "");
}

function isHintOnly(line: string): boolean {
	const text = line.trim();
	return HINT_ONLY_RES.some((re) => re.test(text));
}

/**
 * Strip leading tree guides/arrows. `│ ` is stripped only when indented:
 * `│ ` at column 0 is a Markdown blockquote (content), and a standalone `│`
 * is a thinking section separator converted to an empty line.
 */
export function stripTreeGuides(line: string): string {
	let rest = line;
	let stripped = false;
	// A standalone rail is a thinking section separator, not body text: preserve an empty line.
	if (/^[ \t]*│[ \t]*$/.test(rest)) return "";
	for (;;) {
		const match = TREE_GUIDE_RE.exec(rest);
		if (!match) break;
		const indent = match[1] ?? "";
		if (rest[indent.length] === "│" && indent.length === 0) break;
		rest = rest.slice(match[0].length);
		stripped = true;
	}
	// Tree lines leave an extra space before the status icon after the guide; strip it so text stays aligned.
	if (stripped) rest = rest.replace(/^[ \t]/, "");
	return rest.replace(/^[ \t]*⎿[ \t]?/, "");
}

/** Line inside a code box: strip outer `│` and inner padding, preserving underlying code indentation. */
function unwrapBoxLine(line: string): string {
	return trimEnd(
		trimEnd(line)
			.replace(/^[ \t]*│[ \t]?/, "")
			.replace(/[ \t]*│$/, ""),
	);
}

/**
 * Clean a fullscreen selection copy. Input is expected to already have ANSI stripped
 * (as provided by upstream `getActiveSelectionText`); processed as plain text only.
 */
export function cleanCopiedText(text: string): string {
	const out: string[] = [];
	let inBox = false;
	for (const raw of text.split("\n")) {
		const line = trimEnd(raw);
		if (BOX_TOP_RE.test(line)) {
			inBox = true;
			continue;
		}
		if (BOX_BOTTOM_RE.test(line)) {
			inBox = false;
			continue;
		}
		if (inBox) {
			out.push(unwrapBoxLine(line));
			continue;
		}
		const stripped = stripTreeGuides(line)
			.replace(HINT_SUFFIX_RE, "")
			.replace(INLINE_META_SUFFIX_RE, "")
			.replace(META_SUFFIX_RE, "");
		if (isHintOnly(stripped)) continue;
		out.push(trimEnd(stripped));
	}
	return out.join("\n").replace(/^\n+/, "").replace(/\n+$/, "");
}
