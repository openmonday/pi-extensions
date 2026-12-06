/**
 * Result rendering for `ask_user_question`.
 *
 * This tool comes from a third-party extension without its own renderer; generic
 * rendering collapses the result to "N lines returned", requiring expansion to
 * see what the user chose (and only showing an English block meant for the model).
 * The selections live in `result.details.answers`, which we render directly here.
 *
 * Collapsed view formats as a tree (same connectors as codemode sub-calls,
 * with indentation aligned to this tool's title checkmark):
 *   ├ Question 1 -> Answer 1
 *   └ Question 2 (multi-select) -> Answer 2, Answer 2
 * The title line appends (+N) for the question count. Expanded view lists
 * each entry by Question / Selected / Notes.
 */
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { stripAnsi } from "../../utils/ansi-text.ts";
import { oneLine } from "../../utils/format.ts";
import { showMoreHintText } from "./names.ts";
import { headTruncateToWidth, toolViewportWidth } from "./result.ts";

export const ASK_USER_QUESTION_TOOL_NAME = "ask_user_question";
/** Tools rendered with the Q&A tree: the third-party tool and local pi-ask's `ask_user`. */
export const ASK_USER_TOOL_NAMES: ReadonlySet<string> = new Set([ASK_USER_QUESTION_TOOL_NAME, "ask_user"]);
export function isAskUserTool(name: unknown): boolean {
	return typeof name === "string" && ASK_USER_TOOL_NAMES.has(name);
}

/** Collapsed body indent: 1 space so ├/└ aligns directly beneath the title checkmark (" ✓"). */
const INDENT = " ";
/** Placeholder when unselected, cancelled, or empty answer. */
const NO_ANSWER = "(no answer)";

export type AskUserAnswer = {
	questionIndex?: unknown;
	question?: unknown;
	kind?: unknown;
	answer?: unknown;
	selected?: unknown;
	notes?: unknown;
};

