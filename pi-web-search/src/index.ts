import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type, type TBoolean, type TOptional, type TString, type TUnion } from "typebox";
import type { ExtractedContent } from "./fetch/extract.ts";
import { normalizeFetchContentParams } from "./tools/fetch-params.ts";
import { answerFromPage } from "./fetch/page-query.ts";
import { clearCloneCache, releaseClonesUnusedSince, touchClones } from "./fetch/github/github-extract.ts";
import { getAllowedSearchProviders, RESOLVED_SEARCH_PROVIDERS } from "./search/router.ts";
import { formatSeconds, runWithProxy } from "./config/utils.ts";
import {
	generateId,
	holdResults,
	loadSessionResults,
	releaseResults,
	storeFetchedContentResult,
	type StoredSearchData,
} from "./storage/storage.ts";
import {
	generateSummaryDraft,
	SUMMARY_GENERATION_DEADLINE_MS,
	type SummaryGenerationContext,
} from "./summary/summary-review.ts";
import { parseStringifiedArrays } from "./tools/tool-arguments.ts";
import { buildSearchErrorPlan, type SearchErrorDetails, type SearchErrorPlan } from "./tools/render-search-error.ts";
import { findModelWithProviderRouting, isModelInScope, resolveHelperModelSelector } from "./summary/summary-model-scope.ts";
import { registerWebToolActivation } from "./tools/tool-activation.ts";
import { showUpgradeNotice } from "./shared/upgrade-notice.ts";
import {
	createWebToolCore,
	DEFAULT_TOOL_NAMES,
	fetchAllContent,
	fetchUncoveredContent,
	getMaxInlineContentChars,
	isToolEnabled,
	loadConfig,
	markToolError,
	resolveSearchQueries,
	registeredFetchToolNames,
	resolveFetchModeConfig,
	storedContentSourceNames,
	stripThumbnails,
	WEB_SEARCH_CONFIG_PATH,
	withRegisteredFetchOptions,
	type FetchedContentData,
	type FetchMode,
	type SummaryWorkflow,
	type ToolNames,
	type WebSearchCallOptions,
	type WebSearchConfig,
} from "./tools/web-tool-core.ts";

// Match pi-ai's StringEnum without loading its compat barrel during registration.
function StringEnum<T extends string[]>(values: T, options?: { description?: string; default?: T[number] }) {
	return Type.Unsafe<T[number]>({
		type: "string",
		enum: values,
		...(options?.description && { description: options.description }),
		...(options?.default && { default: options.default }),
	});
}

type ExtensionTheme = ExtensionContext["ui"]["theme"];

// structuredContent shapes that codemode scripts receive (web-tool-contract.ts),
// on success and on isError results.
const nullableString = (description: string) => Type.Union([Type.String(), Type.Null()], { description });
const webSearchOutputSchema = Type.Object({
	responseId: Type.String({ description: "Id of the stored search results" }),
	fetchId: nullableString("Stored page content id when includeContent fetched or started fetching content, else null"),
	queries: Type.Array(Type.Object({
		query: Type.String(),
		answer: Type.String({ description: "Provider answer text, empty when the provider returned only results" }),
		error: nullableString("Why this query failed, null on success"),
		provider: Type.Optional(Type.String()),
		providers: Type.Optional(Type.Array(Type.String())),
		results: Type.Array(Type.Object({ title: Type.String(), url: Type.String(), snippet: Type.String() })),
	})),
});
const fetchContentOutputSchema = Type.Object({
	responseId: nullableString("Id of the stored content, null when nothing was stored"),
	urls: Type.Array(Type.Object({
		url: Type.String(),
		title: Type.String(),
		content: Type.String({ description: "Full extracted content, not limited by the inline character cap" }),
		error: nullableString("Why this URL failed, null on success"),
		mimeType: Type.Optional(Type.String()),
		status: Type.Optional(Type.Number()),
		duration: Type.Optional(Type.Number()),
		extraction: Type.Optional(Type.Union([
			Type.Object({
				fields: Type.Record(Type.String(), Type.Object({
					status: Type.Union([Type.Literal("extracted"), Type.Literal("uncertain"), Type.Literal("null")], { description: "null means not on the page" }),
					value: Type.Optional(Type.Unknown({ description: "Typed value when extracted" })),
					guess: Type.Optional(Type.Unknown({ description: "Unconfirmed value when uncertain" })),
					confidence: Type.Optional(Type.Number()),
					line: Type.Optional(Type.String({ description: "Page line the text or number value was found on" })),
					notFound: Type.Optional(Type.Boolean({ description: "Uncertain because the text is not on the page" })),
				})),
				cut: Type.Boolean({ description: "Only the first part of the page was read" }),
			}),
			Type.Object({ error: Type.String({ description: "Why extraction failed for this fetched page" }) }),
		], { description: "Extract mode only, for each fetched URL" })),
	})),
});

/** Shared collapsed/expanded renderer for an error/cancel plan produced by
 * buildSearchErrorPlan(). Used by every tool renderResult's error branch so
 * Ctrl+O (app.tools.expand) reveals diagnostics instead of a dead-end single line. */
