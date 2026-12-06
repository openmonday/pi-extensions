/**
 * Under fullscreen, `!` / `!!` submitted while the agent is streaming dock to `pendingMessages`.
 * Upstream only calls `flushPendingBashComponents` on the next normal submit, leaving completed commands stuck above the input box.
 * Flush once more at the end of `handleBashCommand`.
 */
import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import { getMethodPrototype } from "../../compat/pi-internals.ts";
import { FLUSH_DOCKED_BASH_PATCH, patchRegistry } from "../../utils/patch-keys.ts";

type Patch = {
	active: boolean;
	prototype: any;
	original: (...args: any[]) => unknown;
	installed: (...args: any[]) => unknown;
};

export function installFlushDockedBash(): void {
	const prototype = getMethodPrototype(InteractiveMode, "handleBashCommand", "flush-docked-bash");
	if (!prototype) return;
	const previous = patchRegistry.get<Patch>(FLUSH_DOCKED_BASH_PATCH);
	if (previous) previous.active = false;
	const original =
		previous && prototype.handleBashCommand === previous.installed
			? previous.original
			: prototype.handleBashCommand;
	const patch: Patch = {
		active: true,
		prototype,
		original,
		installed: async function (this: any, ...args: any[]) {
			const result = await original.apply(this, args);
			if (patch.active) this.flushPendingBashComponents();
			return result;
		},
	};
	prototype.handleBashCommand = patch.installed;
	patchRegistry.install(FLUSH_DOCKED_BASH_PATCH, patch);
}
