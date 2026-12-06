/**
 * Minimalist user messages: brings submitted user input visually in line with
 * assistant output and the `❯ ` prompt editor.
 *
 * Pi's native `UserMessageComponent` renders inside a full-width shaded slab
 * (`userMessageBg` + `paddingY = 1`). Here we remove the background fill and
 * vertical slab padding, keep `userMessageText` and full Markdown rendering,
 * and prepend a subtle `❯ ` with a two-column hanging indent — preserving
 * Pi's OSC 133 prompt zone markers on the first and last lines.
 */

import { type Theme, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { type Component, Markdown, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

const PATCH_KEY = Symbol.for("pi-ui:user-message-patch");
const PROMPT_PREFIX = "❯ ";
const PROMPT_COLUMNS = 2;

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

/** Add `outputPad` + `❯ ` on the first non-empty line and a matching 2-column hanging indent below. */
export function formatUserMessageLines(
	lines: string[],
	outputPad: number,
	width: number,
	dim: (text: string) => string,
): string[] {
	if (lines.length === 0) return lines;
	const pad = " ".repeat(Math.max(0, outputPad));
	const continuation = `${pad}${" ".repeat(PROMPT_COLUMNS)}`;
	const firstContent = lines.findIndex(hasVisibleText);
	if (firstContent === -1) return lines;

	return lines.map((line, index) => {
		const prefix = index === firstContent ? `${pad}${dim(PROMPT_PREFIX)}` : continuation;
		const combined = `${prefix}${line}`;
		return visibleWidth(combined) > width ? truncateToWidth(combined, width, "") : combined;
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

			const contentWidth = Math.max(1, safeWidth - outputPad - PROMPT_COLUMNS);
			const rawLines = md.render(contentWidth);
			if (rawLines.length === 0) return rawLines;

			const dim =
				typeof patch.theme?.fg === "function"
					? (text: string) => patch.theme!.fg("dim", text)
					: (text: string) => text;
			const lines = formatUserMessageLines(rawLines, outputPad, safeWidth, dim);
			lines[0] = `${OSC133_ZONE_START}${lines[0]}`;
			lines[lines.length - 1] = `${OSC133_ZONE_END}${OSC133_ZONE_FINAL}${lines[lines.length - 1]}`;
			return lines;
		} catch {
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
