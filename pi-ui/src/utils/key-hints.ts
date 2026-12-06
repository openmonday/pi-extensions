/**
 * User-facing shortcut display text: queries pi's official keybindings so hints
 * automatically follow user remappings, falling back to defaults when unbound
 * (e.g. pure rendering tests without a keybindings context).
 */
import { getKeybindings, type Keybinding } from "@earendil-works/pi-tui";

function formatKeyPart(part: string): string {
	// Matches pi's built-in keybinding-hints: display `alt` as `option` on macOS
	if (process.platform === "darwin" && part.toLowerCase() === "alt") return "option";
	// Display normalization: show `escape` as `esc` (historical wording), while reflecting remaps.
	if (part.toLowerCase() === "escape") return "esc";
	return part;
}

/** Preferred display text for the given action; falls back to `fallback` when unbound. */
export function shortcutText(action: Keybinding, fallback: string): string {
	let keys: string[] = [];
	try {
		keys = getKeybindings().getKeys(action);
	} catch {
		// No keybinding context (e.g. pure-function tests): use fallback directly.
	}
	if (keys.length === 0) return fallback;
	return keys
		.join("/")
		.split("/")
		.map((part) => part.split("+").map(formatKeyPart).join("+"))
		.join("/");
}

/** Tool card expand key (`app.tools.expand`); default `ctrl+o`. */
export function expandShortcutText(): string {
	return shortcutText("app.tools.expand", "ctrl+o");
}

/** Interrupt key (`app.interrupt`); default `esc`. */
export function interruptShortcutText(): string {
	return shortcutText("app.interrupt", "esc");
}

/** Select cancel key (`tui.select.cancel`); default `esc` (take first when multiple bindings exist to save columns). */
export function selectCancelShortcutText(): string {
	return shortcutText("tui.select.cancel", "esc").split("/")[0] ?? "esc";
}

/** Capitalize initial letter (keeps historical casing in footer and sentence hints). */
export function capitalizeKey(text: string): string {
	return text.length === 0 ? text : text[0]!.toUpperCase() + text.slice(1);
}
