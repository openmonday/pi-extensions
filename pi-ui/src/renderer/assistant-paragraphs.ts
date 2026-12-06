/**
 * Assistant body dotted paragraphs: prefix the first non-empty text line of each
 * paragraph with ` ● `, and pad continuation/blank lines by 3 spaces to align.
 *
 * Ported from cc-my-pi `assistant-paragraphs.ts` DottedParagraph (MIT), taking
 * only the dotted presentation: math splitting, Thinking sections, and copy-safe
 * links are omitted (math passes through native Pi; thinking uses compact-thinking).
 *
 * Sits outside compact-mode wrapping AssistantMessageComponent.updateContent:
 * after native child rebuild, replaces non-italic Markdown text blocks with
 * DottedParagraph. Reverts when mode=off; compact summary lines are not Markdown
 * children and are unaffected.
 */
import { AssistantMessageComponent } from "@earendil-works/pi-coding-agent";
import { Markdown, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { getAssistantMessagePrototype } from "../compat/pi-internals.ts";
import { config } from "../config/config.ts";
import { hasVisibleText, stripAnsi } from "../utils/ansi-text.ts";
import { walkComponentTree } from "../utils/component-tree.ts";
import {
	ASSISTANT_DOTTED_PATCH,
	PATCH_NAME_KEY,
	PROTOTYPE_ORIGINAL_KEY,
	patchRegistry,
} from "../utils/patch-keys.ts";

type MarkdownThemeLike = ConstructorParameters<typeof Markdown>[3];
type MarkdownTransformOption = NonNullable<ConstructorParameters<typeof Markdown>[5]>["transform"];

/** Dot prefix occupies 3 visible columns; continuation indentation aligns with it. */
export const DOTTED_PREFIX = " ● ";
export const DOTTED_INDENT = "   ";

/** Normalize list bullets to `-`: keep theme coloring and swap only the first visible marker glyph. */
function dashListBullet(marker: string, fallback?: (marker: string) => string): string {
	try {
		const rendered = fallback ? fallback(marker) : marker;
		return rendered.replace(/^((?:\x1b\[[0-9;]*m|\s)*)[-*+]/u, "$1-");
	} catch {
		return marker.replace(/^[*+]/, "-");
	}
}

/** Strip ANSI and inspect the first visible char to detect code-block box chrome (rounded borders from code-block.ts). */
function firstVisibleChar(line: string): string {
	const plain = stripAnsi(line).trimStart();
	return plain.charAt(0);
}

function isBoxTopLine(line: string): boolean {
	return firstVisibleChar(line) === "╭";
}

function isBoxChromeLine(line: string): boolean {
	const char = firstVisibleChar(line);
	return char === "╭" || char === "│" || char === "╰";
}

export class DottedParagraph {
	private readonly sourceText: string;
	private readonly sourceTheme: MarkdownThemeLike;
	private readonly sourceTransform?: MarkdownTransformOption;
	private readonly inner: InstanceType<typeof Markdown>;
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(text: string, markdownTheme: MarkdownThemeLike, transform?: MarkdownTransformOption) {
		this.sourceText = text;
		this.sourceTheme = markdownTheme;
		this.sourceTransform = transform;
		const listBullet = markdownTheme?.listBullet;
		const theme = markdownTheme
			? { ...markdownTheme, listBullet: (marker: string) => dashListBullet(marker, listBullet) }
			: markdownTheme;
		this.inner = new Markdown(text, 0, 0, theme, undefined, transform ? { transform } : undefined);
	}

	/**
	 * Identical inputs produce identical output: callers reuse the instance + invalidate
	 * to skip rebuilding Markdown (same semantics as cc-my-pi).
	 */
	matches(
		text: string,
		markdownTheme: MarkdownThemeLike,
		transform?: MarkdownTransformOption,
	): boolean {
		return (
			this.sourceText === text &&
			this.sourceTheme === markdownTheme &&
			this.sourceTransform === transform
		);
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
		this.inner.invalidate?.();
	}

	/** Restore to a native Markdown child (used when mode=off). */
	toMarkdown(): InstanceType<typeof Markdown> {
		return new Markdown(
			this.sourceText,
			0,
			0,
			this.sourceTheme,
			undefined,
			this.sourceTransform ? { transform: this.sourceTransform } : undefined,
		);
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
		const safeWidth = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
		if (safeWidth <= DOTTED_PREFIX.length) {
			this.cachedWidth = width;
			this.cachedLines = [truncateToWidth(DOTTED_PREFIX.trim(), safeWidth)];
			return this.cachedLines;
		}
		const contentWidth = safeWidth - DOTTED_PREFIX.length;
		const lines = this.inner.render(contentWidth);
		// Pure code paragraph: first meaningful line is box top `╭`, place dot there;
		// otherwise place dot on the first non-chrome text line, leaving code boxes un-dotted.
		const firstMeaningful = lines.find((line) => hasVisibleText(line));
		const isPureCodeBlock = !!firstMeaningful && isBoxTopLine(firstMeaningful);
		let dotPlaced = false;
		const rendered = lines.map((line) => {
			if (!hasVisibleText(line)) return `${DOTTED_INDENT}${line}`;
			if (isPureCodeBlock && isBoxTopLine(line) && !dotPlaced) {
				dotPlaced = true;
				return `${DOTTED_PREFIX}${line}`;
			}
			if (isBoxChromeLine(line)) return `${DOTTED_INDENT}${line}`;
			if (!dotPlaced) {
				dotPlaced = true;
				return `${DOTTED_PREFIX}${line}`;
			}
			return `${DOTTED_INDENT}${line}`;
		});
		const output = rendered.map((line) =>
			visibleWidth(line) > safeWidth ? truncateToWidth(line, safeWidth, "", false) : line,
		);
		this.cachedWidth = width;
		this.cachedLines = output;
		return output;
	}
}

export function isDottedParagraph(value: any): value is DottedParagraph {
	return value instanceof DottedParagraph;
}

/**
 * Markdown text-block check: pi-coding-agent bundles its own pi-tui copy, so its
 * Markdown class differs from the top-level import and `instanceof` is always false.
 * Fall back to constructor name to support dual instances; Text/Spacer have different names.
 */
function isMarkdownTextBlock(child: any): boolean {
	if (!child || typeof child !== "object") return false;
	if (child instanceof Markdown) return true;
	try {
		return child.constructor?.name === "Markdown";
	} catch {
		return false;
	}
}

/** Bidirectional sync between Markdown text blocks and DottedParagraph within a component (by current mode). */
function resyncAssistantComponent(component: any): void {
	const container = component?.contentContainer;
	if (!container || !Array.isArray(container.children)) return;
	const hostTheme = component?.markdownTheme;
	if (config.mode === "off") {
		for (let i = 0; i < container.children.length; i++) {
			const child = container.children[i];
			if (isDottedParagraph(child)) {
				try {
					container.children[i] = child.toMarkdown();
				} catch {
					// Keep dotted lines on revert failure; retry on next render.
				}
			}
		}
		return;
	}
	if (!hostTheme) return;
	for (let i = container.children.length - 1; i >= 0; i--) {
		const child = container.children[i];
		if (isDottedParagraph(child)) {
			child.invalidate();
			continue;
		}
		if (!isMarkdownTextBlock(child)) continue;
		const text = (child as any).text;
		if (typeof text !== "string" || !text) continue;
		// Italic Markdown = thinking block: keep native Pi, do not dot.
		if ((child as any).defaultTextStyle?.italic) continue;
		const transform = (child as any).options?.transform;
		// Prefer component-level theme, falling back to child's own theme (Pi version differences).
		const mdTheme = hostTheme ?? (child as any).theme;
		if (!mdTheme) continue;
		try {
			container.children[i] = new DottedParagraph(text, mdTheme, transform);
		} catch {
			// Keep native child on construction failure.
		}
	}
}

/**
 * Wrap outside compact-mode: run downstream updateContent (compact/native) first,
 * then replace text Markdown children with dotted paragraphs. Compact summary lines
 * are not Markdown, and italic thinking blocks are skipped.
 */
export function installDottedParagraphs(): () => void {
	const previous = patchRegistry.get<{ dispose: () => void }>(ASSISTANT_DOTTED_PATCH);
	if (previous) previous.dispose();
	const prototype = getAssistantMessagePrototype();
	if (!prototype) return () => {};
	const downstream = prototype.updateContent;
	const patch: { active: boolean; dispose: () => void } = {
		active: true,
		dispose: () => {},
	};
	const installed = function (this: any, message: any, isStreaming?: boolean) {
		const result = downstream.call(this, message, isStreaming);
		if (patch.active) {
			try {
				resyncAssistantComponent(this);
			} catch {
				// Keep downstream render result on sync failure.
			}
		}
		return result;
	};
	prototype.updateContent = installed;
	// compact-thinking shutdown reaches original via this key: forward downstream's marker
	// (original if compact is present) or downstream itself, avoiding stopping on this wrapper.
	(installed as any)[PROTOTYPE_ORIGINAL_KEY] =
		(downstream as any)?.[PROTOTYPE_ORIGINAL_KEY] ?? downstream;
	(installed as any)[PATCH_NAME_KEY] = "dotted";
	patch.dispose = () => {
		patch.active = false;
		if (prototype.updateContent === installed) prototype.updateContent = downstream;
		patchRegistry.dispose(ASSISTANT_DOTTED_PATCH, patch);
	};
	patchRegistry.install(ASSISTANT_DOTTED_PATCH, patch);
	return patch.dispose;
}

/** Re-sync mounted transcript components for the current mode (/ccstyle on|off toggle). */
export function refreshDottedParagraphs(root: any): void {
	walkComponentTree(root, (value: any) => {
		if (value instanceof AssistantMessageComponent) {
			try {
				resyncAssistantComponent(value);
			} catch {
				// Do not let one component's failure block the rest of the tree.
			}
			value.invalidate?.();
			return false;
		}
		return true;
	});
}