function text(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

export function askUserAnswers(result: any): AskUserAnswer[] {
	const details = result?.details;
	const answers = details?.answers;
	if (!Array.isArray(answers)) return [];
	return Array.isArray(details.questions) ? answers.map((a, i) => fromPiAsk(details.questions[i], a, i)) : answers;
}

/**
 * pi-ask stores `questions[]` beside `answers[]` where answers are option indexes
 * (`{ selected: number[], other? }`); map that onto the shared answer shape.
 */
function fromPiAsk(question: any, answer: any, index: number): AskUserAnswer {
	if (!Array.isArray(answer?.selected) || !answer.selected.every((n: unknown) => typeof n === "number")) {
		return answer;
	}
	const options: any[] = Array.isArray(question?.options) ? question.options : [];
	const labels = answer.selected.map((n: number) => text(options[n]?.label)).filter(Boolean);
	if (text(answer.other)) labels.push(text(answer.other));
	return {
		questionIndex: index,
		question: text(question?.question) || text(question?.title),
		kind: question?.multiSelect ? "multi" : "single",
		answer: labels.join(", "),
		selected: labels,
	};
}

/** Sort by questionIndex; entries missing an index sort last, preserving original order. */
function orderedAnswers(result: any): AskUserAnswer[] {
	return askUserAnswers(result)
		.map((answer, index) => ({ answer, index }))
		.sort((left, right) => {
			const leftIndex = Number(left.answer.questionIndex);
			const rightIndex = Number(right.answer.questionIndex);
			const leftMissing = !Number.isFinite(leftIndex);
			const rightMissing = !Number.isFinite(rightIndex);
			if (leftMissing || rightMissing) {
				if (leftMissing !== rightMissing) return leftMissing ? 1 : -1;
				return left.index - right.index;
			}
			return leftIndex - rightIndex;
		})
		.map((entry) => entry.answer);
}

/** Answer text for one question: all labels for multi-select, `answer` otherwise; falls back to placeholder. */
export function askUserAnswerText(answer: AskUserAnswer): string {
	if (answer?.kind === "multi") {
		const selected = Array.isArray(answer.selected)
			? answer.selected.map(text).filter(Boolean)
			: [];
		return selected.length > 0 ? selected.join(", ") : NO_ANSWER;
	}
	return text(answer?.answer) || NO_ANSWER;
}

/**
 * Question count appended to the title line. Before the result arrives, count from
 * args so the title stays tool-name-only during execution instead of flashing the first question.
 */
export function askUserQuestionCount(result: any, args?: any): number | undefined {
	const answered = askUserAnswers(result).length;
	if (answered > 0) return answered;
	const questions = Array.isArray(args?.questions) ? args.questions.length : 0;
	return questions > 0 ? questions : undefined;
}

function answerRows(result: any): { question: string; answer: string }[] {
	return orderedAnswers(result).map((answer) => ({
		question: text(answer?.question) || "Question",
		answer: askUserAnswerText(answer),
	}));
}

/**
 * Collapsed Q&A tree. Question rows use ├, the final row uses └ for the summary,
 * and the expand hint is attached only to the closing row (matching codemode sub-calls).
 * Falls back to a single summary line when there are no answers (cancelled / validation failed).
 */
export function askUserCollapsedLines(options: {
	result: any;
	theme: any;
	isError: boolean;
	width: number;
	hovered?: boolean;
}): string[] {
	const { result, theme, isError } = options;
	const fg = theme.fg.bind(theme);
	const rowWidth = toolViewportWidth(options.width);
	const rows = answerRows(result);
	if (rows.length === 0) {
		const label = result?.details?.cancelled === true ? "Declined" : "Done";
		return [truncateToWidth(`${INDENT}${fg(isError ? "error" : "muted", label)}`, rowWidth, "")];
	}
	const lines = rows.map((row) => {
		const prefix = `${INDENT}${fg("dim", "├")} `;
		const separator = fg("dim", " -> ");
		const fixed = visibleWidth(prefix) + visibleWidth(separator);
		const share = Math.max(1, Math.floor((rowWidth - fixed) / 2));
		// Questions are labels, one contrast step down; keep bright colors for title and answers.
		const question = fg("muted", headTruncateToWidth(row.question, share));
		const answerWidth = Math.max(1, rowWidth - fixed - visibleWidth(question));
		const answer = fg(isError ? "error" : "success", headTruncateToWidth(row.answer, answerWidth));
		return truncateToWidth(`${prefix}${question}${separator}${answer}`, rowWidth, "");
	});
	// Keep the dot dim; hover only highlights the clickable text.
	const prefix = `${INDENT}${fg("dim", "└")} `;
	const hint = ` ${fg("dim", "·")} ${fg(options.hovered ? "text" : "dim", showMoreHintText())}`;
	const bodyWidth = Math.max(1, rowWidth - visibleWidth(prefix) - visibleWidth(hint));
	const summary = headTruncateToWidth(`${rows.length} answered`, bodyWidth);
	lines.push(
		truncateToWidth(`${prefix}${fg(isError ? "error" : "muted", summary)}${hint}`, rowWidth, ""),
	);
	return lines;
}

/** Expanded body: one block per question, selection on the next line, followed by per-question and global notes. */
export function askUserExpandedBody(result: any): string {
	const parts = orderedAnswers(result).map((answer) => {
		const lines = [text(answer?.question) || "Question", `  ${askUserAnswerText(answer)}`];
		const notes = text(answer?.notes);
		if (notes) lines.push(`  notes: ${oneLine(notes, 4_000)}`);
		return lines.join("\n");
	});
	const globalNote = text(result?.details?.globalNote);
	if (globalNote) parts.push(`Note: ${oneLine(globalNote, 4_000)}`);
	if (parts.length === 0 && result?.details?.cancelled === true) return "Declined";
	return parts.join("\n\n");
}

/**
 * Collapsed result component. Only the final row is an expand trigger; rows are
 * cheap so it does not cache locally (settled cards have full-row paint caching).
 * Hover state is read inside render().
 */
export function createAskUserResultComponent(options: {
	result: any;
	theme: any;
	isError: boolean;
	isHovered?: () => boolean;
}): any {
	const { result, theme, isError } = options;
	return {
		render(width: number): string[] {
			return askUserCollapsedLines({
				result,
				theme,
				isError,
				width,
				hovered: options.isHovered?.() ?? false,
			});
		},
		invalidate(): void {},
		isCollapsedHintLine(plainLine: string): boolean {
			return /(click to show more|to show more)\s*$/.test(stripAnsi(plainLine));
		},
	};
}
