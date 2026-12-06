import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * agent_id -> spawn info, used by tool card headers to replace UUIDs with subagent titles.
 *
 * Data sources (in decreasing order of precision):
 * 1. `subagents:created` event `{ id, type, description }` (tintinweb convention; retained by fork);
 * 2. `session_start` backfill: scan historical `toolResult` entries (Agent spawn output contains
 *    adjacent `Agent ID:` / `Description:` lines, and `details` has structured fields) — covers
 *    resumed sessions whose spawns occurred before this process started.
 * Avoids scanning transcript components: events provide exact mappings and backfill acts as fallback.
 * Process-wide bounded cache, no session-switch cleanup needed (IDs are globally unique; old entries are harmless).
 */

export type AgentSpawnInfo = {
	type: string;
	description: string;
};

const byId = new Map<string, AgentSpawnInfo>();
const MAX_ENTRIES = 300;

export function recordAgentSpawn(id: unknown, type: unknown, description: unknown): void {
	if (typeof id !== "string" || id.length === 0) return;
	if (byId.size >= MAX_ENTRIES) {
		const oldest = byId.keys().next();
		if (!oldest.done) byId.delete(oldest.value);
	}
	byId.set(id, {
		type: typeof type === "string" ? type : "",
		description: typeof description === "string" ? description : "",
	});
}

/** Returns title if mapped (`description` preferred, then `type`), or `undefined` to fall back to short ID. */
export function resolveAgentTitle(agentId: string): string | undefined {
	const info = byId.get(agentId);
	if (!info) return undefined;
	return info.description || info.type || undefined;
}

/** For tests/reloads; do not clear during normal operation (resumed sessions still need old ID mappings). */
export function clearAgentTitles(): void {
	byId.clear();
}

const AGENT_ID_RE = /Agent ID:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{3})/i;
const DESCRIPTION_RE = /Description:\s*([^\n]+)/;
const MAX_BACKFILL_ENTRIES = 3000;
const MAX_BACKFILL_CHARS = 500_000;

function nonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/** Extract `(id, description)` from Agent spawn result body: adjacent lines, both required. */
function parseSpawnResultText(text: string): { id: string; description: string } | undefined {
	if (!nonEmptyString(text)) return undefined;
	const id = AGENT_ID_RE.exec(text)?.[1];
	const description = DESCRIPTION_RE.exec(text)?.[1]?.trim();
	if (!id || !description) return undefined;
	return { id, description };
}

function textItemsOf(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const out: string[] = [];
	for (const item of value) {
		if (item && typeof item === "object" && (item as any).type === "text") {
			const text = (item as any).text;
			if (typeof text === "string" && text) out.push(text);
		}
	}
	return out;
}

/**
 * Backfill: scan session entries to recover mappings from historical Agent spawn results.
 * Pure & fault-tolerant (skips unexpected shapes); caller/constants cap scanned entries.
 */
export function backfillAgentTitles(entries: readonly unknown[]): number {
	let found = 0;
	let chars = 0;
	const scanned =
		entries.length > MAX_BACKFILL_ENTRIES ? entries.slice(-MAX_BACKFILL_ENTRIES) : entries;
	for (const raw of scanned) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as any;
		const message = entry.message ?? entry;
		if (message?.role !== undefined && message.role !== "toolResult") continue;
		// Prefer structured details (`displayName`/`description`/`agentId` share source with text body).
		const details = message?.details;
		if (details && typeof details === "object") {
			const id = details.agentId;
			const description =
				(typeof details.description === "string" && details.description) ||
				(typeof details.displayName === "string" && details.displayName) ||
				"";
			if (typeof id === "string" && id && description) {
				if (!byId.has(id)) {
					recordAgentSpawn(id, details.subagentType, description);
					found++;
				}
				continue;
			}
		}
		for (const text of textItemsOf(message?.content)) {
			if (chars + text.length > MAX_BACKFILL_CHARS) return found;
			chars += text.length;
			const parsed = parseSpawnResultText(text);
			if (parsed && !byId.has(parsed.id)) {
				recordAgentSpawn(parsed.id, undefined, parsed.description);
				found++;
			}
		}
	}
	return found;
}

export function registerAgentTitles(pi: ExtensionAPI): void {
	(pi.on as (name: string, handler: (event: any) => void) => void)("subagents:created", (event) => {
		recordAgentSpawn(event?.id, event?.type, event?.description);
	});
	(pi.on as (name: string, handler: (event: any, ctx: any) => void) => void)(
		"session_start",
		(_event, ctx) => {
			try {
				const branch = ctx?.sessionManager?.getBranch?.();
				if (Array.isArray(branch)) backfillAgentTitles(branch);
			} catch {
				// Fall back to event stream if branch is unavailable; titles fall back to short IDs.
			}
		},
	);
}
