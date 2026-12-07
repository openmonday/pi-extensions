import { completeSimple } from "@earendil-works/pi-ai/compat";
import {
	buildSessionContext,
	convertToLlm,
	type ExtensionAPI,
	type ExtensionContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { buildBtwTools, buildBtwUserMessage, closePendingToolCalls } from "./context.ts";

const BTW_HISTORY_ENTRY_TYPE = "btw-history";
const MAX_PANEL_HISTORY_ITEMS = 5;
const MAX_PANEL_BODY_LINES = 18;
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

type BtwRecord = {
	question: string;
	answer?: string;
	error?: string;
	askedAt: string;
	answeredAt: string;
	model: string;
	cacheRead?: number;
	inputTokens?: number;
};

type BtwItem = {
	id: number;
	question: string;
	state: "loading" | "answer" | "error";
	answer?: string;
	error?: string;
	cacheRead?: number;
	inputTokens?: number;
};

type BtwRuntime = {
	items: BtwItem[];
	spinnerFrame: number;
	requestRender?: () => void;
	closePanel?: () => void;
	panelOpen?: boolean;
	spinnerTimer?: ReturnType<typeof setInterval>;
};

const runtimes = new Map<string, BtwRuntime>();
const pendingHistory = new Map<string, BtwRecord[]>();
let nextItemId = 1;

function getSessionKey(ctx: ExtensionContext): string {
	return ctx.sessionManager.getSessionFile() ?? `memory:${ctx.sessionManager.getSessionId()}`;
}

function getRuntime(ctx: ExtensionContext): BtwRuntime {
	const key = getSessionKey(ctx);
	let runtime = runtimes.get(key);
	if (!runtime) {
		runtime = { items: [], spinnerFrame: 0 };
		runtimes.set(key, runtime);
	}
	return runtime;
}

function extractBtwQuestion(text: string): string | null {
	const trimmed = text.trim();
	if (trimmed === "/btw") return "";
	if (!trimmed.startsWith("/btw ")) return null;
	return trimmed.slice(5).trim();
}

function flushPendingHistory(pi: ExtensionAPI, ctx: ExtensionContext): void {
	if (!ctx.isIdle()) return;
	const key = getSessionKey(ctx);
	const queued = pendingHistory.get(key);
	if (!queued || queued.length === 0) return;
	pendingHistory.delete(key);
	for (const record of queued) {
		pi.appendEntry(BTW_HISTORY_ENTRY_TYPE, record);
	}
}

function persistOrQueueHistory(pi: ExtensionAPI, ctx: ExtensionContext, record: BtwRecord): void {
	if (ctx.isIdle()) {
		pi.appendEntry(BTW_HISTORY_ENTRY_TYPE, record);
		return;
	}
	const key = getSessionKey(ctx);
	const queued = pendingHistory.get(key) ?? [];
	queued.push(record);
	pendingHistory.set(key, queued);
}

async function askSideQuestion(
	question: string,
	pi: ExtensionAPI,
	ctx: ExtensionContext,
): Promise<{ answer: string; cacheRead: number; inputTokens: number }> {
	if (!ctx.model) {
		throw new Error("No model selected.");
	}

	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
	if (!auth.ok) {
		throw new Error(auth.error);
	}
	if (!auth.apiKey) {
		throw new Error(`No API key available for ${ctx.model.provider}/${ctx.model.id}.`);
	}

	const sessionContext = buildSessionContext(ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId());
	const baseMessages = closePendingToolCalls(convertToLlm(sessionContext.messages));
	const tools = buildBtwTools(pi.getActiveTools(), pi.getAllTools());
	const systemPrompt = ctx.getSystemPrompt();

	const thinkingLevel = pi.getThinkingLevel();
	const response = await completeSimple(
		ctx.model,
		{
			systemPrompt,
			tools: tools.length > 0 ? tools : undefined,
			messages: [...baseMessages, buildBtwUserMessage(question)],
		},
		{
			apiKey: auth.apiKey,
			headers: auth.headers,
			sessionId: ctx.sessionManager.getSessionId(),
			reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
		},
	);

	if (response.stopReason === "aborted") {
		throw new Error("Cancelled.");
	}

	const answer = response.content
		.filter((item): item is { type: "text"; text: string } => item.type === "text")
		.map((item) => item.text)
		.join("\n")
		.trim();

	return {
		answer: answer || "No response received.",
		cacheRead: response.usage.cacheRead,
		inputTokens: response.usage.input,
	};
}

function indentWrapped(text: string, width: number): string[] {
	const innerWidth = Math.max(20, width - 4);
	return wrapTextWithAnsi(text, innerWidth).map((line) => `    ${line}`);
}

class BtwPanel {
	private scrollOffset = 0;

	constructor(
		private readonly runtime: BtwRuntime,
		private readonly theme: Theme,
		private readonly done: () => void,
	) {}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "enter")) {
			this.done();
			return;
		}
		if (matchesKey(data, "up")) {
			this.scrollOffset = Math.max(0, this.scrollOffset - 1);
			this.runtime.requestRender?.();
			return;
		}
		if (matchesKey(data, "down")) {
			this.scrollOffset += 1;
			this.runtime.requestRender?.();
			return;
		}
		if (data === "x") {
			this.runtime.items = [];
			this.scrollOffset = 0;
			this.runtime.requestRender?.();
		}
	}

	render(width: number): string[] {
		if (this.runtime.items.length === 0) {
			return [this.theme.fg("dim", "No /btw history."), this.theme.fg("dim", "Esc to close")].map((line) =>
				truncateToWidth(line, width, "...", true),
			);
		}

		const innerWidth = Math.max(24, width);
		const latest = this.runtime.items[0]!;
		const lines: string[] = [];

		let header = this.theme.fg("accent", "/btw");
		if (latest.state === "answer" && latest.cacheRead !== undefined) {
			header += this.theme.fg(
				"dim",
				`  (cache read: ${latest.cacheRead.toLocaleString()} · input: ${(latest.inputTokens ?? 0).toLocaleString()})`,
			);
		}
		lines.push(header);
		lines.push("");

		for (const item of this.runtime.items.slice(0, MAX_PANEL_HISTORY_ITEMS).reverse()) {
			const color = item.id === latest.id ? "accent" : "dim";
			lines.push(...wrapTextWithAnsi(`  ${this.theme.fg(color, `/btw ${item.question}`)}`, innerWidth));
		}

		lines.push("");

		let bodyLines: string[];
		if (latest.state === "loading") {
			const frame = SPINNER_FRAMES[this.runtime.spinnerFrame] ?? SPINNER_FRAMES[0];
			bodyLines = [this.theme.fg("warning", `    ${frame} Answering…`)];
		} else if (latest.state === "error") {
			bodyLines = indentWrapped(this.theme.fg("error", latest.error ?? "Unknown error"), innerWidth);
		} else {
			bodyLines = indentWrapped(latest.answer ?? "No response received.", innerWidth);
		}

		const maxOffset = Math.max(0, bodyLines.length - MAX_PANEL_BODY_LINES);
		this.scrollOffset = Math.min(this.scrollOffset, maxOffset);
		lines.push(...bodyLines.slice(this.scrollOffset, this.scrollOffset + MAX_PANEL_BODY_LINES));

		if (bodyLines.length > MAX_PANEL_BODY_LINES) {
			lines.push(
				this.theme.fg("dim", `    ... ${bodyLines.length - this.scrollOffset - MAX_PANEL_BODY_LINES} more line(s)`),
			);
		}

		lines.push("");
		lines.push(this.theme.fg("dim", "↑/↓ scroll · x clear · Enter/Esc close"));
		return lines.map((line) => truncateToWidth(line, width, "...", true));
	}

	invalidate(): void {}
}