function renderSearchErrorPlan(plan: SearchErrorPlan, expanded: boolean, theme: ExtensionTheme) {
	if (expanded) {
		return new Text(plan.expanded.map((l, i) => i === 0 ? theme.fg("error", l) : theme.fg("toolOutput", l)).join("\n"), 0, 0);
	}
	const box = new Box(1, 0, (t) => theme.bg("toolErrorBg", t));
	box.addChild(new Text(theme.fg("error", plan.expanded[0]), 0, 0));
	for (const line of plan.collapsed) {
		box.addChild(new Text(theme.fg("dim", line), 0, 0));
	}
	if (plan.expandHint) {
		box.addChild(new Text(theme.fg("muted", plan.expandHint), 0, 0));
	}
	return box;
}

const TOOL_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const MAX_SUMMARY_GENERATION_DEADLINE_MS = 600_000;
const FETCH_MODE_DESCRIPTIONS: Record<FetchMode, string> = {
	readable: "extract readable content as markdown",
	raw: "return the exact textual body using direct HTTP only",
	answer: "answer a prompt using only fetched content",
	extract: "read typed values named in fields",
};


function resolveToolNames(config: WebSearchConfig): ToolNames {
	if (config.toolNames !== undefined && (!config.toolNames || typeof config.toolNames !== "object" || Array.isArray(config.toolNames))) {
		throw new Error(`toolNames in ${WEB_SEARCH_CONFIG_PATH} must be an object`);
	}
	const names = { ...DEFAULT_TOOL_NAMES };
	for (const key of Object.keys(DEFAULT_TOOL_NAMES) as Array<keyof ToolNames>) {
		const value = config.toolNames?.[key];
		if (value === undefined) continue;
		if (typeof value !== "string") throw new Error(`toolNames.${key} in ${WEB_SEARCH_CONFIG_PATH} must be a string`);
		const trimmed = value.trim();
		if (!TOOL_NAME_PATTERN.test(trimmed)) {
			throw new Error(`toolNames.${key} in ${WEB_SEARCH_CONFIG_PATH} must start with a letter and contain only letters, numbers, underscores, or hyphens`);
		}
		names[key] = trimmed;
	}
	const registeredKeys = (Object.keys(DEFAULT_TOOL_NAMES) as Array<keyof ToolNames>)
		.filter(key => isToolEnabled(config, key));
	const seen = new Map<string, keyof ToolNames>();
	for (const key of registeredKeys) {
		const name = names[key];
		if (name === "web_enable") throw new Error(`toolNames.${key} in ${WEB_SEARCH_CONFIG_PATH} uses reserved loader name web_enable`);
		const previous = seen.get(name);
		if (previous) throw new Error(`toolNames.${key} duplicates toolNames.${previous} in ${WEB_SEARCH_CONFIG_PATH}`);
		seen.set(name, key);
	}
	return names;
}

function loadConfigForExtensionInit(): WebSearchConfig {
	try {
		return loadConfig();
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.error(`[pi-web-search] ${message}`);
		return {};
	}
}


export function getSummaryGenerationDeadlineMs(): number {
	const value = loadConfig().summaryGenerationDeadlineMs;
	if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
		return SUMMARY_GENERATION_DEADLINE_MS;
	}
	return Math.min(value, MAX_SUMMARY_GENERATION_DEADLINE_MS);
}

