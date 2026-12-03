// Repro + guard for the web_search Ctrl+O error-path dead-end (ronin fix).
//
// BEFORE the fix, web_search renderResult early-returned a SINGLE line on the
// error/cancel path (before the collapsed/expanded branch), so Ctrl+O flipped
// `expanded` with zero visible effect and discarded the partial results. This
// test pins the new behavior: errors with extra detail produce an EXPANDABLE
// plan (>1 line, with a "ctrl+o to expand" hint), routed through
// the dep-free buildSearchErrorPlan() that index.ts.renderResult delegates to.
//
// Runner: node --test (matches the package's existing .test.mjs convention).
// Node >= 22.6 imports the .ts source directly (no build step).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { buildSearchErrorPlan } from "../src/tools/render-search-error.ts";

test("plain (non-cancel) error stays a clean single line — no diagnostic noise", () => {
	// A bare argument error has nothing to diagnose; it must NOT sprout fake
	// "browser: unknown" diagnostics. Guards the gating logic in the module.
	const plan = buildSearchErrorPlan({ error: "No query provided" });
	assert.notEqual(plan, null);
	assert.equal(plan.expanded.length, 1, "plain error must be a single line");
	assert.equal(plan.collapsed.length, 0);
	assert.equal(plan.expandHint, null, "plain error must have no expand hint");
});

// --- other tools (fetch_content / get_search_content): the same
// dead-end exists in their renderResults; they now reuse buildSearchErrorPlan via
// extraLines. These pin that non-cancel errors with detail become expandable
// WITHOUT the curator/browser diagnostics (which are web_search-only). ---

test("fetch_content-style error (extras, no cancel) is expandable without browser diagnostics", () => {
	const plan = buildSearchErrorPlan({
		error: "Failed to fetch: https://example.com/x (404)",
		extraLines: ["urls: 1/2 succeeded", "response id: resp_abc", "  \u25b8 https://example.com/x"],
	});
	assert.notEqual(plan, null);
	const expanded = plan.expanded.join("\n");
	assert.ok(plan.expanded.length > 1);
	assert.match(expanded, /urls: 1\/2 succeeded/);
	assert.match(expanded, /resp_abc/);
	// MUST NOT show curator/browser diagnostics for a non-cancel error.
	assert.doesNotMatch(expanded, /browser|cancel reason|queries started/);
	assert.equal(typeof plan.expandHint, "string");
	assert.match(plan.expandHint, /ctrl\+o to expand/i);
});

test("non-search error with extras shows detail without browser diagnostics", () => {
	const plan = buildSearchErrorPlan({
		error: "Exa search failed: connection reset",
		extraLines: ["query: how to use p-limit concurrency"],
	});
	assert.notEqual(plan, null);
	assert.match(plan.expanded.join("\n"), /query: how to use p-limit concurrency/);
	assert.doesNotMatch(plan.expanded.join("\n"), /browser/);
	assert.equal(typeof plan.expandHint, "string");
});

test("error with NO extras and NO cancel stays single-line", () => {
	// e.g. fetch_content with no url — nothing to diagnose.
	const plan = buildSearchErrorPlan({ error: "Some transient error" });
	assert.notEqual(plan, null);
	assert.equal(plan.expanded.length, 1);
	assert.equal(plan.expandHint, null);
});

test("non-error result yields null so the caller falls through to the success renderer", () => {
	assert.equal(buildSearchErrorPlan({ queryCount: 3, totalResults: 9 }), null);
	assert.equal(buildSearchErrorPlan(undefined), null);
	assert.equal(buildSearchErrorPlan(null), null);
});

// --- source-contract guard: index.ts web_search renderResult must DELEGATE to
// buildSearchErrorPlan on the error path (mutation-proof against reverting the
// integration back to the dead-end single-line return). ---
const indexPath = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const indexSrc = readFileSync(indexPath, "utf8");

test("index.ts imports buildSearchErrorPlan and wires it into the web_search error path", () => {
	assert.match(indexSrc, /import \{ buildSearchErrorPlan, type SearchErrorDetails, type SearchErrorPlan \} from "\.\/tools\/render-search-error\.ts";/);
	// The web_search renderResult error branch must call buildSearchErrorPlan.
	// (Mutation: reverting renderResult to `return new Text(error...)` drops this.)
	assert.match(indexSrc, /buildSearchErrorPlan\(details as SearchErrorDetails\)/);
	// the 2 other tools must also delegate to buildSearchErrorPlan (mutation-proof:
	// reverting any of them to the bare single-line drops its buildSearchErrorPlan call).
	// Count call sites: web_search + fetch_content + get_search_content = 3.
	const callSiteCount = (indexSrc.match(/const plan = buildSearchErrorPlan\(/g) || []).length;
	assert.equal(callSiteCount, 3, `expected 3 buildSearchErrorPlan call sites, got ${callSiteCount}`);
	// renderSearchErrorPlan shared renderer is used by all 3.
	const renderCount = (indexSrc.match(/return renderSearchErrorPlan\(plan, expanded, theme\)/g) || []).length;
	assert.equal(renderCount, 3, `expected 3 renderSearchErrorPlan returns, got ${renderCount}`);
});
