import { visibleWidth } from "@earendil-works/pi-tui";

/** Redaction placeholder: stripped before extracting summaries. */
export const THINKING_REDACTED_RE = /\[REDACTED\]/g;
/** pi-tui's `truncateToWidth` appends a reset; summary strings do not need ANSI codes. */
const THINKING_ANSI_RE = /\u001b\[[0-9;]*m/g;

const THINKING_SUMMARY_MIN_WIDTH = 8;
const THINKING_SUMMARY_MAX_WIDTH = 96;
/** Fallback chunk split width when there are no blank lines or sentence-ending newlines (CJK counts as 2 cols). */
const THINKING_CHUNK_MAX_WIDTH = 500;
/** Close the current chunk if no new thinking token arrives within this idle duration. */
export const THINKING_CHUNK_IDLE_MS = 2_000;

function stripThinkingAnsi(text: string): string {
	return text.replace(THINKING_ANSI_RE, "");
}

function cleanThinkingSummaryLine(line: string): string {
	return stripThinkingAnsi(line)
		.replace(THINKING_REDACTED_RE, "")
		.replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/u, "")
		.replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
}

function splitThinkingSummarySentences(cleaned: string): string[] {
	const placeholders = new Map<string, string>();
	let protectedText = cleaned.replace(
		/\b(?:e\.g|i\.e|etc|vs|dr|mr|mrs|ms|st|no|fig|approx|inc|ltd)\./gi,
		(match) => {
			const key = `__THINKING_ABBR_${placeholders.size}__`;
			placeholders.set(key, match);
			return key;
		},
	);
	protectedText = protectedText.replace(/\b\d+(?:\.\d+)+\b/g, (match) => {
		const key = `__THINKING_NUM_${placeholders.size}__`;
		placeholders.set(key, match);
		return key;
	});
	const sentences = protectedText.match(/[^.!?\u3002\uff01\uff1f]+[.!?\u3002\uff01\uff1f]?/gu) ?? [protectedText];
	return sentences.map((sentence) => {
		let restored = sentence.trim();
		for (const [key, value] of placeholders) restored = restored.replaceAll(key, value);
		return restored;
	});
}

/** Extract readable short sentences from raw thinking text to summarize completed chunks. */
export function extractThinkingSummaryCandidates(text: string): string[] {
	if (!text) return [];
	const candidates: string[] = [];
	const seen = new Set<string>();
	let inFence = false;
	for (const rawLine of text.replace(/\r\n?/g, "\n").split("\n")) {
		const trimmed = rawLine.trim();
		if (/^```/.test(trimmed)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;
		const cleaned = cleanThinkingSummaryLine(trimmed);
		if (!cleaned) continue;
		for (const sentence of splitThinkingSummarySentences(cleaned)) {
			const candidate = sentence.trim();
			if (!candidate) continue;
			if (/^[,;:\uff0c\uff1b\uff1a\u3001)\]\u3011}"“'‘]/u.test(candidate)) continue;
			if (visibleWidth(candidate) < THINKING_SUMMARY_MIN_WIDTH) continue;
			if (!/[\p{L}\p{N}]/u.test(candidate)) continue;
			if (/^(?:\.{3,}|…+)$/u.test(candidate)) continue;
			const key = candidate.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			candidates.push(candidate);
		}
	}
	return candidates;
}

/** Single-line provider heading parser; also reused by incremental streaming scan. */
export function parseProviderThinkingTitleLine(line: string): string | undefined {
	const match = /^\*\*([^*\n]{1,120})\*\*[ \t]*$/.exec(line.trim());
	if (!match) return undefined;
	const cleaned = cleanThinkingSummaryLine(match[1] ?? "");
	return cleaned ? truncateThinkingSummary(cleaned) : undefined;
}

/**
 * Codex/OpenCode reasoning summaries are usually `"**Section title**\n\nbody"`.
 * When provider titles exist, prefer them as summaries over local sentence extraction.
 */
export function extractProviderThinkingTitles(text: string): string[] {
	if (!text) return [];
	const titles: string[] = [];
	const seen = new Set<string>();
	let inFence = false;
	for (const rawLine of text.replace(/\r\n?/g, "\n").split("\n")) {
		const line = rawLine.trim();
		if (/^```/.test(line)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;
		const title = parseProviderThinkingTitleLine(line);
		if (!title) continue;
		const key = title.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		titles.push(title);
	}
	return titles;
}

/** Convert a visible-width cap into a string index so CJK characters aren't over-sliced by code units. */
function indexForVisibleWidth(text: string, maxWidth: number): number {
	let width = 0;
	let index = 0;
	for (const char of text) {
		const charWidth = visibleWidth(char);
		if (width + charWidth > maxWidth) break;
		width += charWidth;
		index += char.length;
	}
	return index;
}

/**
 * Summary truncation: prefer breaking at spaces/punctuation to avoid half-words like `... (e…`;
 * pi-tui's `truncateToWidth` appends an ANSI reset, which summaries do not need.
 */
function truncateThinkingSummary(text: string, maxWidth = THINKING_SUMMARY_MAX_WIDTH): string {
	const plain = stripThinkingAnsi(text).trim();
	if (visibleWidth(plain) <= maxWidth) return plain;
	const limit = indexForVisibleWidth(plain, Math.max(1, maxWidth - 1));
	const window = plain.slice(0, limit);
	let cut = -1;
	for (const match of window.matchAll(/[\s,\uff0c;\uff1b:\uff1a\u3001.!?\u3002\uff01\uff1f)\uff09\]\u3011]/gu)) {
		const index = (match.index ?? -1) + 1;
		if (index > 0) cut = index;
	}
	if (cut < Math.floor(limit * 0.55)) cut = limit;
	const clipped = window
		.slice(0, cut)
		.trimEnd()
		.replace(/[.,\uff0c;\uff1b:\uff1a\u3001\-—]+$/u, "")
		.replace(/(?:…|\.{3,})$/u, "")
		.replace(
			/\b(?:of|and|to|the|a|an|in|for|with|on|by|as|at|from|into|or|but|that|which)\s*$/iu,
			"",
		)
		.trimEnd();
	return `${clipped || window.trimEnd()}…`;
}

