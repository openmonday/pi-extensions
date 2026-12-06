import {
	BranchSummaryMessageComponent,
	CompactionSummaryMessageComponent,
	SkillInvocationMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { getMethodPrototype } from "../../compat/pi-internals.ts";
import { config } from "../../config/config.ts";
import { walkComponentTree } from "../../utils/component-tree.ts";
import { MESSAGE_DISPLAY_PATCH, patchRegistry } from "../../utils/patch-keys.ts";
import { showMoreHintText } from "./names.ts";
import { TOOL_CARD_BG_SLOT } from "./tool-state.ts";

/**
 * Take over three message components (`<skill>` blocks, compaction summaries,
 * branch summaries): render them in the single-line tool-call style when
 * ccstyle is on (`● Title · hint`), and fall back to native when off.
 *
 * All three share the same shape (Box + markdownTheme + updateDisplay), and
 * constructor / setExpanded / invalidate all go through updateDisplay, so
 * patching one method covers everything. They do not go through
 * ToolExecutionComponent and cannot reuse its prototype patch, so they are
 * managed together here.
 */

/** Latest theme synced from event context (same source as toolGrouping.setTheme). */
let displayTheme: any;

export function setMessageDisplayTheme(theme: any): void {
	displayTheme = theme;
}

/** Shared theme source (ctx.ui.theme) for expanded tool card backgrounds, etc. */
export function getMessageDisplayTheme(): any {
	return displayTheme;
}

type DisplayKind = {
	title(component: any): string;
	body(component: any): string;
};

const SKILL_KIND: DisplayKind = {
	title: (component) => `Skill ${String(component.skillBlock?.name ?? "skill")}`,
	body: (component) => String(component.skillBlock?.content ?? ""),
};

const COMPACTION_KIND: DisplayKind = {
	title: (component) => {
		const before = Number(component.message?.tokensBefore ?? 0);
		return `Compacted from ${before.toLocaleString()} tokens`;
	},
	body: (component) => String(component.message?.summary ?? ""),
};

const BRANCH_KIND: DisplayKind = {
	title: () => "Branch summary",
	body: (component) => String(component.message?.summary ?? ""),
};

function ensureHintHover(component: any): void {
	if (typeof component.setHintHovered === "function") return;
	component.setHintHovered = function (this: any, hovered: boolean) {
		if (this.hintHovered === hovered) return;
		this.hintHovered = hovered;
		this.invalidate?.();
	};
}

function renderCcstyle(component: any, kind: DisplayKind): void {
	const theme = displayTheme;
	if (!theme) return; // Keep native rendering until theme is ready
	if (component.bgFn) component.setBgFn?.(undefined); // Strip gray background to match tool calls
	if (component.paddingY !== 0) {
		component._ccstyleOriginalPaddingY = component.paddingY;
		component.paddingY = 0; // Tool components use paddingY=0; native Box defaults to 1, leaving blank lines above and below
	}
	component.clear();
	ensureHintHover(component);
	const icon = theme.fg("success", "✓"); // Completed message, equivalent to tool success state (semantic theme color)
	const title = theme.fg("toolTitle", kind.title(component));
	if (!component.expanded) {
		const hovered = component.hintHovered === true;
		const hint = `${theme.fg("dim", " · ")}${theme.fg(hovered ? "text" : "dim", showMoreHintText())}`;
		component.addChild(new Text(`${icon} ${title}${hint}`, 0, 0));
		return;
	}
	// Expanded card uses the same background as a successful tool card, with 1-cell padding on all sides.
	component.paddingX = 1;
	component.paddingY = 1;
	if (typeof theme.bg === "function" && typeof component.setBgFn === "function") {
		component.setBgFn((text: string) => theme.bg(TOOL_CARD_BG_SLOT.success, text));
	}
	component.addChild(new Text(`${icon} ${title}`, 0, 0));
	component.addChild(new Spacer(1));
	component.addChild(
		new Markdown(kind.body(component), 0, 0, component.markdownTheme, {
			color: (text: string) => theme.fg("customMessageText", text),
		}),
	);
}

type PatchEntry = {
	prototype: any;
	installed: (...args: any[]) => void;
	original: (...args: any[]) => void;
};

/** Patch `updateDisplay` on the three message components and return a combined dispose (safe across `/reload` chains). */
export function installMessageDisplayRendering(): () => void {
	const previous = patchRegistry.get<{ dispose: () => void }>(MESSAGE_DISPLAY_PATCH);
	if (previous) previous.dispose();
	const patch: { active: boolean; entries: PatchEntry[]; dispose: () => void } = {
		active: true,
		entries: [],
		dispose: () => {},
	};
	const installOne = (ComponentClass: any, kind: DisplayKind): void => {
		const prototype = getMethodPrototype(
			ComponentClass,
			"updateDisplay",
			`message-display:${kind}`,
		);
		// Skip components missing updateDisplay while still taking over the remaining types.
		if (!prototype) return;
		const original = prototype.updateDisplay;
		const installed = function (this: any) {
			if (patch.active && config.mode !== "off") {
				try {
					renderCcstyle(this, kind);
					return;
				} catch {
					// Fall back to native rendering on error
				}
			}
			// Restore paddingY before native fallback so native rendering does not lose vertical padding
			if (this._ccstyleOriginalPaddingY !== undefined) {
				this.paddingY = this._ccstyleOriginalPaddingY;
				delete this._ccstyleOriginalPaddingY;
			}
			original.call(this);
		};
		prototype.updateDisplay = installed;
		patch.entries.push({ prototype, installed, original });
	};
	installOne(SkillInvocationMessageComponent, SKILL_KIND);
	installOne(CompactionSummaryMessageComponent, COMPACTION_KIND);
	installOne(BranchSummaryMessageComponent, BRANCH_KIND);
	patch.dispose = () => {
		patch.active = false;
		for (const entry of patch.entries) {
			if (entry.prototype.updateDisplay === entry.installed) {
				entry.prototype.updateDisplay = entry.original;
			}
		}
		patchRegistry.dispose(MESSAGE_DISPLAY_PATCH, patch);
	};
	patchRegistry.install(MESSAGE_DISPLAY_PATCH, patch);
	return patch.dispose;
}

/** Shared structural signature of the three message components; CustomMessageComponent uses rebuild without updateDisplay and does not match. */
export function isMessageDisplayComponent(value: any): boolean {
	return Boolean(
		value &&
			typeof value === "object" &&
			typeof value.markdownTheme === "object" &&
			typeof value.setExpanded === "function" &&
			typeof value.updateDisplay === "function" &&
			typeof value.clear === "function",
	);
}

/** Walk the current transcript so mounted message components re-render for the active mode (`/ccstyle on|off`). */
export function refreshMessageDisplays(root: any): void {
	walkComponentTree(root, (value: any) => {
		if (isMessageDisplayComponent(value)) {
			value.invalidate?.();
			return false;
		}
	});
}
