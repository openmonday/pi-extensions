import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { config } from "./config/config.ts";
import agentSummary from "./feature/agent-summary/index.ts";
import { installCompactThinking } from "./feature/thinking/compact.ts";
import context from "./feature/context.ts";
import { registerAgentTitles } from "./feature/agent-titles.ts";
import { installFlushDockedBash } from "./feature/shell/flush-docked-bash.ts";
import { applyPromptEditor } from "./feature/shell/prompt-editor.ts";
import piStartupHeader, { installEarlyStartupHeader } from "./feature/shell/startup-header.ts";
import workingMessage from "./feature/shell/working-message.ts";
import workingRow from "./feature/shell/working-row.ts";
import claudeCodeStyle, { getCompactThinkingConfig } from "./renderer/index.ts";

export default function (pi: ExtensionAPI): void {
	// shell chrome
	installFlushDockedBash();
	installEarlyStartupHeader();
	piStartupHeader(pi);
	if (config.enableWorkingMessage) {
		workingMessage(pi);
		// 0.85+ embeds the spinner in the editor border; disable embedding to restore a standalone working row.
		workingRow(pi);
	}

	// Prompt ❯ prefix: wrap any existing editor (pi-trans, etc.). Deferred one tick so editors that
	// other extensions install synchronously in their own session_start land first, whatever the
	// load order; pi-trans only installs into an empty slot and would otherwise be locked out.
	let session = 0;
	pi.on("session_start", (_event, ctx) => {
		const token = ++session;
		setTimeout(() => {
			if (token === session) applyPromptEditor(ctx);
		}, 0);
	});

	// render stack: pass thinking controller directly to style as a query source
	claudeCodeStyle(pi, undefined, installCompactThinking(pi, getCompactThinkingConfig()));

	// features
	if (config.enableContextCommand) context(pi);
	// agent_id -> title map (avoid showing raw UUIDs on subagent tool cards).
	registerAgentTitles(pi);
	if (config.enableAgentSummary) agentSummary(pi);
}
