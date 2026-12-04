// Model-facing text for the Context7 tool. Kept short on purpose: tool
// descriptions, parameter descriptions, and the prompt snippet are sent on
// every request. Wording is pi-specific and no longer mirrors
// @upstash/context7-mcp.

export const TOOL_TITLE = "Context7 Docs";

export const TOOL_SNIPPET =
  "Context7: current docs for libraries, frameworks, SDKs, CLIs, and cloud services. Use for API, config, setup, and version questions, even familiar ones; prefer it over web search for library docs.";

export const TOOL_DESCRIPTION =
  "Fetch current documentation and code examples for a library from Context7. Pass a library name or a Context7 ID. The output starts with the resolved ID and its versions; reuse the ID in follow-ups. If no library clearly matches the name, it returns candidate IDs instead of docs: pick one, or use another source if none fits. Up to 3 calls per question.";

export const LIBRARY_DESCRIPTION =
  "Official library name with punctuation, e.g. 'Next.js', or a Context7 ID such as '/vercel/next.js' or '/vercel/next.js/v16.2.9' for a specific version.";

export const QUERY_DESCRIPTION =
  "One specific concept, e.g. 'JWT auth middleware in Express'; split distinct concepts into separate calls. Queries are sent to Context7, so use only public, non-sensitive text.";