export function getSummaryInstructions(): string | undefined {
	const value = loadConfig().summaryInstructions;
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function readHelperModelKey(key: "summaryModel"): string | undefined {
	const value: unknown = loadConfig()[key];
	if (value === undefined) return undefined;
	const message = `${key} in ${WEB_SEARCH_CONFIG_PATH} must be "current", "current:<level>", or "provider/model-id[:<level>]"`;
	if (typeof value !== "string") throw new Error(message);
	try {
		resolveHelperModelSelector(value, key);
	} catch {
		throw new Error(message);
	}
	return value.trim();
}



/** Extension instances with a live session, and when that session started. A host may run
 * several at once (one instance per session); clones are removed outright only when none
 * remains, and otherwise once no live session can have been given their paths. */
const liveInstances = new Map<object, number>();


export default function (pi: ExtensionAPI) {
	const initConfig = loadConfigForExtensionInit();
	const fetchModeConfig = resolveFetchModeConfig(initConfig);
	const toolActivation = initConfig.toolActivation ?? "auto";
	if (toolActivation !== "auto" && toolActivation !== "dynamic" && toolActivation !== "eager" && toolActivation !== "none") {
		throw new Error(`toolActivation in ${WEB_SEARCH_CONFIG_PATH} must be "auto", "dynamic", "eager", or "none"`);
	}
	const toolExposure = initConfig.toolExposure ?? "direct";
	if (toolExposure !== "direct" && toolExposure !== "deferred") {
		throw new Error(`toolExposure in ${WEB_SEARCH_CONFIG_PATH} must be "direct" or "deferred"`);
	}
	if (toolExposure === "deferred" && toolActivation === "eager") {
		throw new Error(`toolExposure "deferred" in ${WEB_SEARCH_CONFIG_PATH} cannot be combined with toolActivation "eager"`);
	}
	if (toolActivation === "none" && toolExposure !== "deferred") {
		throw new Error(`toolActivation "none" in ${WEB_SEARCH_CONFIG_PATH} requires toolExposure "deferred"`);
	}
	const allowedSearchProviders = initConfig.webSearch?.allowedProviders === undefined ? RESOLVED_SEARCH_PROVIDERS : getAllowedSearchProviders();
	const modelProviders = allowedSearchProviders.filter(provider => provider === "openai" || provider === "xai" || provider === "mistral" || provider === "gemini");
	// Depends on config only, never on credentials, so definitions stay byte-stable across environments.
	const providerDescription = `auto, all, a name, or comma-separated names; omit for the configured default.${initConfig.webSearch?.allowedProviders === undefined ? "" : ` Allowed: ${allowedSearchProviders.join(", ")}.`}`;
	const toolNames = resolveToolNames(initConfig);
	const webSearchEnabled = isToolEnabled(initConfig, "webSearch");
	const sourceCheckEnabled = isToolEnabled(initConfig, "sourceCheck");
	const fetchContentEnabled = isToolEnabled(initConfig, "fetchContent");
	const getSearchContentEnabled = isToolEnabled(initConfig, "getSearchContent");
	const coreSettings = {
		toolNames,
		enabledTools: {
			webSearch: webSearchEnabled,
			sourceCheck: sourceCheckEnabled,
			fetchContent: fetchContentEnabled,
			getSearchContent: getSearchContentEnabled,
		},
		maxInlineContentChars: getMaxInlineContentChars(initConfig),
		fetchModes: fetchModeConfig,
	};
	// Names as registered this session, so fetch failure guidance never points
	// at tools that are disabled or were renamed after init.
	const registeredToolNames = registeredFetchToolNames(coreSettings);
	const storedContentSources = storedContentSourceNames(coreSettings);
	const fetchContentStorageNote = getSearchContentEnabled
		? `Full content is stored for retrieval with ${toolNames.getSearchContent}.`
		: "Full content is stored, but the retrieval tool is not registered.";
	const fetchModeDescription = fetchModeConfig.allowedModes
		.map(mode => `${mode}${mode === fetchModeConfig.defaultMode ? " (default)" : ""}: ${FETCH_MODE_DESCRIPTIONS[mode]}`)
		.join("; ");
	// Config-only, like every other schema switch, so definitions stay byte-stable across environments.
	const authFetchConfigured = typeof initConfig.authFetch === "object" && initConfig.authFetch !== null
		&& Object.keys(initConfig.authFetch).length > 0;

	// Session state is this instance's. Pi runs one instance and switches its session; a host
	// that serves several sessions at once runs one instance per session, and one session
	// starting or ending must not clear another's results or abort its fetches.
	const instance = {};
	const pendingFetches = new Map<string, AbortController>();
	let sessionActive = false;
	/** Ids of the results this instance's session holds in memory. */
	const ownedResults = new Set<string>();

	function abortPendingFetches(): void {
		for (const controller of pendingFetches.values()) {
			controller.abort();
		}
		pendingFetches.clear();
	}

	function own(id: string): void {
		if (ownedResults.has(id)) return;
		ownedResults.add(id);
		holdResults([id]);
	}

	function publish(data: StoredSearchData): void {
		own(data.id);
		pi.appendEntry("web-search-results", data);
	}

	function endSession(): void {
		sessionActive = false;
		abortPendingFetches();
		releaseResults(ownedResults);
		ownedResults.clear();
		liveInstances.delete(instance);
		if (liveInstances.size === 0) clearCloneCache();
		else releaseClonesUnusedSince(Math.min(...liveInstances.values()));
	}

	function startSession(ctx: ExtensionContext): void {
		endSession();
		liveInstances.set(instance, Date.now());
		sessionActive = true;
		const restored = loadSessionResults(ctx);
		for (const data of restored) own(data.id);
		// Restored results may point at clone paths; they are in use for as long as this session is.
		touchClones(restored.flatMap((data) => (data.type === "fetch" ? (data.urls ?? data.urlMetadata ?? []).map((u) => u.url) : [])));
	}

	function startBackgroundFetch(urls: string[], proxy?: string, provided?: ExtractedContent[]): string | null {
		if (urls.length === 0) return null;
		const fetchId = generateId();
		const controller = new AbortController();
		pendingFetches.set(fetchId, controller);
		Promise.resolve()
			.then(() => fetchUncoveredContent(urls, provided, missing => runWithProxy(proxy, () => fetchAllContent(missing, controller.signal, withRegisteredFetchOptions(undefined, registeredToolNames, proxy)))))
			.then((fetched) => {
				if (!sessionActive || !pendingFetches.has(fetchId)) return;
				const data = {
					id: fetchId,
					type: "fetch",
					timestamp: Date.now(),
					urls: stripThumbnails(fetched),
				} satisfies FetchedContentData;
				publish(storeFetchedContentResult(fetchId, data));
				const ok = fetched.filter(f => !f.error).length;
				const availability = ok === fetched.length
					? "Full page content now available."
					: ok > 0
						? "Partial page content now available."
						: "No page content was fetched. Stored fetch diagnostics are available.";
				pi.sendMessage(
					{
						customType: "web-search-content-ready",
						content: `Content fetched for ${ok}/${fetched.length} URLs [${fetchId}]. ${availability}`,
						display: true,
					},
					{ triggerTurn: true },
				);
			})
			.catch((err) => {
				if (!sessionActive || !pendingFetches.has(fetchId)) return;
				const message = err instanceof Error ? err.message : String(err);
				const isAbort = (err instanceof Error && err.name === "AbortError") || message.toLowerCase().includes("abort");
				if (!isAbort) {
					pi.sendMessage(
						{
							customType: "web-search-error",
							content: `Content fetch failed [${fetchId}]: ${message}`,
							display: true,
						},
						{ triggerTurn: false },
					);
				}
			})
			.finally(() => { pendingFetches.delete(fetchId); });
		return fetchId;
	}

	const core = createWebToolCore({
		settings: coreSettings,
		storeFetchedContent(id, data) {
			publish(storeFetchedContentResult(id, data));
		},
		publishResult(data) {
			publish(data);
		},
		startBackgroundFetch,
		answerFromPage: (request, ctx, signal) => answerFromPage(request, ctx!, signal),
	});

	/** The configured summaryModel, else the first preferred model available in scope. */
	function resolveDefaultSummaryModel(summaryContext: SummaryGenerationContext): { model?: string; preferredFallback: boolean } {
		const configured = readHelperModelKey("summaryModel");
		if (configured !== undefined) return { model: configured, preferredFallback: false };
		const preferredDefaults = [
			{ provider: "anthropic", id: "claude-haiku-4-5" },
			{ provider: "openai-codex", id: "gpt-5.6-luna" },
			{ provider: "openai-codex", id: "gpt-5.6-terra" },
			{ provider: "google", id: "gemini-3.6-flash" },
			{ provider: "openai", id: "gpt-5-mini" },
			{ provider: "deepseek", id: "deepseek-v4-flash" },
		];
		const available = new Set(summaryContext.modelRegistry.getAvailable()
			.filter(model => isModelInScope(model, summaryContext.scopedModels))
			.map(model => `${model.provider}/${model.id}`));
		for (const preferred of preferredDefaults) {
			const model = findModelWithProviderRouting(summaryContext.modelRegistry, preferred.provider, preferred.id);
			const value = model ? `${model.provider}/${model.id}` : undefined;
			if (value && available.has(value)) return { model: value, preferredFallback: true };
		}
		return { preferredFallback: true };
	}

	// web_search calls a tool made, such as a codemode script, reach the tool_call
	// handlers before execute with parentToolCallId set; execute consumes the id.
	// Ids of calls a later handler blocked are dropped when the session changes.
	const nestedSearchCallIds = new Set<string>();
	if (webSearchEnabled) pi.on("tool_call", (event) => {
		if (event.parentToolCallId && event.toolName === toolNames.webSearch) nestedSearchCallIds.add(event.toolCallId);
	});

	pi.on("session_start", async (_event, ctx) => {
		nestedSearchCallIds.clear();
		startSession(ctx);
		void showUpgradeNotice(ctx).catch((error) => console.error("Failed to show the pi-web-search upgrade notice:", error));
	});
	pi.on("session_tree", async (_event, ctx) => { nestedSearchCallIds.clear(); startSession(ctx); });

	pi.on("session_shutdown", () => {
		nestedSearchCallIds.clear();
		endSession();
	});

	if (webSearchEnabled) pi.registerTool({
		name: toolNames.webSearch,
		label: "Web Search",
		prepareArguments: (args) => parseStringifiedArrays(args, ["queries", "domainFilter"]) as never,
		description:
			`Search the web for sources or answers.${getSearchContentEnabled ? ` Full results are stored for retrieval with ${toolNames.getSearchContent} by responseId.` : ""}`,
		promptSnippet: "Web research. Prefer 2-4 varied queries; use query for one.",
		parameters: Type.Object({
			query: Type.Optional(Type.String()),
			queries: Type.Optional(Type.Array(Type.String(), { description: "Run concurrently (up to three at a time); vary the angle" })),
			numResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
			includeContent: Type.Optional(Type.Boolean()),
			recencyFilter: Type.Optional(StringEnum(["day", "week", "month", "year"])),
			domainFilter: Type.Optional(Type.Array(Type.String())),
			category: Type.Optional(Type.String({ description: "Exa only, e.g. news" })),
			...(modelProviders.length > 0 ? { model: Type.Optional(Type.String({ description: `Model ID; needs provider ${modelProviders.join(", ")}; ignored when provider is omitted or auto` })) } : {}) as { model: TOptional<TString> },
			provider: Type.Optional(Type.String({ description: providerDescription })),
			workflow: Type.Optional(
				StringEnum(["none", "auto-summary"], {
					description: "Default none; auto-summary adds a model-written summary",
				}),
			),
			proxy: Type.Optional(Type.String({ description: "Proxy URL; omit by default; \"\" forces direct" })),
		}),
		outputSchema: webSearchOutputSchema,
		exposure: toolExposure,

		async execute(callId, params, signal, onUpdate, ctx) {
			// Nested calls skip the configured workflow and wait for content instead of fetching in the background.
			const nested = nestedSearchCallIds.delete(callId);
			const workflow = params.workflow ?? (nested ? "none" : loadConfigForExtensionInit().workflow);
			let summarize: WebSearchCallOptions["summarize"];
			if (workflow === "auto-summary") {
				summarize = async (searchResults) => {
					if (!ctx) {
						return {
							content: [{ type: "text", text: "Error: Auto-summary requires an active extension context." }],
							details: { error: "Missing extension context" },
						};
					}
					onUpdate?.({
						content: [{ type: "text", text: "Generating summary..." }],
						details: { phase: "generating-summary", progress: 1 },
					});
					const summaryContext: SummaryGenerationContext = {
						model: ctx.model,
						modelRegistry: ctx.modelRegistry,
						sessionManager: ctx.sessionManager,
						scopedModels: ctx.scopedModels,
					};
					const summaryModel = resolveDefaultSummaryModel(summaryContext);
					const generated = await generateSummaryDraft(
						searchResults,
						summaryContext,
						signal,
						summaryModel.model,
						undefined,
						undefined,
						getSummaryGenerationDeadlineMs(),
						getSummaryInstructions(),
						{ preferredFallback: summaryModel.preferredFallback },
					);
					return { approvedSummary: generated.summary, summaryMeta: generated.meta };
				};
			}
			return markToolError(await core.webSearch(params, signal, { extensionContext: ctx, onUpdate, summarize, awaitContent: nested }));
		},

		renderCall(args, theme) {
			const input = args as { query?: unknown; queries?: unknown };
			const queryList = resolveSearchQueries(input);
			if (queryList.length === 0) {
				return new Text(theme.fg("toolTitle", theme.bold("search ")) + theme.fg("error", "(no query)"), 0, 0);
			}
			if (queryList.length === 1) {
				const q = queryList[0];
				return new Text(theme.fg("toolTitle", theme.bold("search ")) + theme.fg("accent", `"${q}"`), 0, 0);
			}
			const lines = [theme.fg("toolTitle", theme.bold("search ")) + theme.fg("accent", `${queryList.length} queries`)];
			for (const q of queryList.slice(0, 5)) {
				lines.push(theme.fg("muted", `  "${q}"`));
			}
			if (queryList.length > 5) {
				lines.push(theme.fg("muted", `  ... and ${queryList.length - 5} more`));
			}
			return new Text(lines.join("\n"), 0, 0);
		},

		renderResult(result, { expanded, isPartial }, theme) {
			const details = result.details as {
				queryCount?: number;
				successfulQueries?: number;
				totalResults?: number;
				error?: string;
				fetchId?: string;
				fetchUrls?: string[];
				phase?: string;
				progress?: number;
				currentQuery?: string;
				summary?: {
					text: string;
					workflow: SummaryWorkflow;
					model: string | null;
					durationMs: number;
					tokenEstimate: number;
					fallbackUsed: boolean;
					fallbackReason?: string;
					phase?: "summary-model" | "deterministic-fallback";
				};
			};

			if (isPartial) {
				const progress = details?.progress ?? 0;
				const bar = "\u2588".repeat(Math.floor(progress * 10)) + "\u2591".repeat(10 - Math.floor(progress * 10));
				if (details?.phase === "search") {
					const query = details?.currentQuery || "";
					const display = query.length > 40 ? query.slice(0, 37) + "..." : query;
					return new Text(theme.fg("accent", `[${bar}] ${display}`), 0, 0);
				}
				return new Text(theme.fg("accent", `[${bar}] ${details?.phase || "searching"}`), 0, 0);
			}

			if (details?.error) {
				// Expandable Ctrl+O diagnostics: which queries completed, per-query errors,
				// browser connection state, cancel reason. See render-search-error.ts.
				const plan = buildSearchErrorPlan(details as SearchErrorDetails);
				if (plan) return renderSearchErrorPlan(plan, expanded, theme);
				return new Text(theme.fg("error", `Error: ${details.error}`), 0, 0);
			}

			let statusLine: string;
			const queryInfo = details?.queryCount === 1 ? "" : `${details?.successfulQueries}/${details?.queryCount} queries, `;
			statusLine = theme.fg("success", `${queryInfo}${details?.totalResults ?? 0} sources`);
			if (details?.fetchId && details?.fetchUrls) {
				statusLine += theme.fg("muted", ` (fetching ${details.fetchUrls.length} URLs)`);
			} else if (details?.fetchId) {
				statusLine += theme.fg("muted", " (content ready)");
			}

			// Build expanded lines first so collapsed view can reference total count
			const lines = [statusLine];
			if (details?.summary?.text) {
				lines.push("");
				lines.push(theme.fg("accent", `── Summary (${details.summary.workflow}) ` + "─".repeat(32)));
				lines.push("");
				for (const line of details.summary.text.split("\n")) {
					lines.push(`  ${line}`);
				}
				lines.push("");
				const metaParts = [
					details.summary.model ? `model=${details.summary.model}` : "model=deterministic",
					`duration=${details.summary.durationMs}ms`,
					`tokens~${details.summary.tokenEstimate}`,
					details.summary.fallbackUsed ? "fallback=true" : "fallback=false",
					details.summary.phase ? `phase=${details.summary.phase}` : "",
				];
				if (details.summary.fallbackReason) {
					metaParts.push(`reason=${details.summary.fallbackReason}`);
				}
				lines.push(theme.fg("dim", "  " + metaParts.filter(Boolean).join(" · ")));
			}

			const textContent = result.content.find((c) => c.type === "text")?.text || "";
			const preview = textContent.length > 500 ? textContent.slice(0, 500) + "..." : textContent;
			for (const line of preview.split("\n")) {
				lines.push(theme.fg("dim", line));
			}

			if (details?.fetchUrls && details.fetchUrls.length > 0) {
				lines.push(theme.fg("muted", "Fetching:"));
				for (const u of details.fetchUrls.slice(0, 5)) {
					const display = u.length > 60 ? u.slice(0, 57) + "..." : u;
					lines.push(theme.fg("dim", "  " + display));
				}
				if (details.fetchUrls.length > 5) {
					lines.push(theme.fg("dim", `  ... and ${details.fetchUrls.length - 5} more`));
				}
			}

			const totalLines = lines.length;

			if (!expanded) {
				const box = new Box(1, 0);
				box.addChild(new Text(statusLine, 0, 0));

				let collapsedLines = 1; // statusLine
				const summaryPreview = details?.summary?.text?.trim() || "";
				if (summaryPreview) {
					const preview = summaryPreview.length > 120 ? summaryPreview.slice(0, 117) + "..." : summaryPreview;
					box.addChild(new Text(theme.fg("dim", preview), 0, 0));
					collapsedLines++;
				} else {
					const firstContentLine = textContent.split("\n").find(l => {
						const t = l.trim();
						return t && !t.startsWith("[") && !t.startsWith("#") && !t.startsWith("---");
					});
					const fallbackLine = (firstContentLine?.trim() || "").replace(/\*\*/g, "");
					if (fallbackLine) {
						const preview = fallbackLine.length > 120 ? fallbackLine.slice(0, 117) + "..." : fallbackLine;
						box.addChild(new Text(theme.fg("dim", preview), 0, 0));
						collapsedLines++;
					}
				}
				const moreLines = Math.max(0, totalLines - collapsedLines);
				if (moreLines > 0) {
					box.addChild(new Text(theme.fg("muted", `\n... (${moreLines} more lines, ${totalLines} total, ctrl+o to expand)`), 0, 0));
				}
				return box;
			}

			return new Text(lines.join("\n"), 0, 0);
		},
	});

	if (sourceCheckEnabled) pi.registerTool({
		name: toolNames.sourceCheck,
		label: "Source Check",
		description: "Gather cited web passages about a claim for manual review.",
		promptSnippet: "Gather cited web passages for a claim.",
		parameters: Type.Object({
			claim: Type.String({ description: "Assertion to check" }),
			queries: Type.Optional(Type.Array(Type.String(), { description: "Default: the claim" })),
			numResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
			fetchContent: Type.Optional(Type.Boolean({ description: "Fetch top 5 pages for exact passages" })),
			recencyFilter: Type.Optional(StringEnum(["day", "week", "month", "year"])),
			domainFilter: Type.Optional(Type.Array(Type.String())),
			provider: Type.Optional(Type.String({ description: providerDescription })),
			proxy: Type.Optional(Type.String({ description: "Proxy URL; omit by default; \"\" forces direct" })),
		}),
		exposure: toolExposure,
		async execute(_callId, params, signal, _onUpdate, ctx) {
			return markToolError(await core.sourceCheck(params, signal, { extensionContext: ctx }));
		},
	});

	if (fetchContentEnabled) pi.registerTool({
		name: toolNames.fetchContent,
		label: "Fetch Content",
		description: `Fetch web pages, PDFs, GitHub repos, images, YouTube and local video, as the mode allows. ${fetchContentStorageNote}`,
		promptSnippet:
			`Fetch pages, images, GitHub repos, and videos.${fetchModeConfig.allowedModes.includes("extract") ? ' For a price, version, date, or limit, use mode "extract" with fields.' : ""}`,
		parameters: Type.Object({
			url: Type.Optional(Type.String()),
			urls: Type.Optional(Type.Array(Type.String())),
			forceClone: Type.Optional(Type.Boolean({ description: "Clone GitHub repos over the size limit" })),
			prompt: Type.Optional(Type.String({
				description: fetchModeConfig.allowedModes.includes("answer")
					? "Question for video analysis or answer mode"
					: "Question for video analysis",
			})),
			mode: Type.Optional(StringEnum(fetchModeConfig.allowedModes, {
				description: `${fetchModeDescription}.`,
			})),
			...(fetchModeConfig.allowedModes.includes("answer") ? {
				answerModel: Type.Optional(Type.String({
					description: "provider/model-id for answer mode",
				})),
			} : {}),
			...(fetchModeConfig.allowedModes.includes("extract") ? {
				fields: Type.Optional(Type.Record(Type.String(), Type.String(), {
					description: "For extract: name → \"type\" or \"type: what to find\"; types: text, number, integer, date, time, datetime, duration[.unit], list[.number|.date]",
				})),
			} : {}),
			timestamp: Type.Optional(Type.String({
				description: "Video frame time ('1:23:45') or range ('23:41-25:00'); needs ffmpeg",
			})),
			frames: Type.Optional(Type.Integer({
				minimum: 1,
				maximum: 12,
				description: "Frames over a range, 5s apart from one time, or over the video",
			})),
			model: Type.Optional(Type.String({ description: "Gemini model for video analysis" })),
			// Declared only when authFetch profiles exist; without one every auth call fails.
			...(authFetchConfigured ? {
				auth: Type.Optional(Type.Union([Type.String(), Type.Boolean()], {
					description: "authFetch profile name, or true for the only one",
				})),
			} : {}) as { auth: TOptional<TUnion<[TString, TBoolean]>> },
			proxy: Type.Optional(Type.String({ description: "Proxy URL; omit by default; \"\" forces direct" })),
			redirects: Type.Optional(StringEnum(["same-origin"], {
				description: "Refuse cross-origin redirects",
			})),
		}),
		outputSchema: fetchContentOutputSchema,
		exposure: toolExposure,

		async execute(_toolCallId, params, signal, onUpdate, ctx): Promise<AgentToolResult<Record<string, unknown>>> {
			return markToolError(await core.fetchContent(params, signal, { extensionContext: ctx, onUpdate }));
		},

		renderCall(args, theme) {
			let normalized: ReturnType<typeof normalizeFetchContentParams>;
			try {
				normalized = normalizeFetchContentParams(args);
			} catch {
				return new Text(theme.fg("toolTitle", theme.bold("fetch ")) + theme.fg("error", "(invalid parameters)"), 0, 0);
			}
			const { urlList, options } = normalized;
			const { prompt, timestamp, frames, model, mode, answerModel, auth } = options;
			if (urlList.length === 0) {
				return new Text(theme.fg("toolTitle", theme.bold("fetch ")) + theme.fg("error", "(no URL)"), 0, 0);
			}
			const lines: string[] = [];
			if (urlList.length === 1) {
				lines.push(theme.fg("toolTitle", theme.bold("fetch ")) + theme.fg("accent", urlList[0]));
			} else {
				lines.push(theme.fg("toolTitle", theme.bold("fetch ")) + theme.fg("accent", `${urlList.length} URLs`));
				for (const u of urlList.slice(0, 5)) {
					lines.push(theme.fg("muted", "  " + u));
				}
				if (urlList.length > 5) {
					lines.push(theme.fg("muted", `  ... and ${urlList.length - 5} more`));
				}
			}
			if (mode && mode !== "readable") {
				lines.push(theme.fg("dim", "  mode: ") + theme.fg("warning", mode));
			}
			if (timestamp) {
				lines.push(theme.fg("dim", "  timestamp: ") + theme.fg("warning", timestamp));
			}
			if (typeof frames === "number") {
				lines.push(theme.fg("dim", "  frames: ") + theme.fg("warning", String(frames)));
			}
			if (prompt) {
				const display = prompt.length > 250 ? prompt.slice(0, 247) + "..." : prompt;
				lines.push(theme.fg("dim", "  prompt: ") + theme.fg("muted", `"${display}"`));
			}
			if (model) {
				lines.push(theme.fg("dim", "  model: ") + theme.fg("warning", model));
			}
			if (answerModel) {
				lines.push(theme.fg("dim", "  answer model: ") + theme.fg("warning", answerModel));
			}
			if (auth !== undefined) {
				lines.push(theme.fg("dim", "  auth: ") + theme.fg("warning", auth === true ? "true" : auth));
			}
			return new Text(lines.join("\n"), 0, 0);
		},

		renderResult(result, { expanded, isPartial }, theme) {
			const details = result.details as {
				urlCount?: number;
				successful?: number;
				totalChars?: number;
				error?: string;
				title?: string;
				truncated?: boolean;
				responseId?: string;
				phase?: string;
				progress?: number;
				hasImage?: boolean;
				imageCount?: number;
				prompt?: string;
				timestamp?: string;
				frames?: number;
				duration?: number;
			};

			if (isPartial) {
				const progress = details?.progress ?? 0;
				const bar = "\u2588".repeat(Math.floor(progress * 10)) + "\u2591".repeat(10 - Math.floor(progress * 10));
				return new Text(theme.fg("accent", `[${bar}] ${details?.phase || "fetching"}`), 0, 0);
			}

			if (details?.error) {
				const fd = details as typeof details & { urls?: string[] };
				const extras: string[] = [];
				if (typeof fd.urlCount === "number" || typeof fd.successful === "number") {
					extras.push(`urls: ${fd.successful ?? 0}/${fd.urlCount ?? 0} succeeded`);
				}
				if (fd.responseId) extras.push(`response id: ${fd.responseId}`);
				if (fd.urls && fd.urls.length > 0) {
					for (const u of fd.urls.slice(0, 8)) extras.push(`  \u25b8 ${u}`);
					if (fd.urls.length > 8) extras.push(`  ... and ${fd.urls.length - 8} more`);
				}
				const plan = buildSearchErrorPlan({ error: details.error, extraLines: extras });
				if (plan) return renderSearchErrorPlan(plan, expanded, theme);
				return new Text(theme.fg("error", `Error: ${details.error}`), 0, 0);
			}

			if (details?.urlCount === 1) {
				const title = details?.title || "Untitled";
				const imgCount = details?.imageCount ?? (details?.hasImage ? 1 : 0);
				const imageBadge = imgCount > 1
					? theme.fg("accent", ` [${imgCount} images]`)
					: imgCount === 1
						? theme.fg("accent", " [image]")
						: "";
				let statusLine = theme.fg("success", title) + theme.fg("muted", ` (${details?.totalChars ?? 0} chars)`) + imageBadge;
				if (details?.truncated) {
					statusLine += theme.fg("warning", " [truncated]");
				}
				if (typeof details?.duration === "number") {
					statusLine += theme.fg("muted", ` | ${formatSeconds(Math.floor(details.duration))} total`);
				}
				const textContent = result.content.find((c) => c.type === "text")?.text || "";
				if (!expanded) {
					const brief = textContent.length > 200 ? textContent.slice(0, 200) + "..." : textContent;
					return new Text(statusLine + "\n" + theme.fg("dim", brief), 0, 0);
				}
				const lines = [statusLine];
				if (details?.prompt) {
					const display = details.prompt.length > 250 ? details.prompt.slice(0, 247) + "..." : details.prompt;
					lines.push(theme.fg("dim", `  prompt: "${display}"`));
				}
				if (details?.timestamp) {
					lines.push(theme.fg("dim", `  timestamp: ${details.timestamp}`));
				}
				if (typeof details?.frames === "number") {
					lines.push(theme.fg("dim", `  frames: ${details.frames}`));
				}
				const preview = textContent.length > 500 ? textContent.slice(0, 500) + "..." : textContent;
				lines.push(theme.fg("dim", preview));
				return new Text(lines.join("\n"), 0, 0);
			}

			const countColor = (details?.successful ?? 0) > 0 ? "success" : "error";
			const statusLine = theme.fg(countColor, `${details?.successful}/${details?.urlCount} URLs`) + theme.fg("muted", getSearchContentEnabled ? " (content stored)" : " (content fetched)");
			if (!expanded) {
				return new Text(statusLine, 0, 0);
			}
			const textContent = result.content.find((c) => c.type === "text")?.text || "";
			const preview = textContent.length > 500 ? textContent.slice(0, 500) + "..." : textContent;
			return new Text(statusLine + "\n" + theme.fg("dim", preview), 0, 0);
		},
	});

	if (getSearchContentEnabled) {
		const maxInlineContentChars = getMaxInlineContentChars(initConfig);
		pi.registerTool({
		name: toolNames.getSearchContent,
		label: "Get Search Content",
		description: `Page through or search stored content from ${storedContentSources} by responseId.`,
		promptSnippet:
			`Read stored content from ${storedContentSources}; findText finds passages without paging.`,
		parameters: Type.Object({
			responseId: Type.String(),
			query: Type.Optional(Type.String()),
			queryIndex: Type.Optional(Type.Integer({ minimum: 0 })),
			url: Type.Optional(Type.String()),
			urlIndex: Type.Optional(Type.Integer({ minimum: 0 })),
			offset: Type.Optional(Type.Integer({ minimum: 0 })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: maxInlineContentChars, description: "Characters, default the maximum" })),
			findText: Type.Optional(Type.Union([
				Type.String({ minLength: 1, maxLength: 500 }),
				Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { minItems: 1, maxItems: 10 }),
			], { description: "Find passages instead of paging" })),
			findMode: Type.Optional(StringEnum(["exact", "case-insensitive", "fuzzy"])),
		}),
		exposure: toolExposure,

		async execute(_toolCallId, rawParams): Promise<AgentToolResult<Record<string, unknown>>> {
			return markToolError(await core.getSearchContent(rawParams));
		},

		renderCall(args, theme) {
			const { responseId, query, queryIndex, url, urlIndex, offset, findText } = args as {
				responseId: string;
				query?: string;
				queryIndex?: number;
				url?: string;
				urlIndex?: number;
				offset?: number;
				findText?: string | string[];
			};
			let target = "";
			if (query) target = `query="${query}"`;
			else if (queryIndex !== undefined) target = `queryIndex=${queryIndex}`;
			else if (url) target = url.length > 30 ? url.slice(0, 27) + "..." : url;
			else if (urlIndex !== undefined) target = `urlIndex=${urlIndex}`;
			if (offset !== undefined) target += target ? ` @ ${offset}` : `offset=${offset}`;
			if (findText !== undefined) {
				const queries = Array.isArray(findText) ? findText : [findText];
				target += `${target ? " · " : ""}find ${queries.length}`;
			}
			return new Text(theme.fg("toolTitle", theme.bold("get_content ")) + theme.fg("accent", target || responseId.slice(0, 8)), 0, 0);
		},

		renderResult(result, { expanded }, theme) {
			const details = result.details as {
				error?: string;
				query?: string;
				url?: string;
				title?: string;
				resultCount?: number;
				contentLength?: number;
				offset?: number;
				returnedChars?: number;
				nextOffset?: number | null;
				matchCount?: number;
				returnedMatches?: number;
			};

			if (details?.error) {
				const extras: string[] = [];
				if (details.query) extras.push(`query: ${details.query}`);
				if (details.url) extras.push(`url: ${details.url}`);
				else if (details.title) extras.push(`resource: ${details.title}`);
				const plan = buildSearchErrorPlan({ error: details.error, extraLines: extras });
				if (plan) return renderSearchErrorPlan(plan, expanded, theme);
				return new Text(theme.fg("error", `Error: ${details.error}`), 0, 0);
			}

			let statusLine: string;
			if (typeof details?.matchCount === "number") {
				statusLine = theme.fg("success", details?.title || details?.query || "Content") + theme.fg("muted", ` (${details.matchCount} matches, ${details.returnedMatches ?? 0} shown)`);
			} else if (details?.query) {
				statusLine = theme.fg("success", `"${details.query}"`) + theme.fg("muted", ` (${details.resultCount} results)`);
			} else {
				const start = details?.offset ?? 0;
				const returned = details?.returnedChars ?? details?.contentLength ?? 0;
				const end = start + returned;
				const slice = details?.nextOffset !== undefined || start > 0
					? `, showing ${start}-${end}`
					: "";
				statusLine = theme.fg("success", details?.title || "Content") + theme.fg("muted", ` (${details?.contentLength ?? 0} chars${slice})`);
			}

			if (!expanded) {
				return new Text(statusLine, 0, 0);
			}

			const textContent = result.content.find((c) => c.type === "text")?.text || "";
			const preview = textContent.length > 500 ? textContent.slice(0, 500) + "..." : textContent;
			return new Text(statusLine + "\n" + theme.fg("dim", preview), 0, 0);
		},
	});
	}

	// Deferred tools are never declared on registration, so web_enable must stay the model's route
	// to them: auto's eager path would leave a session with neither the tools nor the loader.
	// "none" skips it on purpose: codemode scripts and tool_search still reach deferred tools.
	if (toolActivation !== "eager" && toolActivation !== "none") registerWebToolActivation(pi, [
		...(webSearchEnabled ? [{ name: toolNames.webSearch, capability: "search" as const }] : []),
		...(sourceCheckEnabled ? [{ name: toolNames.sourceCheck, capability: "source-check" as const }] : []),
		...(fetchContentEnabled ? [{ name: toolNames.fetchContent, capability: "fetch" as const }] : []),
		...(getSearchContentEnabled ? [{ name: toolNames.getSearchContent, capability: "stored-content" as const }] : []),
	], toolExposure === "deferred" ? "dynamic" : toolActivation);
}
