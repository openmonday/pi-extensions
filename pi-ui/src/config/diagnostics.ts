/**
 * `/ccstyle diag`: collect one-shot diagnostic info for debugging rendering issues
 * into a copyable text report.
 *
 * Read-only diagnostics (mutates no state):
 * - Version / runtime environment
 * - `updateContent` patch chain order (outermost first)
 * - Installation status of each patch slot
 * - Latest drift reported by the compat layer
 * - Footer ownership and config file paths
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { AssistantMessageComponent, VERSION as PI_VERSION } from "@earendil-works/pi-coding-agent";
import { getCompatIssueHistory, PATCH_BETS } from "../compat/pi-internals.ts";
import {
	ASSISTANT_DOTTED_PATCH,
	CODE_BLOCK_PATCH,
	COMPACT_MODE_PATCH_KEY,
	COMPACT_THINKING_PATCH_KEY,
	GLOBAL_TOOL_RENDER_PATCH,
	MAIN_SCREEN_DO_RENDER_PATCH,
	MESSAGE_DISPLAY_PATCH,
	OWN_PATCH_NAMES,
	PATCH_NAME_KEY,
	PROTOTYPE_ORIGINAL_KEY,
	patchRegistry,
	STREAM_THROTTLE_PATCH,
	SUBAGENT_NOTIFICATION_RENDERER_PATCH,
	TOOL_EXPANDED_BACKGROUND_PATCH,
	TOOL_GROUPING_PATCH_KEY,
	TOOL_MOUSE_OWNER_KEY,
	TRANSCRIPT_GUTTER_PATCH_KEY,
	USER_MESSAGE_PATCH,
	WRITE_OWNERSHIP_SLOT,
} from "../utils/patch-keys.ts";
import { CONFIG_PATH, config } from "./config.ts";

function extensionVersion(): string {
	try {
		const path = fileURLToPath(new URL("../../package.json", import.meta.url));
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown };
		return typeof parsed.version === "string" ? parsed.version : "unknown";
	} catch {
		return "unknown";
	}
}

/** Walk `PROTOTYPE_ORIGINAL_KEY` to list the current assistant `updateContent` wrapper chain. */
function assistantPatchChain(): string[] {
	const names: string[] = [];
	const seen = new Set<unknown>();
	let current: any = (AssistantMessageComponent.prototype as any).updateContent;
	while (typeof current === "function" && !seen.has(current) && names.length < 16) {
		seen.add(current);
		const name = current[PATCH_NAME_KEY];
		if (typeof name === "string") names.push(name);
		const next = current[PROTOTYPE_ORIGINAL_KEY];
		if (typeof next !== "function" || next === current) break;
		current = next;
	}
	if (names.length === 0) return ["native"];
	names.push("native");
	return names;
}

/**
 * Detect whether a foreign wrapper sits on top of the assistant `updateContent` chain:
 * the outermost function is neither one of our named patches nor any layer we registered.
 * This happens when another UI extension (pi-open-tui / pi-ui-extension / pi-diff...)
 * loads later and takes over rendering, leaving this extension installed but inactive.
 */
export function foreignPatchOnAssistant(): boolean {
	const current: any = (AssistantMessageComponent.prototype as any).updateContent;
	if (typeof current !== "function") return false;
	const name = current[PATCH_NAME_KEY];
	if (typeof name === "string" && OWN_PATCH_NAMES.has(name)) return false;
	// Unnamed function: either native (unpatched) or an external wrapper.
	// Neither native `updateContent` nor external wrappers carry our keys.
	// Distinguish them by checking whether PATCH_SLOTS has an installed slot:
	// when our patch is installed, the outermost layer must carry PATCH_NAME_KEY;
	// if it does not while our slot is populated, an external wrapper overrode it.
	if (name === undefined && patchRegistry.get(STREAM_THROTTLE_PATCH) !== undefined) return true;
	return false;
}

