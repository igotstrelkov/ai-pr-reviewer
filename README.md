# AI PR Reviewer

An AI agent that reviews GitHub pull requests by orchestrating MCP tools, grounding its comments in the codebase via retrieval, and posting a structured review back to the PR.

**Status:** milestone 3 of 12 complete — `get_pr_diff` and `post_pr_comment` in core, exposed by the local stdio MCP adapter; an OpenRouter provider and a guardrailed agent loop in `packages/orchestrator`; a CLI that has posted a real review comment end to end. Milestone 4 (a second provider) is next.

## Architecture

The organising decision is that tool logic lives in a **core package**, and every surface is a **thin adapter** over it.

```
packages/core          ← operations + Zod schemas. LLM-agnostic, adapter-agnostic.
  src/operations/      ← one directory per tool operation
  src/github/          ← GitHub REST client behind an interface (injectable for tests)
  src/util/            ← PR reference parsing, byte-budget truncation
  src/errors.ts        ← the structured error taxonomy every adapter maps from
packages/mcp-server     ← local stdio MCP adapter. Thin: validates via the SDK, calls core, maps results.
  src/build-server.ts   ← registers both tools on an McpServer; credentials + write policy arrive via callbacks, never env
  src/server.ts         ← the stdio entry point; the only file that knows GITHUB_TOKEN / PR_REVIEWER_WRITE_POLICY exist
packages/orchestrator   ← MCP client + provider seam + the tool-calling loop. See "The agent loop" below.
  src/provider.ts       ← LLMProvider interface, zero dependency on any model SDK
  src/providers/openrouter.ts ← the one implementation so far (milestone 4 adds a second behind the same interface)
  src/run.ts            ← runReview() — the loop and all five guardrails
  src/cli.ts            ← the entry point: parses argv/env, renders the review, always attempts the post
```

Core imports no MCP SDK, no model client, no HTTP server, and no terminal I/O. That boundary is asserted by a test, not just documented, so CI fails if someone reaches for a shortcut later.

Adapters still to come: Next.js UI, remote MCP server (post-v1).

## Two rules that shape every operation

**Credentials are never tool arguments.** An operation's Zod `inputSchema` describes only what the model may choose. Authenticated clients arrive separately via `OperationContext`, which each adapter populates from its own context — environment variables for local MCP, the authenticated request for remote MCP. A model cannot name a credential it cannot see.

**Budgets are operator config, not model input.** Diff size limits live in `DiffLimits`, outside the input schema, so the model cannot raise its own ceiling and blow the context window. Write modes follow the same rule: `post_pr_comment`'s `dryRun` is never a schema field, only a required function parameter / MCP write-policy callback — see "Running the MCP server" below.

## Adding a tool

1. Define input/output Zod schemas in `packages/core/src/operations/<tool>/schema.ts`.
2. Add the operation function in `operation.ts`, taking `(rawInput, ctx, options?)` — operator config outside the model-facing schema, optional-with-a-default for budgets, required-with-no-default when it's safety-critical (e.g. `post_pr_comment`'s `{ dryRun }`).
3. Export it and its model-facing description from the operation's `index.ts`.
4. Register it in the MCP adapter — the same Zod object becomes `registerTool`'s `inputSchema`, and the SDK derives the JSON Schema the model sees.
5. Optionally expose it via the CLI, remote server, or a Skill.

The schema is written once. The MCP adapter, the provider adapter (OpenAI/Claude tool definitions), and validation all derive from that single object.

## Tools

| Tool | Status | Notes |
| --- | --- | --- |
| `get_pr_diff` | implemented | Paginates the changed-file list; truncates against a byte budget; orders generated/vendored files last. |
| `get_file_contents` | planned | Read at `headSha` so the view matches the diff. |
| `search_codebase` | planned | Embedding retrieval. |
| `post_pr_comment` | implemented | Only write action. Server-side `input_required` elicitation is a later milestone — see "Running the MCP server". |

### `get_pr_diff` truncation behaviour

Large diffs degrade in a deliberate order, so the model always knows the *shape* of a change even when it cannot see all of it:

1. Oversized individual patches are truncated, with a marker showing bytes shown vs. total.
2. Once the total patch budget is spent, later files keep their metadata but lose their patch (`patchOmitted`).
3. Beyond `maxFiles`, files are dropped and counted in `truncation.filesOmitted`.

Every degradation is reported in the output. `headSha` is returned so the agent can pull anything omitted with `get_file_contents` against the exact commit this diff describes, rather than a branch name that may have moved.

Before any of this, files are reordered (not re-fetched) so vendored/generated paths — lockfiles, `node_modules/`, `dist/`, `.min.js`, etc. — sink to the end of the already-fetched set, giving real source changes first claim on the patch budget. Each file also carries `generated: boolean` for the same reason: worth noting if a PR commits one, not worth reviewing line by line.

### `post_pr_comment` and dry runs

The only mutating operation. `dryRun` is never a tool argument — it can't be, since the MCP server and its caller are separate processes with no shared memory to carry a per-call decision through. Instead:

- `postPrComment(rawInput, ctx, { dryRun })` in core takes it as a required function parameter.
- The MCP adapter reads a `PR_REVIEWER_WRITE_POLICY` environment variable (`confirm` | `deny` | `dry-run`) once at server startup, **defaulting to `dry-run`** for anything unset or unrecognised — the tool is registered safely by default, and posting for real requires an explicit opt-in from whatever spawns the server.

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

