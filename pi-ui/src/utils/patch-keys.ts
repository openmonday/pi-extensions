/**
 * Single source of truth for ccstyle patch ownership and cross-module coordination keys.
 *
 * All keys use `Symbol.for` (global symbol registry) so a new module instance after `/reload`
 * receives the exact same symbol — essential for identifying and handing over patch ownership
 * across reloads. Never replace these `Symbol.for` calls with module-local `Symbol()`.
 *
 * Two categories:
 * 1. `globalThis` slots: installing writes `host[KEY] = patch`; disposing deletes conditionally by ownership.
 * 2. Instance/function markers: tag patch wrappers or component instances on a symbol property for cross-module lookup.
 *
 * `PatchRegistry` wraps category 1 into an ownership-checked install/dispose lifecycle;
 * underlying storage remains `globalThis[symbol]`, so external code (and tests) reading `globalThis` directly still work.
 */

// ── Patch metadata (diagnostics): name `updateContent` wrappers so the patch chain can be printed ──
export const PATCH_NAME_KEY = Symbol.for("pi.ccstyle.patch-name");

// ── compact / compact-thinking coordination ──
export const COMPACT_MODE_PATCH_KEY = Symbol.for("pi.ccstyle.compact-mode-patch");
export const COMPACT_THINKING_PATCH_KEY = Symbol.for("pi.ccstyle.compact-thinking-update");
export const PROTOTYPE_ORIGINAL_KEY = Symbol.for("pi.ccstyle.prototype-original");
export const COMPACT_THINKING_OWNER = Symbol.for("pi.ccstyle.compact-thinking-owner");

// ── assistant expand state (instance markers) ──
export const ASSISTANT_SET_EXPANDED_KEY = Symbol.for("pi.ccstyle.compact-assistant-set-expanded");
export const ASSISTANT_TOGGLE_ROUND_KEY = Symbol.for("pi.ccstyle.compact-assistant-toggle-round");
export const ASSISTANT_REENTRY_KEY = Symbol.for("pi.ccstyle.compact-assistant-reentry");

// ── tool render patches ──
export const GLOBAL_TOOL_RENDER_PATCH = Symbol.for("pi.ccstyle.global-tool-render-patch");
export const COMPONENT_TOOL_RENDER_MODE = Symbol.for("pi.ccstyle.component-tool-render-mode");
export const TOOL_EXPANDED_BACKGROUND_PATCH = Symbol.for(
	"pi.ccstyle.tool-expanded-background-patch",
);
// write ownership: checked once at registration time to decide whether to provide rich diff at render time.
export const WRITE_OWNERSHIP_SLOT = Symbol.for("pi.ccstyle.write-ownership");

// ── message component patches ──
export const MESSAGE_DISPLAY_PATCH = Symbol.for("pi.ccstyle.message-display-patch");
// Slot stores current patch; the same symbol is also attached to the lookup method and emitted renderers.
export const SUBAGENT_NOTIFICATION_RENDERER_PATCH = Symbol.for(
	"pi.ccstyle.subagent-notification-renderer-patch",
);

// ── plain ❯ on user messages ──
export const USER_MESSAGE_PATCH = Symbol.for("pi.ccstyle.user-message-patch");
export const PROMPT_GLYPH_FACTORY = Symbol.for("pi.ccstyle.prompt-glyph-factory");

// ── dotted assistant paragraphs (wrapped outside compact-mode; torn down first) ──
export const ASSISTANT_DOTTED_PATCH = Symbol.for("pi.ccstyle.assistant-dotted-patch");

// ── streaming render throttle (outermost layer; coalesces intermediate message_update frames) ──
export const STREAM_THROTTLE_PATCH = Symbol.for("pi.ccstyle.stream-throttle-patch");

// ── Markdown code block framing ──
export const CODE_BLOCK_PATCH = Symbol.for("pi.ccstyle.code-block-patch");

// ── tool grouping ──
export const TOOL_GROUPING_PATCH_KEY = Symbol.for("pi.ccstyle.tool-grouping-patch");
export const TOOL_GROUPING_PARENT_KEY = Symbol.for("pi.ccstyle.tool-grouping-parent");
export const TOOL_GROUPING_GENERATION_KEY = Symbol.for("pi.ccstyle.tool-grouping-generation");

// ── regular main-screen render patch ──
export const MAIN_SCREEN_DO_RENDER_PATCH = Symbol.for("pi.ccstyle.main-screen-do-render-patch");

// ── fullscreen sticky user message header ──
export const STICKY_PROMPT_MARKER_PATCH = Symbol.for("pi.ccstyle.sticky-prompt-marker-patch");
export const STICKY_PROMPT_FRAME_PATCH = Symbol.for("pi.ccstyle.sticky-prompt-frame-patch");
export const STICKY_PROMPT_STATE_SLOT = Symbol.for("pi.ccstyle.sticky-prompt-state");

