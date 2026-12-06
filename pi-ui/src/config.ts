/**
 * The whole settings surface: five switches, no panel, no persistence beyond Pi settings.
 *
 * Values come from Pi's own settings file (`pi-ui` key) so nothing bespoke has to be
 * maintained here: `pi.getSettings()` is read once at session start.
 */

export type Options = {
	/** Claude Code style startup header with the animated moon-and-cat mascot. */
	header: boolean;
	/** Two line footer: path · branch · model, then tokens · context gauge · cost. */
	footer: boolean;
	/** `❯ ` prompt prefix and two column hanging indent for wrapped input rows. */
	editorPrefix: boolean;
	/** Animate the mascot and the working indicator (off = static frames). */
	animations: boolean;
	/** Claude Code style tool cards: one line call, focused result, unified diff. */
	toolCards: boolean;
	/** Automatically fold consecutive non-diff tool calls into a minimalist `Multiple Tools` tree. */
	toolGrouping: boolean;
	/** Minimalist borderless user messages with `❯ ` prefix matching output & editor style. */
	userMessage: boolean;
	/** Register `/context`. */
	contextCommand: boolean;
};

export const DEFAULT_OPTIONS: Options = {
	header: true,
	footer: true,
	editorPrefix: true,
	animations: true,
	toolCards: true,
	toolGrouping: true,
	userMessage: true,
	contextCommand: true,
};

let current: Options = { ...DEFAULT_OPTIONS };

export const config = {
	get header(): boolean {
		return current.header;
	},
	get footer(): boolean {
		return current.footer;
	},
	get editorPrefix(): boolean {
		return current.editorPrefix;
	},
	get animations(): boolean {
		return current.animations;
	},
	get toolCards(): boolean {
		return current.toolCards;
	},
	get toolGrouping(): boolean {
		return current.toolGrouping;
	},
	get userMessage(): boolean {
		return current.userMessage;
	},
	get contextCommand(): boolean {
		return current.contextCommand;
	},
};

/** Merge partial overrides, ignoring unknown or non-boolean values. */
export function setOptions(overrides: Partial<Record<keyof Options, unknown>> | undefined): Options {
	const next: Options = { ...DEFAULT_OPTIONS };
	for (const key of Object.keys(DEFAULT_OPTIONS) as (keyof Options)[]) {
		const value = overrides?.[key];
		if (typeof value === "boolean") next[key] = value;
	}
	current = next;
	return { ...next };
}

/** Read the `pi-ui` section of Pi settings, optionally applying explicit overrides on top; never throws. */
export function loadOptions(
	settings: unknown,
	overrides?: Partial<Record<keyof Options, unknown>>,
): Options {
	try {
		const section = (settings as { "pi-ui"?: unknown } | undefined)?.["pi-ui"];
		const merged: Partial<Record<keyof Options, unknown>> =
			section && typeof section === "object" ? { ...(section as Record<string, unknown>) } : {};
		if (overrides) {
			for (const [key, value] of Object.entries(overrides)) {
				if (value !== undefined) merged[key as keyof Options] = value;
			}
		}
		return setOptions(merged);
	} catch {
		return setOptions(overrides);
	}
}
