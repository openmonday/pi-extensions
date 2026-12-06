/**
 * Nerd Font availability probe: determines `footerNerdIcons: "auto"`.
 *
 * Follows `has-nerd-font` (sargunv, MIT) two-tier detection:
 * 1. Explicit `NERD_FONT=1|0` override;
 * 2. Terminal allowlist — terminals with built-in Nerd Font Symbols fallback
 *    (Ghostty / WezTerm / Kitty bundle symbols-only fonts; iTerm2 / Windows
 *    Terminal / VS Code / macOS Terminal.app do not).
 *
 * Result is cached in-process; bypassed when `footerNerdIcons` is `true`/`false`.
 */

/** Terminal identifiers that bundle (or include in default fallback) Nerd Font Symbols. */
const NERD_FONT_TERMINALS = new Set([
	"ghostty",
	"wezterm",
	"kitty",
	"alacritty", // Community builds often include symbols fallback; included conservatively
]);

let cached: boolean | undefined;

/** Whether the terminal can likely render PUA Nerd glyphs; defaults conservatively to false. */
export function detectNerdFont(env: NodeJS.ProcessEnv = process.env): boolean {
	if (cached !== undefined) return cached;
	const flag = env.NERD_FONT?.trim().toLowerCase();
	if (flag === "1" || flag === "true" || flag === "yes") {
		cached = true;
		return true;
	}
	if (flag === "0" || flag === "false" || flag === "no") {
		cached = false;
		return false;
	}
	const termProgram = (env.TERM_PROGRAM ?? "").toLowerCase();
	const term = (env.TERM ?? "").toLowerCase();
	// Ghostty sets TERM=xterm-ghostty; WezTerm sets WEZTERM_PANE;
	// kitty sets KITTY_WINDOW_ID. Any match indicates symbol fallback support.
	if (
		env.WEZTERM_PANE !== undefined ||
		env.KITTY_WINDOW_ID !== undefined ||
		termProgram === "ghostty" ||
		term.includes("ghostty") ||
		NERD_FONT_TERMINALS.has(termProgram)
	) {
		cached = true;
		return true;
	}
	cached = false;
	return false;
}

/** For tests: clear cache so detection runs again on next call. */
export function _resetNerdFontCache(): void {
	cached = undefined;
}