// ── mouse interaction ──
export const TOOL_MOUSE_OWNER_KEY = Symbol.for("pi.ccstyle.tool-mouse-owner");
export const TOOL_MOUSE_TUI_SLOT = Symbol.for("pi.ccstyle.tool-mouse-tui");
export const SCROLL_BUTTON_STATE_SLOT = Symbol.for("pi.ccstyle.scroll-button-state");
export const OFFICIAL_SCROLL_TO_END_KEY = Symbol.for("pi.ccstyle.official-scroll-to-end");
export const FLUSH_DOCKED_BASH_PATCH = Symbol.for("pi.ccstyle.flush-docked-bash-patch");
export const EARLY_STARTUP_HEADER_PATCH = Symbol.for("pi.ccstyle.early-startup-header-patch");
export const EARLY_STARTUP_HEADER_SWAP_KEY = Symbol.for("pi.ccstyle.early-startup-header-swap");
export const TOOL_HOVER_STATE_KEY = Symbol.for("pi.ccstyle.tool-hover-state");
export const CLEAN_COPY_PATCH = Symbol.for("pi.ccstyle.clean-copy-patch");

// ── transcript right-edge gutter inset ──
export const TRANSCRIPT_GUTTER_PATCH_KEY = Symbol.for("pi.ccstyle.transcript-gutter-patch");
export const TRANSCRIPT_GUTTER_SLOTS = Symbol.for("pi.ccstyle.transcript-gutter-slots");

// ── rich diff component marker ──
export const RICH_DIFF_COMPONENT = Symbol.for("pi.ccstyle.rich-diff-component");

// ── patch chain ownership coordination (cross-extension patch collision detection) ──
/**
 * Every `updateContent` wrapper installed by this extension must carry a `PATCH_NAME_KEY`.
 * If an external extension (pi-open-tui / pi-ui-extension / pi-diff, etc.) adds another
 * layer on the same prototype, it has neither our name nor our `PROTOTYPE_ORIGINAL_KEY`
 * chain — using both keys lets us distinguish our chain from foreign wrappers and warn
 * proactively at `session_start` before users have to run `/ccstyle diag`.
 */
export const OWN_PATCH_NAMES: ReadonlySet<string> = new Set([
	"stream-throttle",
	"dotted",
	"compact",
	"compact-thinking",
]);

/** Determine whether a function is an `updateContent` wrapper installed by this extension. */
export function isOwnPatch(fn: unknown): boolean {
	const name = (fn as any)?.[PATCH_NAME_KEY];
	return typeof name === "string" && OWN_PATCH_NAMES.has(name);
}

// ── PatchRegistry: unified ownership lifecycle ──

/**
 * Reader/writer for patch slots on `host`. Consolidates scattered
 * `host[KEY] = patch` / `if (host[KEY] === patch) delete host[KEY]` patterns
 * into an ownership-aware install/dispose lifecycle:
 *
 * - install: overwrite and return the replaced previous value (does not automatically
 *   invalidate the previous value — some installers need to read it to chain downstream
 *   methods and decide how to inactivate).
 * - dispose: ownership-guarded delete — removes only when slot `=== value`, preventing
 *   an old module from deleting a new module's patch after `/reload`.
 * - owns: check whether the slot is still held by a given value (reference equality).
 * - ensure: lazy state slot (`??=` semantics) for unowned cross-module shared state.
 */
export class PatchRegistry {
	readonly host: Record<PropertyKey, unknown>;

	constructor(
		host: Record<PropertyKey, unknown> = globalThis as unknown as Record<PropertyKey, unknown>,
	) {
		this.host = host;
	}

	/** Read current value from slot. */
	get<T = unknown>(key: symbol): T | undefined {
		return this.host[key] as T | undefined;
	}

	/** Whether the slot is still held by `value` (reference equality). */
	owns(key: symbol, value: unknown): boolean {
		return this.host[key] === value;
	}

	/** Overwrite slot and return the previous value; does not auto-invalidate the old value. */
	install<T = unknown>(key: symbol, value: T): T | undefined {
		const previous = this.host[key] as T | undefined;
		this.host[key] = value;
		return previous;
	}

	/** Ownership-guarded delete: removes only when slot `=== value`. Returns whether deleted. */
	dispose(key: symbol, value: unknown): boolean {
		if (!this.owns(key, value)) return false;
		delete this.host[key];
		return true;
	}

	/** Lazy slot: when null/undefined, initialize with `init()` and cache it. */
	ensure<T>(key: symbol, init: () => T): T {
		const current = this.host[key];
		if (current !== null && current !== undefined) return current as T;
		const value = init();
		this.host[key] = value;
		return value;
	}

	/** Unconditionally delete slot (ignoring ownership). Returns whether key was present and deleted. */
	delete(key: symbol): boolean {
		if (!(key in this.host)) return false;
		delete this.host[key];
		return true;
	}
}

/** Global singleton: host fixed to `globalThis`, stable across `/reload` and jiti reloads. */
export const patchRegistry = new PatchRegistry();
