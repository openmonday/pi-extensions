# pi-context7

A [Context7](https://context7.com) extension for the [pi coding agent](https://pi.dev).

Adds up-to-date library documentation to pi via one LLM-callable tool: `query-docs`.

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

- **`query-docs`** — fetches documentation and code examples for a library. `library` takes either a plain name (`Next.js`, `react`) or a Context7 library ID (`/vercel/next.js`, `/vercel/next.js/v16.2.9`).
  - A name is resolved internally through the Context7 search API. The best match wins by name match, then Source Reputation, Code Snippets, and Benchmark Score.
  - The output starts with the chosen `Library ID`, its available versions, and other close matches. The agent can reuse the ID in follow-ups or switch to a version-specific ID (`<id>/<version>`).

A separate `resolve-library-id` tool is no longer needed. The output lists versions and alternatives, which covers version selection and wrong matches.

The model-facing descriptions are kept short because they are sent on every request (`src/lib/prompts.ts`).

## Usage

Once installed, just ask the agent a docs question and the tools are invoked automatically:

```
how do I configure caching in Next.js 16?
```

## Test

```bash
npm test        # ranking heuristics (node:test)
npm run typecheck
```

## License

MIT; see [LICENSE](LICENSE).
