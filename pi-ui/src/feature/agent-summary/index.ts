/**
 * Agent turn summary display: writes tool stats for the run into a session entry
 * on `agent_settled`, rendered by the entry renderer as a quote line
 * `│ Ran 1 command, edited 1 file · 15s · done 6:51 PM`.
 *
 * Stats reuse ./core.ts (bash|powershell/read/edit(incl. write)/other).
 * `appendEntry` does not enter the LLM context; it only renders in the chat area.
 *
 * Avoid Markdown rendering: pi's Markdown component strips terminal sequences from
 * input, so semantic colors on numbers must be assembled directly by the component.
 * Vertical bar uses `mdQuoteBorder`, text uses `mdQuote` + italic, numbers use `success`/`error`.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatDuration } from "../../utils/format.ts";
import {
	type AgentSummaryData,
	bindAgentSummary,
	type SummarySegment,
	summarySegments,
	summaryTail,
} from "./core.ts";

export const AGENT_SUMMARY_ENTRY_TYPE = "agent-summary";

type SummaryTheme = {
	fg(color: string, text: string): string;
	italic(text: string): string;
	getFgAnsi(color: string): string;
};

/** Extract the SGR prefix emitted before text by a style fn; re-applied after inline resets. */
function stylePrefix(style: (text: string) => string): string {
	const sentinel = "\u0000";
	const styled = style(sentinel);
	const index = styled.indexOf(sentinel);
	return index >= 0 ? styled.slice(0, index) : "";
}

/** Color only the first number in a segment; return segments without numbers as-is. */
function paintNumber(segment: SummarySegment, theme: SummaryTheme): string {
	const match = /(\d+)/.exec(segment.text);
	if (!match) return segment.text;
	const ansi = theme.getFgAnsi(segment.tone === "failed" ? "error" : "success");
	if (!ansi) return segment.text;
	const start = match.index;
	return `${segment.text.slice(0, start)}${ansi}${match[1]}\x1b[0m${segment.text.slice(start + match[1].length)}`;
}

/** Summary line: Claude Code style `✻ Worked for 12s` or tool-count summary with success/error number coloring. */
class AgentSummaryLine {
	private readonly body: string;
	private readonly prefix: string;

	constructor(segments: readonly SummarySegment[], tail: string, theme: SummaryTheme, durationMs = 0) {
		this.prefix = theme.fg("accent", "✻");
		const quoteStyle = (text: string) => theme.italic(theme.fg("mdQuote", text));
		const text =
			segments.length > 0
				? (() => {
						const counts = segments.map((segment) => paintNumber(segment, theme)).join(", ");
						return tail ? `${counts} · ${tail}` : counts;
					})()
				: `Worked for ${formatDuration(durationMs) || "1s"}`;
		const styleHead = stylePrefix(quoteStyle);
		this.body = quoteStyle(styleHead ? text.replace(/\x1b\[0m/g, `\x1b[0m${styleHead}`) : text);
	}

	invalidate(): void {}

	render(width: number): string[] {
		const contentWidth = Math.max(1, width - 4);
		return wrapTextWithAnsi(this.body, contentWidth).map((line, index) =>
			index === 0 ? ` ${this.prefix} ${line}` : `   ${line}`,
		);
	}
}

export default function (pi: ExtensionAPI): void {
	pi.registerEntryRenderer(AGENT_SUMMARY_ENTRY_TYPE, (entry, _options, theme) => {
		const data = entry.data as Partial<AgentSummaryData>;
		const segments = summarySegments(data as AgentSummaryData);
		const durationMs = typeof data.durationMs === "number" ? data.durationMs : 0;
		const totalTools =
			(data.commands ?? 0) + (data.reads ?? 0) + (data.edits ?? 0) + (data.others ?? 0);
		if (segments.length === 0 && durationMs < 1_000) return undefined;
		return new AgentSummaryLine(
			totalTools >= 2 ? segments : [],
			summaryTail(data as AgentSummaryData),
			theme as unknown as SummaryTheme,
			durationMs,
		);
	});

	bindAgentSummary(pi, (data) => {
		pi.appendEntry(AGENT_SUMMARY_ENTRY_TYPE, data);
	});
}
