/**
 * Pure render plan (plain strings, no theme) for tool error results, so Ctrl+O
 * (app.tools.expand) reveals extra diagnostic lines instead of a dead-end single line.
 * index.ts renderResult applies theme colors and builds Text/Box components.
 */

export interface SearchErrorDetails {
	error?: string;
	/** Extra diagnostic lines (e.g. URLs, response id), shown in the expanded view. */
	extraLines?: string[];
}

export interface SearchErrorPlan {
	/** Full diagnostic block, shown when expanded (Ctrl+O). */
	expanded: string[];
	/** Short preview lines, shown under the headline when collapsed. */
	collapsed: string[];
	/** The "... (N more lines, ctrl+o to expand)" hint, or null if nothing is hidden. */
	expandHint: string | null;
}

function truncate(text: string, max: number): string {
	return text.length > max ? text.slice(0, max - 1) + "\u2026" : text;
}

/** Returns null when `details` carries no error, so the caller uses the normal renderer. */
export function buildSearchErrorPlan(details: SearchErrorDetails | undefined | null): SearchErrorPlan | null {
	if (!details?.error) return null;
	const headline = details.error;
	const extras = details.extraLines ?? [];
	// A bare argument error (e.g. "No URL provided") stays a single line.
	if (extras.length === 0) return { expanded: [headline], collapsed: [], expandHint: null };

	const expanded = [headline, "", "Details:", ...extras.map(e => `  ${e}`)];
	const collapsed = extras.slice(0, 2).map(e => truncate(e, 100));
	const hiddenLines = Math.max(0, expanded.length - (1 + collapsed.length));
	const expandHint = hiddenLines > 0
		? `... (${hiddenLines} more lines, ${expanded.length} total, ctrl+o to expand)`
		: null;
	return { expanded, collapsed, expandHint };
}
