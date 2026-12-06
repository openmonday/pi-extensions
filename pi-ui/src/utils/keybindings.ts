/**
 * Unified source for key hints and key matching.
 *
 * Starting in pi 1.5.0, `keyText()` / `keyHint()` are provided in the render context
 * and `KeybindingsManager` is injected into `ctx.ui.custom()` and editor factories
 * (docs/extensions.md "Keybinding Hints"). An extension's own import may not see
 * the user's `keybindings.json`, so prefer the injected instances and fall back to
 * `getKeybindings()` only where no injection point exists (e.g. prototype-patched thinking hints).
 */
import { getKeybindings } from "@earendil-works/pi-tui";

export type KeybindingsLike = {
	getKeys(id: string): string[];
	matches(data: string, id: string): boolean;
};

type KeyTextSource = (id: string) => string;

let injectedManager: KeybindingsLike | undefined;
let injectedKeyText: KeyTextSource | undefined;

function isManager(value: unknown): value is KeybindingsLike {
	const candidate = value as KeybindingsLike | undefined;
	return (
		Boolean(candidate) &&
		typeof candidate?.getKeys === "function" &&
		typeof candidate?.matches === "function"
	);
}

/** Record pi's injected KeybindingsManager; ignore if shape does not match. */
export function setInjectedKeybindings(value: unknown): void {
	if (isManager(value)) injectedManager = value;
}

/** Record `context.keyText` from the render context; ignore if not a function. */
export function setInjectedKeyText(value: unknown): void {
	if (typeof value === "function") injectedKeyText = value as KeyTextSource;
}

/** Active keybindings manager: prefers injected instance, falling back to process-resolved pi. */
export function keybindings(): KeybindingsLike {
	return injectedManager ?? getKeybindings();
}

function formatKeyPart(part: string, capitalize = false): string {
	// Matches pi's built-in keybinding-hints: display `alt` as `option` on macOS
	const display = process.platform === "darwin" && part.toLowerCase() === "alt" ? "option" : part;
	return capitalize ? display.charAt(0).toUpperCase() + display.slice(1) : display;
}

/** Format a literal key string (e.g. `"ctrl+o"`) into display text. */
export function formatKeyText(key: string, options?: { capitalize?: boolean }): string {
	const capitalize = options?.capitalize === true;
	return key
		.split("/")
		.map((part) =>
			part
				.split("+")
				.map((piece) => formatKeyPart(piece, capitalize))
				.join("+"),
		)
		.join("/");
}

/** Key display text: honors pi's injected keyText (including "" when unbound); falls back to local formatting. */
export function keyText(id: string): string {
	if (injectedKeyText) return injectedKeyText(id);
	const keys = keybindings().getKeys(id);
	return keys.length === 0 ? "" : formatKeyText(keys.join("/"));
}

/** Matches pi's keyDisplayText: capitalized initial letter, used for native-style fullscreen overlay buttons. */
export function keyDisplayText(id: string): string {
	return formatKeyText(keyText(id), { capitalize: true });
}