function ensureSpinner(runtime: BtwRuntime): void {
	const hasLoading = runtime.items.some((item) => item.state === "loading");
	if (hasLoading && !runtime.spinnerTimer) {
		runtime.spinnerTimer = setInterval(() => {
			runtime.spinnerFrame = (runtime.spinnerFrame + 1) % SPINNER_FRAMES.length;
			runtime.requestRender?.();
		}, 100);
	} else if (!hasLoading && runtime.spinnerTimer) {
		clearInterval(runtime.spinnerTimer);
		runtime.spinnerTimer = undefined;
	}
}

function openPanel(runtime: BtwRuntime, ctx: ExtensionContext): void {
	if (runtime.panelOpen) {
		runtime.requestRender?.();
		return;
	}
	runtime.panelOpen = true;
	void ctx.ui
		.custom<void>(
			(tui, theme, _kb, done) => {
				runtime.requestRender = () => tui.requestRender();
				runtime.closePanel = () => done();
				return new BtwPanel(runtime, theme, () => done());
			},
			{ overlay: true },
		)
		.finally(() => {
			runtime.panelOpen = false;
			runtime.requestRender = undefined;
			runtime.closePanel = undefined;
		});
}

async function startBtw(question: string, pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	const runtime = getRuntime(ctx);
	const item: BtwItem = {
		id: nextItemId++,
		question,
		state: "loading",
	};
	const askedAt = new Date().toISOString();
	const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "unknown-model";

	runtime.items.unshift(item);
	ensureSpinner(runtime);
	openPanel(runtime, ctx);

	try {
		const result = await askSideQuestion(question, pi, ctx);
		item.state = "answer";
		item.answer = result.answer;
		item.cacheRead = result.cacheRead;
		item.inputTokens = result.inputTokens;
		persistOrQueueHistory(pi, ctx, {
			question,
			answer: result.answer,
			askedAt,
			answeredAt: new Date().toISOString(),
			model,
			cacheRead: result.cacheRead,
			inputTokens: result.inputTokens,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		item.state = "error";
		item.error = message;
		persistOrQueueHistory(pi, ctx, {
			question,
			error: message,
			askedAt,
			answeredAt: new Date().toISOString(),
			model,
		});
	} finally {
		ensureSpinner(runtime);
		runtime.requestRender?.();
	}
}

export default function (pi: ExtensionAPI) {
	const flush = (_event: unknown, ctx: ExtensionContext) => flushPendingHistory(pi, ctx);

	pi.on("session_start", flush);
	pi.on("agent_end", flush);
	pi.on("session_before_switch", flush);
	pi.on("session_before_fork", flush);
	pi.on("session_shutdown", () => {
		for (const runtime of runtimes.values()) {
			runtime.closePanel?.();
			if (runtime.spinnerTimer) clearInterval(runtime.spinnerTimer);
		}
		runtimes.clear();
	});

	pi.registerCommand("btw", {
		description: "Ask a side question without interrupting the main session",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) return;
			const question = args.trim();
			if (!question) {
				ctx.ui.notify("Usage: /btw <question>", "warning");
				return;
			}
			void startBtw(question, pi, ctx);
		},
	});

	pi.on("input", (event, ctx) => {
		if (!ctx.hasUI || event.source === "extension") {
			return { action: "continue" as const };
		}
		flushPendingHistory(pi, ctx);

		const question = extractBtwQuestion(event.text);
		if (question === null) {
			return { action: "continue" as const };
		}
		if (!question) {
			ctx.ui.notify("Usage: /btw <question>", "warning");
			return { action: "handled" as const };
		}

		void startBtw(question, pi, ctx);
		return { action: "handled" as const };
	});

	pi.registerShortcut("ctrl+shift+b", {
		description: "Ask the current editor text as a /btw side question",
		handler: async (ctx) => {
			if (!ctx.hasUI) return;
			const editorText = ctx.ui.getEditorText().trim();
			const question = editorText.startsWith("/btw ") ? editorText.slice(5).trim() : editorText;
			if (!question || question === "/btw") {
				ctx.ui.notify("Type a question, then press Ctrl+Shift+B, or submit /btw <question>.", "warning");
				return;
			}
			ctx.ui.setEditorText("");
			void startBtw(question, pi, ctx);
		},
	});
}
