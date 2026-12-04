# pi-context7

A [Context7](https://context7.com) extension for the [pi coding agent](https://pi.dev).

Adds up-to-date library documentation to pi via one LLM-callable tool: `use_context7`.

## Install

From the repository root:

```bash
pi install ./pi-context7
```

## Authenticate

The extension works without any setup at IP-based rate limits — useful for trying it out. For higher quotas, generate a free key at [context7.com/dashboard](https://context7.com/dashboard) and export it:

```bash
export CONTEXT7_API_KEY=ctx7sk_...
```

Set it in your shell profile so pi picks it up on launch.

## What it adds

- **`use_context7`** — fetches documentation and code examples for a library from Context7. `library` takes either a plain name (`Next.js`, `react`) or a Context7 library ID (`/vercel/next.js`, `/vercel/next.js/v16.2.9`).
  - A name is resolved internally through the Context7 search API, ranked by name match, then Source Reputation, Code Snippets, and Benchmark Score.
  - Docs are fetched automatically only when a result's name clearly matches (exact, or the result's name starts with the requested one). Context7 search is fuzzy and always returns something, so otherwise the tool returns the closest candidate IDs instead of docs, and the agent picks one or uses another source.
  - The output starts with the chosen `Library ID`, its available versions, and other close matches. The agent can reuse the ID in follow-ups or switch to a version-specific ID (`<id>/<version>`).
  - Network errors and 5xx responses are retried once; if it still fails, the tool reports the underlying cause (e.g. `ECONNRESET`, timeout) instead of a bare `fetch failed`.

A separate `resolve-library-id` tool is not needed: unambiguous names resolve in one call, and unclear ones fall back to a candidate list.

The model-facing descriptions are kept short because they are sent on every request (`src/lib/prompts.ts`).

## Usage

Once installed, just ask the agent a docs question and the tools are invoked automatically:

```
how do I configure caching in Next.js 16?
```

## Test

```bash
npm test        # ranking heuristics and network retry (node:test)
npm run typecheck
```

## License

MIT; see [LICENSE](LICENSE).
