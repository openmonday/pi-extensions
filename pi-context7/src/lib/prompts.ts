// Model-facing text for the Context7 tool. Kept short on purpose: tool
// descriptions, parameter descriptions, and the prompt snippet are sent on
// every request. Wording is pi-specific and no longer mirrors
// @upstash/context7-mcp.

export const QUERY_DOCS_TITLE = "Query Documentation";

export const QUERY_DOCS_SNIPPET =
  "Context7 docs for libraries, frameworks, SDKs, CLIs, and cloud services. Use for API, config, setup, and version questions, even familiar ones; prefer it over web search for library docs.";

export const QUERY_DOCS_DESCRIPTION =
  "Fetch current documentation and code examples for a library. Pass a library name or a Context7 ID; the output starts with the resolved ID and its versions, so reuse that ID in follow-ups. Up to 3 calls per question.";

export const QUERY_DOCS_LIBRARY_DESCRIPTION =
  "Official library name with punctuation, e.g. 'Next.js', or a Context7 ID such as '/vercel/next.js' or '/vercel/next.js/v16.2.9' for a specific version.";

export const QUERY_DOCS_QUERY_DESCRIPTION =
  "One specific concept, e.g. 'JWT auth middleware in Express'; split distinct concepts into separate calls. Queries are sent to Context7, so use only public, non-sensitive text.";