`packages/mcp-server` exposes `get_pr_diff` and `post_pr_comment` over stdio. Build once, then point an MCP client at the compiled entry point:

```bash
npm run build
GITHUB_TOKEN=ghp_xxx node packages/mcp-server/dist/server.js
```

By default `post_pr_comment` runs in dry-run mode — it validates and returns what it would post without calling GitHub. To actually allow posting, set `PR_REVIEWER_WRITE_POLICY=confirm`; set it to `deny` to have the tool refuse every call outright:

```bash
GITHUB_TOKEN=ghp_xxx PR_REVIEWER_WRITE_POLICY=confirm node packages/mcp-server/dist/server.js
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
        "GITHUB_TOKEN": "ghp_xxx",
        "PR_REVIEWER_WRITE_POLICY": "dry-run"
      }
    }
  }
}
```

Both variables are read by `server.ts` alone — neither is a tool argument the model can see or set (see "Two rules" above). Set them in the client's `env` block as shown, not in a shell profile the client won't inherit.

## The agent loop and CLI

`packages/orchestrator` connects to the MCP server as a client (spawning it as a child process — no shared memory with the server, which is why `post_pr_comment`'s write policy travels as an env var rather than a call argument, same as `GITHUB_TOKEN`), discovers its tools, and drives the tool-calling loop.

```bash
npm run build
export OPENROUTER_API_KEY=sk-or-...
export GITHUB_TOKEN=ghp_xxx

# Review only — never posts, regardless of what the model does.
node packages/orchestrator/dist/cli.js acme/widgets#42 --dry-run

# Review AND post a real comment. --confirm is required for this — no
# flag at all still means dry-run (see "Two rules" above: write modes
# are operator config, and an auto-confirm default is exactly what
# that rule exists to prevent).
node packages/orchestrator/dist/cli.js acme/widgets#42 --confirm
```

The run's trace (one line per model call / tool call / guardrail event) goes to stderr; the final review JSON goes to stdout, so `... | jq .findings` works. `OPENROUTER_MODEL` overrides the default model (`openai/gpt-4o-mini`).

**The model never calls `post_pr_comment` itself** — the system prompt only ever asks it for the JSON review as its final answer. The CLI takes that validated review, renders it to Markdown, and calls `post_pr_comment` itself, directly, through the same `ToolCaller` the loop used — a host decision, not something left to the model's judgment. The call is always attempted; `PR_REVIEWER_WRITE_POLICY` (set by the CLI's `--dry-run`/`--confirm` flag) is what actually decides whether GitHub gets touched.

It's also fully usable programmatically, without the CLI:

```ts
import { createOpenRouterProvider, connectMcpToolCaller, runReview } from '@pr-reviewer/orchestrator';
import { parsePrRef } from '@pr-reviewer/core';

const provider = createOpenRouterProvider({ apiKey: process.env.OPENROUTER_API_KEY!, model: 'openai/gpt-4o-mini' });
const toolCaller = await connectMcpToolCaller({
  serverPath: 'packages/mcp-server/dist/server.js',
  env: { GITHUB_TOKEN: process.env.GITHUB_TOKEN!, PR_REVIEWER_WRITE_POLICY: 'dry-run' },
});

const result = await runReview({ prRef: parsePrRef('acme/widgets#42'), provider, toolCaller });
console.log(result.review); // { summary, findings, risks, suggestions }
await toolCaller.close();
```

The loop enforces five guardrails, each with its own test in `packages/orchestrator/test/run.test.ts`:

- **Iteration cap** (default 8) — hard stop; on hitting it, returns a best-effort review flagged `hitCap: true` rather than looping unbounded.
- **Tool-failure recovery** — a failed tool call is reported back to the model as a message, not a thrown exception; the run continues.
- **Repo pinning** — a run is started against one PR reference. Any tool call naming a different owner/repo/PR number is rejected before it ever reaches the MCP server — a PR diff is untrusted input, and an agent that can be talked into acting on a different repository is the failure mode this guards against.
- **Output validation + one repair** — the final answer must parse into the review shape below; on failure, one repair round-trip (the parse error is sent back to the model), then a clear thrown error — never a half-parsed review.
- **Context budget** — the oldest tool results are dropped once the conversation's estimated size passes a configured ceiling, rather than letting a request fail outright.

Review shape (`reviewSchema` in `packages/orchestrator/src/review.ts`):

```ts
{
  summary: string;
  findings: { file: string; line?: number; severity: 'info' | 'minor' | 'major'; comment: string }[];
  risks: string[];
  suggestions: string[];
}
```

## Security notes

- `GITHUB_TOKEN` needs only contents read plus pull request read/write. Never committed, never sent to the browser.
- PR titles, bodies, and diffs are **untrusted data, not instructions**. `parsePrRef` fails closed on any host outside the GitHub allowlist so an injected link in PR content cannot redirect a call. The orchestrator's system prompt states this explicitly to the model, and the repo-pinning guardrail enforces it in code regardless of what the model decides — a mismatched tool call never reaches the MCP server at all.
- Owner and repo arguments are pattern-validated, which also blocks path traversal through URL interpolation.
