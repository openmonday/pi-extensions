/**
 * Fullscreen selection clean-copy patch.
 *
 * Official TuiAltScreen copy pipeline:
 *   copySelectionToClipboard() → getActiveSelectionText() → copyTextToClipboard(text)
 * Wraps the outermost layer: runs `cleanCopiedText` on the plain text before
 * delegating to `copyTextToClipboard` (host clipboard + "Copied!" flash).
 *
 * Affects fullscreen mouse selection only; regular mode selection is handled by the terminal emulator.
 * `config.cleanCopy` is read at call time so `/ccstyle` toggles take effect immediately.
 */
import { TuiAltScreen } from "@earendil-works/pi-tui";
import { config } from "../../config/config.ts";
import { cleanCopiedText } from "../../utils/clean-copy.ts";
import { CLEAN_COPY_PATCH, patchRegistry } from "../../utils/patch-keys.ts";

type CopyPatch = {
	active: boolean;
	original: (this: any, ...args: unknown[]) => unknown;
	installed: (this: any, ...args: unknown[]) => unknown;
};

/** Install idempotently: reuse the previous original across /reload to avoid double wrapping. */
export function installCleanCopy(): void {
	const prototype = (TuiAltScreen as unknown as { prototype?: Record<string, unknown> })?.prototype;
	if (!prototype || typeof prototype.copySelectionToClipboard !== "function") return;

	const previous = patchRegistry.get<CopyPatch>(CLEAN_COPY_PATCH);
	if (previous) previous.active = false;
	const original =
		previous && prototype.copySelectionToClipboard === previous.installed
			? previous.original
			: (prototype.copySelectionToClipboard as CopyPatch["original"]);

	const patch: CopyPatch = {
		active: true,
		original,
		installed(this: any, ...args: unknown[]) {
			if (!patch.active || !config.cleanCopy) return original.apply(this, args);
			let text: string | undefined;
			try {
				text = this.getActiveSelectionText?.();
			} catch {
				text = undefined;
			}
			if (!text) return original.apply(this, args);
			const cleaned = cleanCopiedText(text);
			if (!cleaned) return false;
			if (typeof this.copyTextToClipboard !== "function") return original.apply(this, args);
			return this.copyTextToClipboard(cleaned);
		},
	};
	prototype.copySelectionToClipboard = patch.installed;
	patchRegistry.install(CLEAN_COPY_PATCH, patch);
}