function lastSentenceBoundary(text: string, maxWidth: number): number {
	const limit = indexForVisibleWidth(text, maxWidth);
	const window = text.slice(0, limit);
	let last = -1;
	for (const match of window.matchAll(/[.!?\u3002\uff01\uff1f](?=\s|$)/gu)) {
		last = (match.index ?? -1) + 1;
	}
	return last > 0 ? last : limit;
}

/**
 * Split completed thinking chunks out of the streaming buffer.
 * Uses section granularity matching mature implementations (Codex / pi-thinking-steps):
 * close immediately on blank lines or "sentence end + newline"; fall back to 500 display columns
 * when no boundary appears; `forceClose` is used on finish and idle timeout. Mid-line periods do not split
 * so we don't emit one summary per sentence.
 */
export function splitThinkingChunkBuffer(
	input: string,
	forceClose = false,
): { closed: string[]; rest: string } {
	let rest = input.replace(/\r\n?/g, "\n").replace(/^\s+/, "");
	const closed: string[] = [];
	while (rest.trim()) {
		const boundary = /\n[ \t]*\n|[.!?\u3002\uff01\uff1f][ \t]*\n/.exec(rest);
		if (boundary) {
			const blankLine = boundary[0].startsWith("\n");
			const end = boundary.index + (blankLine ? 0 : 1);
			const chunk = rest.slice(0, end).trim();
			if (chunk) closed.push(chunk);
			rest = rest.slice(boundary.index + boundary[0].length).replace(/^\s+/, "");
			continue;
		}
		if (visibleWidth(rest) >= THINKING_CHUNK_MAX_WIDTH) {
			const cut = lastSentenceBoundary(rest, THINKING_CHUNK_MAX_WIDTH);
			const chunk = rest.slice(0, cut).trim();
			if (chunk) closed.push(chunk);
			rest = rest.slice(cut).replace(/^\s+/, "");
			continue;
		}
		break;
	}
	if (forceClose && rest.trim()) {
		closed.push(rest.trim());
		rest = "";
	}
	return { closed, rest };
}

