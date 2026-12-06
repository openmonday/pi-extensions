/**
 * Compact live tail-row and status-line components.
 *
 * Extracted from mode.ts: summary line, abort/error/length status line,
 * and live slot indentation. Hover state is passed in by callers; this module
 * holds no round state.
 */
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { imageBlockRows } from "../../utils/ansi-text.ts";
import { themeOf } from "./card.ts";
import {
	animateCompactThinkingText,
	type CompactThinkingQuery,
	styleCompactThinkingText,
} from "./summary.ts";
import { showMoreHintText } from "../tool/names.ts";

export function compactAssistantLineComponent(
	component: any,
	/** Static string or recomputed per render (Running duration ticks upward). */
	summary: string | (() => string),
	query?: CompactThinkingQuery,
	options: {
		hint?: boolean;
		leadingBlank?: boolean;
		pad?: number;
		isHovered?: () => boolean;
	} = {},
): any {
	const self = component as any;
	let paint:
		| {
				width: number;
				theme: unknown;
				resolved: string;
				hover: boolean;
				hint: boolean;
				pad: number;
				frame: number;
				leadingBlank: boolean;
				lines: string[];
		  }
		| undefined;
	return {
		render(width: number): string[] {
			const theme = themeOf();
			const pad = Math.max(0, options.pad ?? (Number(self.outputPad) || 0));
			const available = Math.max(0, width - pad);
			const hint = options.hint !== false;
			const hintText = hint ? ` · ${showMoreHintText()}` : "";
			const summaryWidth = Math.max(0, available - visibleWidth(hintText));
			const resolved = typeof summary === "function" ? summary() : summary;
			const runningActive = resolved.startsWith("Running...");
			const hover = options.isHovered?.() ?? false;
			const frame = runningActive ? (query?.getThinkingAnimationFrame?.() ?? 0) : 0;
			const leadingBlank = options.leadingBlank !== false;
			if (
				paint &&
				paint.width === width &&
				paint.theme === theme &&
				paint.resolved === resolved &&
				paint.hover === hover &&
				paint.hint === hint &&
				paint.pad === pad &&
				paint.frame === frame &&
				paint.leadingBlank === leadingBlank
			) {
				return paint.lines;
			}
			const plainText = truncateToWidth(resolved, summaryWidth, "…");
			const plain = (value: string) => theme.fg("dim", value);
			let text = plain(plainText);
			if (runningActive || plainText.startsWith("Ran for ")) {
				const separator = plainText.indexOf(", ");
				const heading = separator < 0 ? plainText : plainText.slice(0, separator);
				const tools = separator < 0 ? "" : plainText.slice(separator);
				if (runningActive) {
					const durationSeparator = heading.indexOf(" · ");
					const label = durationSeparator < 0 ? heading : heading.slice(0, durationSeparator);
					const duration = durationSeparator < 0 ? "" : heading.slice(durationSeparator);
					text = `${animateCompactThinkingText(label, theme, query?.getThinkingAnimationFrame?.() ?? 0)}${styleCompactThinkingText(duration, theme)}${plain(tools)}`;
				} else {
					text = `${styleCompactThinkingText(heading, theme)}${plain(tools)}`;
				}
			}
			// Keep separator dot dim; hover highlights only clickable text.
			const hintPart = hint
				? `${theme.fg("dim", " · ")}${theme.fg(hover ? "text" : "dim", showMoreHintText())}`
				: "";
			const line = `${text}${hintPart}`;
			const rendered = `${" ".repeat(pad)}${truncateToWidth(line, available, "")}`;
			const lines = leadingBlank ? ["", rendered] : [rendered];
			paint = {
				width,
				theme,
				resolved,
				hover,
				hint,
				pad,
				frame,
				leadingBlank,
				lines,
			};
			return lines;
		},
		invalidate() {
			paint = undefined;
		},
	};
}

export function compactStopStatusLine(
	status: { text: string; kind: string } | string,
	pad = 0,
): any {
	return {
		render(width: number): string[] {
			const theme = themeOf();
			const prefix = " ".repeat(Math.max(0, pad));
			const text = typeof status === "string" ? status : status.text;
			const kind = typeof status === "string" ? "error" : status.kind;
			// Aborted = dim / error = error / length = warning + /compact hint.
			const color = kind === "aborted" ? "dim" : kind === "length" ? "warning" : "error";
			const hint = kind === "length" ? theme.fg("dim", " • run /compact to compress") : "";
			const line = `${prefix}${theme.fg(color, text)}${hint}`;
			return ["", truncateToWidth(line, width, "")];
		},
		invalidate() {},
	};
}

/** Live slot card: indented by pad; leading `⎿` is added by the card's own live layout with unchanged row count. */
export function compactLiveSlot(card: any, pad = 0): any {
	const innerOf = (width: number) => Math.max(0, width - Math.max(0, pad));
	return {
		render(width: number): string[] {
			const indent = " ".repeat(Math.max(0, pad));
			const lines = card.render(innerOf(width));
			const images = imageBlockRows(lines);
			// Image filler rows must stay zero-width; adding indent spaces breaks pi-tui image detection.
			return lines.map((line: string, index: number) =>
				images.get(index) === "filler" ? "" : `${indent}${line}`,
			);
		},
		childAtRow(localRow: number, width: number) {
			return card.childAtRow?.(localRow, innerOf(width)) ?? null;
		},
		invalidate() {
			card.invalidate();
		},
	};
}

export function appendStopStatus(
	component: any,
	status: { text: string; kind: string } | string | undefined,
): void {
	if (!status || !component?.contentContainer?.addChild) return;
	component.contentContainer.addChild(
		compactStopStatusLine(status, Number(component.outputPad) || 0),
	);
}