const PATCH_SLOTS: ReadonlyArray<readonly [string, symbol]> = [
	["compact mode", COMPACT_MODE_PATCH_KEY],
	["compact thinking", COMPACT_THINKING_PATCH_KEY],
	["dotted paragraphs", ASSISTANT_DOTTED_PATCH],
	["stream throttle", STREAM_THROTTLE_PATCH],
	["tool grouping", TOOL_GROUPING_PATCH_KEY],
	["tool render", GLOBAL_TOOL_RENDER_PATCH],
	["message display", MESSAGE_DISPLAY_PATCH],
	["subagent notification", SUBAGENT_NOTIFICATION_RENDERER_PATCH],
	["user message", USER_MESSAGE_PATCH],
	["tool expanded background", TOOL_EXPANDED_BACKGROUND_PATCH],
	["code block", CODE_BLOCK_PATCH],
	["transcript gutter", TRANSCRIPT_GUTTER_PATCH_KEY],
	["main screen do-render", MAIN_SCREEN_DO_RENDER_PATCH],
	["tool mouse owner", TOOL_MOUSE_OWNER_KEY],
	["write ownership", WRITE_OWNERSHIP_SLOT],
];

function footerOwner(): string {
	return "Pi native";
}

function fileState(path: string): string {
	return existsSync(path) ? path : `${path} (missing)`;
}

export function formatDiagnostics(): string {
	const terminalWidth = process.stdout.columns ?? 0;
	const terminalHeight = process.stdout.rows ?? 0;
	const compat = getCompatIssueHistory();
	const lines: string[] = [
		"# ccstyle diag",
		"",
		"## Runtime",
		`- pi-claude-code: ${extensionVersion()}`,
		`- pi-coding-agent: ${PI_VERSION}`,
		`- node: ${process.version}`,
		`- platform: ${process.platform} ${process.arch}`,
		`- terminal: ${terminalWidth || "?"}×${terminalHeight || "?"}`,
		"",
		"## Routing",
		`- style mode: ${config.mode}`,
		`- footer: ${footerOwner()}`,
		`- assistant patch chain: ${assistantPatchChain().join(" → ")}`,
		"",
		"## Config",
		`- main: ${fileState(CONFIG_PATH)}`,
		`- streamThrottleMs: ${config.streamThrottleMs}${config.streamThrottleMs > 0 ? "" : " (off)"}`,
		`- liveToolPreview: ${config.liveToolPreview ? `${config.liveToolPreviewLines} lines` : "off"}`,
		`- diff: ${config.diffViewMode} · ${config.diffIndicatorMode} · ${config.diffPalette}`,
		`- compact thinking: preview ${config.previewLines} lines · summary ${
			config.thinkingLiveSummary ? "on" : "off"
		}`,
		"",
		"## Patches",
	];
	for (const [label, key] of PATCH_SLOTS) {
		lines.push(`- ${label}: ${patchRegistry.get(key) === undefined ? "—" : "installed"}`);
	}
	lines.push("");
	lines.push("## Compatibility");
	if (compat.length === 0) {
		lines.push("- no compat issues reported this session");
	} else {
		for (const issue of compat) lines.push(`- ${issue.feature}: missing ${issue.missing}`);
	}
	// UI extensions known to conflict with our patches (from issues and user reports).
	// Symbol.for slots in patchRegistry let later-loaded extensions override earlier ones,
	// making this extension appear installed but inactive — point users there first.
	lines.push(
		"- known conflicts: pi-open-tui / pi-ui-extension / pi-diff also patch assistant/tool render; " +
			"last-loaded wins. If ccstyle looks inactive, /ccstyle off → /ccstyle on or uninstall the other UI.",
	);
	const foreign = foreignPatchOnAssistant();
	lines.push(
		foreign
			? "- ⚠ foreign wrapper detected on assistant updateContent: another UI extension is last on the chain."
			: "- assistant chain owner: ours",
	);
	lines.push(
		"- pi-paster optional dependency sharp can be skipped with --omit=optional (see README).",
	);
	lines.push("");
	lines.push("## Patch bets (upgrade checklist)");
	for (const bet of PATCH_BETS) {
		lines.push(`- ${bet.feature}: ${bet.source} (${bet.since}+)`);
	}
	return `${lines.join("\n")}\n`;
}