const THINKING_SUMMARY_FILLER_PATTERNS: RegExp[] = [
	/^(?:okay|ok|so|now|well|first|next|then|finally|lastly|alright)[,:\s-]+/i,
	/^(?:the next step is to|next step is to|after that|afterwards|at this point|in addition|additionally)\s+/i,
	/^(?:the user (?:wants|is asking|asked)(?: me)? to|user wants me to)\s+/i,
	/^(?:i|we)\s+(?:need|have|want|should|will|can|must|am going|are going)\s+(?:to\s+)?/i,
	/^(?:i'm|we're)\s+going to\s+/i,
	/^(?:i'll|we'll)\s+(?:to\s+)?/i,
	/^(?:let me|let's)\s+/i,
	/^(?:\u597d\u7684?|\u90a3\u4e48|\u73b0\u5728|\u63a5\u4e0b\u6765|\u7136\u540e|\u4e4b\u540e|\u9996\u5148|\u5176\u6b21|\u53e6\u5916|\u540c\u65f6|\u4e0b\u4e00\u6b65|\u55ef)[\uff0c,\uff1a:\s]*/u,
	/^(?:\u6211\u4eec|\u6211)(?:\u9700\u8981|\u5e94\u8be5|\u8981|\u5f97|\u4f1a|\u53ef\u4ee5|\u51c6\u5907|\u5148|\u6b63\u5728|\u60f3)\s*/u,
	/^(?:\u8ba9\u6211\u4eec|\u8ba9\u6211)\s*/u,
];

function stripThinkingSummaryFiller(text: string): string {
	let out = text.trim();
	for (const pattern of THINKING_SUMMARY_FILLER_PATTERNS) {
		out = out.replace(pattern, "").trim();
	}
	return out.replace(/^[,\uff0c;\uff1b:\uff1a\s]+/u, "").trim();
}

/** Action compression from pi-thinking-steps: normalize `"Checking X"` into `"Check X"`. */
const THINKING_GERUND_ACTIONS: Record<string, string> = {
	inspecting: "Inspect",
	checking: "Check",
	verifying: "Verify",
	adding: "Add",
	running: "Run",
	testing: "Test",
	fixing: "Fix",
	updating: "Update",
	reading: "Read",
	writing: "Write",
	implementing: "Implement",
	comparing: "Compare",
	ensuring: "Ensure",
	confirming: "Confirm",
	debugging: "Debug",
	building: "Build",
	creating: "Create",
	modifying: "Modify",
	opening: "Open",
	using: "Use",
	trying: "Try",
	searching: "Search",
	finding: "Find",
	reviewing: "Review",
	refactoring: "Refactor",
	removing: "Remove",
	tracing: "Trace",
	investigating: "Investigate",
	validating: "Validate",
	looking: "Look",
};

const THINKING_ACTION_START_RE =
	/^(?:inspect|check|verify|add|run|test|fix|update|read|write|implement|compare|ensure|confirm|debug|build|create|modify|open|use|try|search|find|review|refactor|remove|trace|investigate|validate|look)\b|^(?:\u68c0\u67e5|\u9a8c\u8bc1|\u6dfb\u52a0|\u8fd0\u884c|\u6d4b\u8bd5|\u4fee\u590d|\u66f4\u65b0|\u9605\u8bfb|\u5199\u5165|\u5b9e\u73b0|\u5bf9\u6bd4|\u786e\u8ba4|\u8c03\u8bd5|\u6784\u5efa|\u521b\u5efa|\u4fee\u6539|\u6253\u5f00|\u4f7f\u7528|\u5c1d\u8bd5|\u641c\u7d22|\u67e5\u627e|\u5ba1\u67e5|\u91cd\u6784|\u5220\u9664|\u8ffd\u8e2a|\u8c03\u67e5|\u67e5\u770b)/iu;
/** Only treat results/decisions as strong cues; `will`/`should`/`need to` are plans and no longer get boosted. */
const THINKING_RESULT_RE =
	/\b(?:failed|failure|error|passed|succeed(?:ed)?|successful|works?|fixed|bug|issue|decided|decision|found|resolved|blocked|cannot|unable)\b|(?:\u5931\u8d25|\u9519\u8bef|\u901a\u8fc7|\u6210\u529f|\u4fee\u590d|\u95ee\u9898|\u51b3\u5b9a|\u53d1\u73b0|\u89e3\u51b3|\u963b\u585e|\u65e0\u6cd5)/iu;
const THINKING_DECISION_RE =
	/\b(?:decided|decision|chose|choose|switched|replaced|confirmed|recommended|recommend)\b|(?:\u51b3\u5b9a|\u9009\u62e9|\u4fdd\u7559|\u4fdd\u6301|\u786e\u8ba4|\u63a8\u8350)/iu;
const THINKING_PLAN_KEEP_RE =
	/\b(?:keep|preserve)\s+(?:the\s+)?(?:current|existing|baseline|summary|summarizer|plan|behavior)\b/i;
const THINKING_PATH_RE =
	/(?:[\w./-]+\.(?!g\b|i\b|e\b)[a-z0-9]{2,8}\b|\b[a-zA-Z_][a-zA-Z0-9_]*(?:_[A-Za-z0-9]+|[A-Z][A-Za-z0-9]*)\([^)\n]*\))/u;
