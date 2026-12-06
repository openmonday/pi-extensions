/**
 * pi type compatibility shim: upstream `MarkdownMessageType` / `MarkdownTransformerOptions`
 * are not exported in pi 1.5.2's type declarations (runtime `messageTypes` already supports
 * custom/summary, though types lag behind). Provides local aliases for renderers and tests.
 */
export type MarkdownMessageType =
	| "user"
	| "assistant"
	| "assistant-thinking"
	| "custom"
	| "summary"
	| "changelog";

/** Type of the second parameter of `registerMarkdownTransformer` (supported in pi >=1.5.x, unexported in `.d.ts`). */
export type MarkdownTransformerOptions = {
	messageTypes?: readonly string[];
};
