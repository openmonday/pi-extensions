/**
 * Claude-style user turns: a quiet `❯ ` in the left gutter, then the message itself on the
 * plain canvas — no shaded slab, no bold slab of color competing with the reply.
 * Keep Pi's Markdown transformations and OSC 133 prompt boundaries intact.
 */

import { type Theme, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { type Component, Markdown, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { PROMPT_COLUMNS, PROMPT_PREFIX } from "./editor.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

const PATCH_KEY = Symbol.for("pi-ui:user-message-patch");

const ANSI_STRIP_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

type MarkdownMutable = Component & {
	paddingX?: number;
	paddingY?: number;
	defaultTextStyle?: { color?: (s: string) => string; bgColor?: (s: string) => string };
};

type UserMessageLike = {
	children?: Component[];
	outputPad?: number;
};

type SavedMarkdownStyle = {
	paddingX: number;
	paddingY: number;
	bgColor?: (s: string) => string;
};

type UserMessagePatch = {
	active: boolean;
	enabled: () => boolean;
	theme?: Theme;
	original: (width: number) => string[];
	installed: (width: number) => string[];
	dispose: () => void;
};

const savedStyles = new WeakMap<object, SavedMarkdownStyle>();

function hasVisibleText(line: string): boolean {
	return line.replace(ANSI_STRIP_RE, "").trim().length > 0;
}

/** Leave room for at least one double-width grapheme, even on narrow screens. */
function promptWidth(outputPad: number, width: number): number {
	if (width < PROMPT_COLUMNS + 2) return 0;
	return Math.min(width - 2, Math.max(0, outputPad) + PROMPT_COLUMNS);
}

/** Add `outputPad` + `❯ ` on the first non-empty line and a matching 2-column hanging indent below. */
export function formatUserMessageLines(
	lines: string[],
	outputPad: number,
	width: number,
	dim: (text: string) => string,
): string[] {
	if (lines.length === 0) return lines;
	const gutter = promptWidth(outputPad, width);
	const continuation = " ".repeat(gutter);
	const available = Math.max(1, width - gutter);
	const rows = lines.flatMap((line) => visibleWidth(line) > available ? wrapTextWithAnsi(line, available) : [line]);
	const firstContent = rows.findIndex(hasVisibleText);
	return rows.map((line, index) => {
		const prefix = gutter && index === firstContent ? continuation.slice(PROMPT_COLUMNS) + dim(PROMPT_PREFIX) : continuation;
		return prefix + line;
	});
}

function flattenMarkdown(md: MarkdownMutable): void {
	if (!savedStyles.has(md)) {
		savedStyles.set(md, {
			paddingX: md.paddingX ?? 1,
			paddingY: md.paddingY ?? 1,
			bgColor: md.defaultTextStyle?.bgColor,
		});
	}
	let changed = false;
	if (md.paddingX !== 0) {
		md.paddingX = 0;
		changed = true;
	}
	if (md.paddingY !== 0) {
		md.paddingY = 0;
		changed = true;
	}
	if (md.defaultTextStyle?.bgColor !== undefined) {
		md.defaultTextStyle.bgColor = undefined;
		changed = true;
	}
	if (changed) md.invalidate();
}

function restoreMarkdown(md: MarkdownMutable): void {
	const saved = savedStyles.get(md);
	if (!saved) return;
	md.paddingX = saved.paddingX;
	md.paddingY = saved.paddingY;
	if (md.defaultTextStyle) md.defaultTextStyle.bgColor = saved.bgColor;
	savedStyles.delete(md);
	md.invalidate();
}

export type UserMessageHooks = {
	setTheme(theme: Theme | undefined): void;
	shutdown(): void;
};

/**
 * Install the minimalist `UserMessageComponent` render wrapper.
 * Hot-reload safe via a global symbol; call `shutdown()` on `session_shutdown`.
 */
export function installUserMessageStyle(getEnabled: () => boolean): UserMessageHooks {
	const g = globalThis as Record<symbol, unknown>;
	const previous = g[PATCH_KEY] as UserMessagePatch | undefined;
	previous?.dispose();

	const prototype = UserMessageComponent.prototype as unknown as {
		render: (width: number) => string[];
	};
	if (typeof prototype?.render !== "function") {
		return { setTheme() {}, shutdown() {} };
	}

	const original = prototype.render;
	const patch: UserMessagePatch = {
		active: true,
		enabled: getEnabled,
		original,
		installed: undefined as unknown as (width: number) => string[],
		dispose: () => {},
	};

	const installed = function (this: unknown, width: number): string[] {
		const self = this as UserMessageLike;
		const children = self.children ?? [];
		const onlyMarkdown = children.length === 1 && children[0] instanceof Markdown;
		if (!patch.active || !patch.enabled()) {
			if (onlyMarkdown) restoreMarkdown(children[0] as unknown as MarkdownMutable);
			return original.call(this, width);
		}
		if (!onlyMarkdown) return original.call(this, width);

		try {
			const safeWidth = Math.max(1, Math.floor(width) || 80);
			const outputPad = typeof self.outputPad === "number" && self.outputPad >= 0 ? self.outputPad : 1;
			const md = children[0] as unknown as MarkdownMutable;
			flattenMarkdown(md);

			const contentWidth = safeWidth - promptWidth(outputPad, safeWidth);
			const rawLines = md.render(contentWidth);
			if (rawLines.length === 0) return rawLines;

			const theme = patch.theme;
			const lines = formatUserMessageLines(rawLines, outputPad, safeWidth, (text) =>
				theme ? theme.fg("dim", text) : text,
			);
			lines[0] = `${OSC133_ZONE_START}${lines[0]}`;
			lines[lines.length - 1] = `${OSC133_ZONE_END}${OSC133_ZONE_FINAL}${lines[lines.length - 1]}`;
			return lines;
		} catch {
			restoreMarkdown(children[0] as unknown as MarkdownMutable);
			return original.call(this, width);
		}
	};

	patch.installed = installed;
	patch.dispose = () => {
		if (!patch.active) return;
		patch.active = false;
		if (prototype.render === installed) prototype.render = original;
		if (g[PATCH_KEY] === patch) delete g[PATCH_KEY];
	};

	prototype.render = installed;
	g[PATCH_KEY] = patch;

	return {
		setTheme(theme) {
			patch.theme = theme;
		},
		shutdown() {
			patch.dispose();
		},
	};
}
