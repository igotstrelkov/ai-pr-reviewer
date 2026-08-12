# AI PR Reviewer

An AI agent that reviews GitHub pull requests by orchestrating MCP tools, grounding its comments in the codebase via retrieval, and posting a structured review back to the PR.

**Status:** milestone 2 of 12 — core package, the first operation, and a local stdio MCP adapter.

## Architecture

The organising decision is that tool logic lives in a **core package**, and every surface is a **thin adapter** over it.

```
packages/core          ← operations + Zod schemas. LLM-agnostic, adapter-agnostic.
  src/operations/      ← one directory per tool operation
  src/github/          ← GitHub REST client behind an interface (injectable for tests)
  src/util/            ← PR reference parsing, byte-budget truncation
  src/errors.ts        ← the structured error taxonomy every adapter maps from
packages/mcp-server     ← local stdio MCP adapter. Thin: validates via the SDK, calls core, maps results.
  src/build-server.ts   ← registers get_pr_diff on an McpServer; takes credentials via a callback, never reads env
  src/server.ts         ← the stdio entry point; the only file that knows GITHUB_TOKEN exists
```

Core imports no MCP SDK, no model client, no HTTP server, and no terminal I/O. That boundary is asserted by a test, not just documented, so CI fails if someone reaches for a shortcut later.

Adapters still to come: orchestrator/agent loop, Next.js UI, remote MCP server (post-v1).

## Two rules that shape every operation

**Credentials are never tool arguments.** An operation's Zod `inputSchema` describes only what the model may choose. Authenticated clients arrive separately via `OperationContext`, which each adapter populates from its own context — environment variables for local MCP, the authenticated request for remote MCP. A model cannot name a credential it cannot see.

**Budgets are operator config, not model input.** Diff size limits live in `DiffLimits`, outside the input schema, so the model cannot raise its own ceiling and blow the context window.

## Adding a tool

1. Define input/output Zod schemas in `packages/core/src/operations/<tool>/schema.ts`.
2. Add the operation function in `operation.ts`, taking `(rawInput, ctx, limits?)`.
3. Export it and its model-facing description from the operation's `index.ts`.
4. Register it in the MCP adapter — the same Zod object becomes `registerTool`'s `inputSchema`, and the SDK derives the JSON Schema the model sees.
5. Optionally expose it via the CLI, remote server, or a Skill.

The schema is written once. The MCP adapter, the provider adapter (OpenAI/Claude tool definitions), and validation all derive from that single object.

## Tools

| Tool | Status | Notes |
| --- | --- | --- |
| `get_pr_diff` | implemented | Paginates the changed-file list; truncates against a byte budget. |
| `get_file_contents` | planned | Read at `headSha` so the view matches the diff. |
| `search_codebase` | planned | Embedding retrieval. |
| `post_pr_comment` | planned | Only write action; gated by elicitation + host consent. |

### `get_pr_diff` truncation behaviour

Large diffs degrade in a deliberate order, so the model always knows the *shape* of a change even when it cannot see all of it:

1. Oversized individual patches are truncated, with a marker showing bytes shown vs. total.
2. Once the total patch budget is spent, later files keep their metadata but lose their patch (`patchOmitted`).
3. Beyond `maxFiles`, files are dropped and counted in `truncation.filesOmitted`.

Every degradation is reported in the output. `headSha` is returned so the agent can pull anything omitted with `get_file_contents` against the exact commit this diff describes, rather than a branch name that may have moved.

## Errors

Operations throw `OperationError` with a stable code — `invalid_input`, `not_found`, `unauthorized`, `rate_limited`, `upstream_error`, `internal_error` — and a `retryable` flag. Adapters call `.toStructured()` to get the model-facing form, which deliberately excludes causes and stack traces: those belong in logs and OTel spans, not the context window. `toOperationError()` is the catch-all funnel so an adapter can never leak an unhandled crash.

## Development

```bash
npm install
npm run typecheck
npm test
```

Tests are offline and deterministic: the GitHub client sits behind an interface and tests inject a fake.

## Running the MCP server

`packages/mcp-server` exposes `get_pr_diff` over stdio. Build once, then point an MCP client at the compiled entry point:

```bash
npm run build
GITHUB_TOKEN=ghp_xxx node packages/mcp-server/dist/server.js
```

Inspect it interactively with the MCP Inspector:

```bash
npx @modelcontextprotocol/inspector node packages/mcp-server/dist/server.js
```

Cline / Claude Desktop config (add to the client's MCP servers config, e.g. `cline_mcp_settings.json` or Claude Desktop's `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "pr-reviewer": {
      "command": "node",
      "args": ["/absolute/path/to/ai-pr-reviewer/packages/mcp-server/dist/server.js"],
      "env": {
        "GITHUB_TOKEN": "ghp_xxx"
      }
    }
  }
}
```

The token is read from the `GITHUB_TOKEN` environment variable by `server.ts` alone — it is never a tool argument the model can see or set (see "Two rules" above). Set it in the client's `env` block as shown, not in a shell profile the client won't inherit.

## Security notes

- `GITHUB_TOKEN` needs only contents read plus pull request read/write. Never committed, never sent to the browser.
- PR titles, bodies, and diffs are **untrusted data, not instructions**. `parsePrRef` fails closed on any host outside the GitHub allowlist so an injected link in PR content cannot redirect a call.
- Owner and repo arguments are pattern-validated, which also blocks path traversal through URL interpolation.