const THINKING_CONCRETE_RE =
	/(?:`[^`]+`|O\([^)]+\)|\b(?:npm|node|git|pnpm|yarn|bun|tsc|biome|api|tui|ui|render(?:er|ers|ing)?|cache|queues?|latency|memory|chunk|buffer|parser|component|stream|virtual(?:ized|ization)?|slo|p50|p95|gpu|sse|json|schema|token|deadline|batch|hash|diff|ids?)\b|\b\d+(?:\.\d+)?\s*(?:ms|s|kb|mb|gb|%|fps|hz)\b|(?:\u6e32\u67d3|\u7f13\u5b58|\u961f\u5217|\u5ef6\u8fdf|\u5185\u5b58|\u7ec4\u4ef6|\u4ee3\u7801|\u6587\u4ef6|\u8def\u5f84|\u51fd\u6570|\u63a5\u53e3|\u6570\u636e|\u6a21\u578b|\u6458\u8981|\u5206\u6bb5|\u6d41\u5f0f|\u5217\u8868|\u7ec8\u7aef|\u6d4b\u8bd5|\u6784\u5efa|\u9519\u8bef|\u5931\u8d25|\u6210\u529f|\u6027\u80fd|\u865a\u62df\u5316|\u80cc\u538b|\u4ee4\u724c|\u54c8\u5e0c|\u534f\u8bae|\u6846\u67b6))/iu;
const THINKING_DIRECT_ACTION_RE =
	/^(?:inspect|check|verify|add|run|test|fix|update|read|write|implement|compare|ensure|confirm|debug|build|create|modify|open|use|try|search|find|review|refactor|remove|trace|investigate|validate|gather|retrieve|list|archive|explore)\b|^(?:\u68c0\u67e5|\u9a8c\u8bc1|\u6dfb\u52a0|\u8fd0\u884c|\u6d4b\u8bd5|\u4fee\u590d|\u66f4\u65b0|\u9605\u8bfb|\u5199\u5165|\u5b9e\u73b0|\u5bf9\u6bd4|\u786e\u8ba4|\u8c03\u8bd5|\u6784\u5efa|\u521b\u5efa|\u4fee\u6539|\u6253\u5f00|\u4f7f\u7528|\u5c1d\u8bd5|\u641c\u7d22|\u67e5\u627e|\u5ba1\u67e5|\u91cd\u6784|\u5220\u9664|\u8ffd\u8e2a|\u8c03\u67e5|\u67e5\u770b)/iu;
const THINKING_VAGUE_START_RE =
	/^(?:look(?:ing)? at|think(?:ing)? about|consider(?:ing)?|wonder(?:ing)?|it seems|it looks|maybe|perhaps|\u770b\u8d77\u6765|\u4f3c\u4e4e|\u4e5f\u8bb8|\u8003\u8651)/iu;
/** Weak transition/connector openings: usually sentence fragments unless backed by a concrete object. */
const THINKING_WEAK_START_RE =
	/^(?:and|but|or|so|then|though|while|which|because|however|therefore|perhaps|maybe|possibly|probably|also|still|just|since|could|would|should)\b|^(?:\u4f46\u662f|\u4f46|\u4e0d\u8fc7|\u6240\u4ee5|\u7136\u540e|\u800c\u4e14|\u56e0\u6b64|\u53ef\u80fd|\u4e5f\u8bb8|\u53e6\u5916|\u540c\u65f6|\u8fd8\u6709|\u53ea\u662f|\u5982\u679c|\u56e0\u4e3a)/iu;
/**
 * Meta-discourse: describes the user/question/answer/format/next step/checks rather than task content.
 * Still allowed when paired with strong cues like paths, results, or decisions (e.g., "Plan to inspect src/a.ts").
 */
const THINKING_META_PLANNING_RE =
	/^(?:the user|user (?:asks|wants|is asking|asked)|they (?:wants?|asks?|asked|need|needs|have)|the prompt|prompt says|the question|question says|the task says|the request|the requirement|the instruction|the docs?\b|docs?\s+(?:mention|say)|the repo\b|the code\b|it (?:mentions|says|seems|looks|notes|may|might|could)|this (?:seems|is about|may|might|could|relates)|one nuance|that would|that's|i(?:'m| am)? (?:thinking|going|need|should|will|can|must|have)|i could|we can|let me|let's|maybe|perhaps|possibly|probably|need(?:s)?\b|answer|respond|reply|request|write|formulate|draft|craft|ensure|make sure|remember|note that|consider|think(?:ing)?\b|plan(?:ning)?\b|outline|structure|final answer|recommendation\b(?!\s*:)|summary\b|deliverable|requirements?|constraints?|prompt\b|analysis\b|(?:one|two|three|four|five|six|seven|eight|nine|ten)\s+points?\b|points?\s*\d+|step\s*\d+|sentence\s*\d*|output\b|format\b|language\b|chinese\b|english\b|use tools?|no tools?|just answer|pick \d+|keep (?:it|to|this|the (?:answer|response|format|summary|intro|conclusion|opening|closing))|emit|invoke|call|trigger|execute)\b/i;
const THINKING_META_PLANNING_CN_RE =
	/^(?:\u7528\u6237|\u95ee\u9898|\u9898\u5e72|\u8981\u6c42|\u76ee\u6807|\u4efb\u52a1|\u6211\u9700\u8981|\u6211\u4eec\u9700\u8981|\u9700\u8981|\u5e94\u8be5|\u8981(?:\u5148|\u7528|\u56de\u7b54|\u8f93\u51fa|\u786e\u4fdd|\u4fdd\u6301)?|\u5148|\u9996\u5148|\u5176\u6b21|\u7136\u540e|\u63a5\u4e0b\u6765|\u53e6\u5916|\u540c\u65f6|\u6700\u540e|\u56de\u7b54|\u7b54\u590d|\u8f93\u51fa|\u603b\u7ed3|\u6982\u62ec|\u63a8\u8350|\u5efa\u8bae|\u786e\u4fdd|\u6ce8\u610f|\u8bb0\u4f4f|\u8003\u8651|\u5206\u6790|\u8ba1\u5212|\u601d\u8def|\u4e09\u70b9|\u4e24\u70b9|\u6bcf\u70b9|\u5b57\u6570|\u683c\u5f0f|\u8bed\u8a00|\u4e2d\u6587|\u82f1\u6587|\u7528\u5de5\u5177|\u4e0d\u8981\u7528\u5de5\u5177|\u5b83\u63d0\u5230|\u6587\u6863|\u4ee3\u7801\u91cc|\u8bf4\u660e|\u63d0\u5230)/u;
const THINKING_META_JUDGMENT_RE =
	/\b(?:is fine|is it necessary|not necessary|do we need|should we|maybe not|probably not|here they ask)\b|(?:\u6709\u5fc5\u8981\u5417|\u6ca1\u5fc5\u8981|\u662f\u5426\u5fc5\u8981|\u8981\u4e0d\u8981)/iu;
const THINKING_OUTPUT_META_RE =
	/\b(?:opening|closing|intro(?:duction)?|preface|plain text|numbered|bullet|tone|wording|phrasing|sentences?|paragraph|brief|fine|over-length|overlength|too long|length limit|count (?:the )?(?:periods?|sentences?|words?)|periods? in each|exactly (?:one|two|three|four|five|\d+)|each (?:point|sentence)|keep (?:concise|detailed|brief|short|simple|focused))\b|(?:\u5f00\u5934|\u7ed3\u5c3e|\u524d\u8a00|\u7eaf\u6587\u672c|\u7f16\u53f7|\u8bed\u6c14|\u63aa\u8f9e|\u53e5\u5b50|\u6bb5\u843d|\u8fc7\u957f|\u6bcf\u70b9|\u8ba1\u6570)/iu;
const THINKING_META_ANYWHERE_RE =
	/\b(?:sentences?|paragraph|requirements?|points?|question|framing|nuance|accordingly|plain text|chinese|english|brief|opening|closing|that's)\b|(?:\u53e5\u5b50|\u6bb5\u843d|\u8981\u6c42|\u63d0\u793a|\u95ee\u9898|\u4e2d\u6587|\u82f1\u6587|\u8981\u70b9)/iu;
const THINKING_HEADING_LABEL_RE =
	/^(?:key|main|important|core|design|implementation|summary|overview|introduction|conclusion)\s+(?:design\s+)?(?:considerations|points|aspects|steps|topics|details|notes)$/iu;

function hasStrongThinkingCue(text: string): boolean {
	return (
		THINKING_PATH_RE.test(text) ||
		THINKING_RESULT_RE.test(text) ||
		THINKING_DECISION_RE.test(text) ||
		THINKING_PLAN_KEEP_RE.test(text)
	);
}

function hasConcreteThinkingCue(text: string): boolean {
	return hasStrongThinkingCue(text) || THINKING_CONCRETE_RE.test(text);
}

function isIncompleteThinkingSummary(text: string): boolean {
	const straightQuotes = (text.match(/"/g) ?? []).length;
	if (straightQuotes % 2 !== 0) return true;
	const openCurly = (text.match(/[“\u300c]/g) ?? []).length;
	const closeCurly = (text.match(/[”\u300d]/g) ?? []).length;
	if (openCurly !== closeCurly) return true;
	const openBrackets = (text.match(/[([{\uff08\u3010]/g) ?? []).length;
	const closeBrackets = (text.match(/[)\]\uff09\u3011}]/g) ?? []).length;
	if (closeBrackets > openBrackets) return true;
	return /[<([\uff08\u3010{]\s*[\p{L}\p{N}]{0,3}$/u.test(text);
}

function shouldSkipThinkingSummary(text: string): boolean {
	if (isIncompleteThinkingSummary(text)) return true;
	if (THINKING_HEADING_LABEL_RE.test(text)) return true;
	const width = visibleWidth(text);
	const shortDirectAction = width >= 12 && THINKING_DIRECT_ACTION_RE.test(text);
	if (width < 24 && !hasConcreteThinkingCue(text) && !shortDirectAction) return true;
	if (THINKING_META_PLANNING_RE.test(text) || THINKING_META_PLANNING_CN_RE.test(text)) {
		return !hasStrongThinkingCue(text);
	}
	if (THINKING_META_JUDGMENT_RE.test(text)) return !hasStrongThinkingCue(text);
	if (THINKING_OUTPUT_META_RE.test(text)) return !hasStrongThinkingCue(text);
	if (THINKING_META_ANYWHERE_RE.test(text)) return !hasStrongThinkingCue(text);
	if (THINKING_WEAK_START_RE.test(text)) return !hasConcreteThinkingCue(text);
	return false;
}

function normalizeThinkingAction(text: string): string {
	const match = /^([A-Za-z]+)/.exec(text);
	const replacement = match ? THINKING_GERUND_ACTIONS[match[1]!.toLowerCase()] : undefined;
	let out = replacement ? replacement + text.slice(match![1]!.length) : text;
	if (/^[a-z]/.test(out)) out = out[0]!.toUpperCase() + out.slice(1);
	return out;
}

function scoreThinkingSummaryCandidate(text: string): number {
	let score = 0;
	const strong = hasStrongThinkingCue(text);
	const concrete = hasConcreteThinkingCue(text);
	if (THINKING_DIRECT_ACTION_RE.test(text)) score += 12;
	else if (THINKING_ACTION_START_RE.test(text)) score += 5;
	if (THINKING_RESULT_RE.test(text)) score += 8;
	if (THINKING_DECISION_RE.test(text)) score += 5;
	if (THINKING_PATH_RE.test(text)) score += 4;
	if (concrete) score += 2;
	if (strong) score += 4;
	if (THINKING_VAGUE_START_RE.test(text)) score -= 16;
	if (
		!strong &&
		(THINKING_META_PLANNING_RE.test(text) || THINKING_META_PLANNING_CN_RE.test(text))
	) {
		score -= 20;
	}
	if (THINKING_WEAK_START_RE.test(text)) score -= 8;
	if (isIncompleteThinkingSummary(text)) score -= 30;
	const width = visibleWidth(text);
	if (width >= 12) score += 1;
	if (/^(?:this|that|it)\b/i.test(text)) score -= 1;
	return score;
}

/** Compress a completed thinking chunk into a single-line summary using lightweight action/result/path scoring. */
export function summarizeThinkingChunk(chunk: string): string | undefined {
	const candidates = extractThinkingSummaryCandidates(chunk);
	if (candidates.length === 0) return undefined;
	let best: { text: string; score: number } | undefined;
	for (const original of candidates) {
		const stripped = stripThinkingSummaryFiller(original);
		const normalized = normalizeThinkingAction(
			(stripped || original).replace(/[.\u3002;\uff1b,\uff0c:\uff1a]+$/u, "").trim(),
		);
		if (!normalized) continue;
		if (shouldSkipThinkingSummary(normalized)) continue;
		const score = scoreThinkingSummaryCandidate(normalized);
		if (!best || score > best.score) best = { text: normalized, score };
	}
	if (!best || best.score <= 0) return undefined;
	return truncateThinkingSummary(best.text);
}
