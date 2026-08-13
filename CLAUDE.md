# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

An AI agent that reviews GitHub pull requests by orchestrating MCP tools, grounding its comments in the codebase via retrieval, and posting a structured review back to the PR. **Status: milestone 3 of 12 complete** — core has `get_pr_diff` and `post_pr_comment`, exposed by the local stdio MCP adapter; `packages/orchestrator` has a working OpenRouter provider, an agent loop with all five guardrails, and a CLI (`cli.ts`) that has posted a real, human-verified review comment end to end. Milestone 4 (a second provider) and everything past it (UI, remote MCP server, eval harness) is not yet built.

## Commands

```bash
npm install
npm run typecheck       # tsc -b --pretty (project references, root tsconfig.json)
npm test                # vitest run
npm run test:watch      # vitest watch mode
npm run build           # tsc -b
npm run clean           # tsc -b --clean && rm -rf packages/*/dist
```

Run a single test file: `npx vitest run packages/core/test/get-pr-diff.test.ts`
Run a single test by name: `npx vitest run -t "caps the number of files"`

There is no linter yet (planned for milestone 6, alongside ESLint + Prettier — see the comment in `.github/workflows/ci.yml`).

CI (`.github/workflows/ci.yml`) runs `npm ci`, `npm run typecheck`, `npm test` on push/PR to `main`, Node 22.

## Architecture

The organizing decision for the whole project: **tool logic lives in `packages/core`, and every surface (local MCP server, remote MCP server, agent loop, Next.js UI, CLI) is a thin adapter over it.** Core is LLM-agnostic and adapter-agnostic — no MCP SDK, no model client, no HTTP server, no terminal I/O. This boundary is enforced by a test (`packages/core/test/units.test.ts`, `describe('core package boundary')`), not just documented: it asserts `packages/core/package.json` `dependencies` is exactly `["zod"]`, and that no dependency name contains `@modelcontextprotocol`, `openai`, `@anthropic-ai`, `express`, `hono`, or `next`. **Never add a dependency to `packages/core` beyond `zod`.**

```
packages/core/src/
  index.ts                    barrel export — the only import path adapters should use
  context.ts                  OperationContext { github, signal? }
  errors.ts                   OperationError + error code taxonomy + toOperationError()
  github/client.ts            createGitHubClient({ token, fetchImpl? }) — injectable REST client
  util/pr-ref.ts               parsePrRef, isValidOwner, isValidRepo
  util/truncate.ts             byte-budget truncation with line-boundary cuts
  util/generated-paths.ts      isGeneratedPath, orderByReviewability — vendored/build-output detection
  operations/get-pr-diff/      schema.ts, operation.ts, index.ts — one directory per tool
  operations/post-pr-comment/  same pattern; the only mutating operation in the project

packages/mcp-server/src/
  build-server.ts              buildServer(getOperationContext, getWritePolicy) — registers both tools
  server.ts                    stdio entry point — the only file that reads GITHUB_TOKEN / PR_REVIEWER_WRITE_POLICY
  logger.ts                    stderr-only logger (stdout is the MCP wire, never write to it)

packages/orchestrator/src/
  provider.ts                  LLMProvider interface + Message/ToolCall/ToolSpec types — zero SDK deps
  providers/openrouter.ts      the only file that imports `ai`/`@openrouter/ai-sdk-provider`
  tool-caller.ts                ToolCaller interface — the loop's only view of MCP
  mcp-tool-caller.ts            real ToolCaller: spawns packages/mcp-server/dist/server.js over stdio
  review.ts                    reviewSchema (the agent's final output) + RunResult/TraceEvent
  system-prompt.ts              SYSTEM_PROMPT, kept as its own versionable constant
  run.ts                        runReview() — the loop, all five guardrails, repo pinning, context budget
  render-review.ts              renderReviewMarkdown() — Review -> the Markdown body post_pr_comment sends
  cli.ts                        the entry point: parses argv/env, wires everything, always attempts the post
```

`packages/mcp-server` targets the MCP TypeScript SDK **v2** (`@modelcontextprotocol/server` / `@modelcontextprotocol/client`, spec `2026-07-28`) — a rewrite of the pre-v2 `@modelcontextprotocol/sdk` package. Its API differs meaningfully from that older package (e.g. `serveStdio(factory)` from `@modelcontextprotocol/server/stdio` instead of manually constructing `StdioServerTransport` and calling `server.connect()`; `import * as z from 'zod/v4'`). When touching this package, verify assumptions against the installed package's own `.d.mts` rather than trusting general MCP SDK familiarity — the cancellation signal, for instance, is at `ctx.mcpReq.signal`, not `ctx.signal`, despite what the type nesting might suggest at a glance.

`buildServer`'s credential seam is the load-bearing design decision in this package: it takes a `GetOperationContext` callback (`(signal) => OperationContext | Promise<OperationContext>`) rather than reading `process.env` or building a `GitHubClient` itself. `server.ts` is the only file that knows the token comes from `GITHUB_TOKEN` — a future remote/HTTP adapter would supply a different closure (reading an OAuth-authenticated request) without changing `build-server.ts` at all.

`post_pr_comment`'s `dryRun` gets the same treatment via a second callback, `GetWritePolicy` (`'confirm' | 'deny' | 'dry-run'`). It's deliberately not a field on `postPrCommentInputSchema` — the orchestrator and the MCP server are different *processes* connected over stdio, so there's no in-process closure a per-call host decision could travel through, and there is no other channel to carry a host decision except the wire itself, which the model can also see. The seam is therefore process-level, not call-level: `server.ts` reads `PR_REVIEWER_WRITE_POLICY` once at startup (same pattern as `GITHUB_TOKEN`), defaulting to `'dry-run'` for anything unset or unrecognised. `packages/orchestrator/src/cli.ts` sets that env var when it spawns this server, from its own `--confirm`/`--dry-run` flags — this is the host-side confirmation gate. The server-side `input_required` elicitation from the PRD is a separate, later milestone and is explicitly not this.

### The orchestrator (`packages/orchestrator`)

`LLMProvider` (`provider.ts`) has zero dependency on `ai` or OpenRouter — that boundary is deliberate, so a second, differently-built provider (milestone 4) implements the same interface without this file changing. `providers/openrouter.ts` is the complete mapping for that one SDK: `Message[]` ↔ AI SDK's `ModelMessage[]`, MCP's raw JSON Schema straight into `jsonSchema()`/`dynamicTool()` (no hand-written schema, no re-derivation from Zod — the MCP SDK already derived it once from core's Zod schemas), and `generateText`'s default `stopWhen: isStepCount(1)` is relied on rather than overridden, which is what keeps the multi-step tool-calling loop in `run.ts` rather than inside the SDK.

Same idea for MCP: `run.ts`'s loop only ever depends on the small `ToolCaller` interface (`tool-caller.ts`), never on `@modelcontextprotocol/client` directly. `McpToolCaller` (`mcp-tool-caller.ts`) is the real implementation — it spawns `packages/mcp-server/dist/server.js` via `StdioClientTransport` (note: that transport does **not** inherit the parent's environment when `env` is omitted; it falls back to a filtered `getDefaultEnvironment()`, so `GITHUB_TOKEN`/`PR_REVIEWER_WRITE_POLICY` must be explicitly merged in — this is also where the orchestrator exercises milestone 3 stage 1's write-policy seam, once per run). Every guardrail test runs against `FakeToolCaller` instead, so none of them spawn a subprocess.

`reviewSchema` (`review.ts`) is the agent's final output shape. It doesn't live in core (not a tool's input/output — no operation produces it) or in a provider file (must survive a provider swap). It lives here because the orchestrator is what produces and validates it. `RunResult` wraps it with `hitCap`/`iterations`/`trace` — deliberately kept separate from `reviewSchema` itself, since that schema's job is validating untrusted model output and mixing in our own execution bookkeeping would weaken that.

`run.ts`'s loop implements five guardrails, each with its own test in `test/run.test.ts`:
1. **Iteration cap** (default 15, output tokens per call default 8192) — hard stop, no extra "let me wrap up" call; on hitting it, returns a locally-synthesized best-effort `Review` with `hitCap: true`. Both defaults were retuned during milestone 5's live verification: `get_file_contents` gives a thorough model (gpt-5.2) legitimately more to investigate per review, and its more verbose output needs more headroom before the repair guardrail's "no JSON found" fires on a truncated answer rather than a malformed one. This is a real ceiling, not a guarantee of completion: an unusually large, multi-subsystem PR can still exhaust it against a sufficiently thorough model (observed live on a 95-file PR spanning install/shell/TLS/HTTP/SQL/crypto, which hit the cap with zero findings at both 8 and 15) — accepted as a known edge case rather than chased with an ever-larger number, since the underlying issue is the model not self-limiting its investigation, not the cap being slightly too small.
2. **Tool-failure recovery** — an `isError` `ToolCallOutcome` becomes a `tool`-role message and the loop continues; `McpToolCaller` parses the MCP error's JSON text back into an object first, so `retryable` stays visible to the model instead of being buried in a re-stringified blob.
3. **Repo pinning** — before any `toolCaller.callTool()`, a structural check (`checkRepoPin`) compares any `owner`/`repo`/`prNumber` in the call's `input` against the run's pinned `PrRef`; mismatches are rejected locally and never reach `ToolCaller` at all.
4. **Output validation + one repair** — the final no-tool-calls text response is parsed (fence-stripped, outermost `{...}` extracted) against `reviewSchema`; on failure, exactly one repair round-trip sends the parse error back; failing twice throws `ReviewParseError` rather than returning a half-parsed object.
5. **Context budget** — a chars/4 token estimate over the running conversation; once over `maxContextTokens`, the oldest assistant-tool-call + its tool-result messages are dropped as a matched pair (never the system prompt or the initial pinned-PR user message) until back under budget.

**The model never calls `post_pr_comment` itself.** `SYSTEM_PROMPT` only ever asks for the JSON review as final text; `cli.ts` takes the validated `Review` `runReview()` returns, renders it via `renderReviewMarkdown()`, and calls `post_pr_comment` directly through `toolCaller` — a host decision, not something the loop hopes the model gets right. The call is *always* attempted, dry-run or not; whether it actually posts is entirely `PR_REVIEWER_WRITE_POLICY`'s decision inside the spawned server, so there's no separate "should I post" branch in the CLI to get wrong. The CLI's own flags are `--dry-run` (explicit, same as the default) and `--confirm` (the only thing that changes behavior) — no flags at all still means dry-run, deliberately stronger than the brief's literal "a `--dry-run` flag", because a flag whose *absence* means "post for real" is an auto-confirm default.

### Two rules that shape every operation (do not violate these)

1. **Credentials are never tool arguments.** An operation's Zod `inputSchema` describes only what the model may choose. Authenticated clients (e.g. `GitHubClient`) arrive via `OperationContext`, which each adapter populates from its own context — environment variables for local MCP, the authenticated request for remote MCP. A model cannot name a credential it cannot see.
2. **Budgets are operator config, not model input.** Diff size limits (`DiffLimits` in `operations/get-pr-diff/schema.ts`) live outside the input schema, so the model cannot raise its own ceiling and blow the context window. The same idea extends to *write modes*: `postPrComment`'s `dryRun` is a required third function parameter, never a schema field — see `PostPrCommentOptions` in `operations/post-pr-comment/schema.ts` and the MCP-adapter write-policy seam described below.

### Adding a new tool operation

1. Define input/output Zod schemas in `packages/core/src/operations/<tool>/schema.ts`.
2. Add the operation function in `operation.ts`, with signature `(rawInput: unknown, ctx: OperationContext, options?) => Promise<Output>` — a third parameter for operator config outside the model-facing schema (optional with a default for budgets like `DiffLimits`; required with no default when it's safety-critical, like `post_pr_comment`'s `{ dryRun }`). Validate `rawInput` with `.safeParse` and throw `OperationError('invalid_input', ...)` on failure — never trust the caller.
3. Export the operation and a model-facing description constant from the operation's `index.ts`.
4. Re-export from `packages/core/src/index.ts`.
5. Register with an adapter: the same Zod object becomes `registerTool`'s `inputSchema` (for MCP), and the SDK derives the JSON Schema the model sees. The schema is written once — MCP adapter, provider adapter, and runtime validation all derive from that single object. Do not hand-write JSON Schema or duplicate validation in an adapter.

### Error handling

Operations throw `OperationError` (in `errors.ts`) with a stable code — `invalid_input`, `not_found`, `unauthorized`, `rate_limited`, `upstream_error`, `internal_error` — and a `retryable` flag (defaulted per-code, overridable). `toOperationError()` is the catch-all funnel: an adapter calls `toOperationError(e).toStructured()` on anything caught so a raw crash can never leak across the core boundary. `.toStructured()` deliberately excludes `cause` and stack traces — those belong in logs/OTel spans, not the model's context window.

### `get_pr_diff` truncation behavior

Large diffs degrade in a specific, deliberate order so the model always knows the *shape* of a change even when it can't see all of it:
1. Oversized individual patches are truncated (`patchTruncated`), cut on a line boundary, with a byte-count marker appended.
2. Once the total patch byte budget (`maxTotalPatchBytes`) is spent, later files keep their metadata but lose their patch entirely (`patchOmitted`).
3. Beyond `maxFiles`, files are dropped and counted in `truncation.filesOmitted`.

Before any of this, `orderByReviewability` (in `util/generated-paths.ts`) moves files matching `isGeneratedPath` (lockfiles, `node_modules/`, `dist/`, etc.) to the end of the already-fetched, already-capped file list — so the patch byte budget is spent on real source changes first. This does **not** change which files get fetched or how many API calls happen, only the order in which the already-fetched set is processed; each `ChangedFile` also carries `generated: boolean` for the same reason.

`headSha` is always returned so a follow-up `get_file_contents` call (not yet built) can read anything omitted at the exact commit the diff describes, rather than a branch ref that may have moved.

### GitHub client behavior worth knowing

- `createGitHubClient` in `github/client.ts` maps HTTP status → `OperationErrorCode`: 401/403 → `unauthorized`, except 403 with `x-ratelimit-remaining: 0` (or a bare 429) → `rate_limited`; 404 → `not_found`; 422 → `invalid_input`; anything else non-2xx → `upstream_error`. Network-level fetch failures also map to `upstream_error` (retryable).
- Pagination follows the `Link` header's `rel="next"` (`parseNextLink`); subsequent page requests use the full URL from that header and must not have `searchParams` re-applied.
- `parsePrRef` (`util/pr-ref.ts`) accepts a full PR URL, `github.com/...`, or `owner/repo#123` shorthand, and **fails closed** on any host not in `allowedHosts` (default: `github.com`, `www.github.com`) — PR titles/bodies/diffs are untrusted data that could contain an injected link, so this must never be relaxed to "helpfully" follow arbitrary hosts. Owner/repo are pattern-validated partly to block path traversal through URL interpolation.

## Testing conventions

Tests are offline and deterministic — the GitHub client sits behind the `GitHubClient` interface and tests inject a fake from `packages/core/test/helpers/fake-github.ts` (`fakeGitHub(routes)`, `pullRequestPayload()`, `filePayload()`, `prRoute()`, `filesRoute(pages)`, `commentPayload()`, `commentRoute()`). `fakeGitHub`'s returned `calls` array is how a dry-run or denied-write test proves no network call happened, not just that the result looked right. When adding a GitHub-backed operation, extend or reuse these helpers rather than mocking `fetch` directly. Vitest is configured at the root (`vitest.config.ts`) to pick up `packages/*/test/**/*.test.ts` — per-package Vitest config is not used.

`packages/mcp-server/test/helpers/fake-github.ts` is a separate, minimal copy of the same pattern rather than a cross-package import — core's helper isn't part of core's published `exports`, so each package that needs it writes its own small version. `packages/mcp-server/test/contract.test.ts` drives the server end-to-end through `InMemoryTransport.createLinkedPair()` and a real `Client` from `@modelcontextprotocol/client` (no process spawn) — this is the pattern to extend when a second tool gets registered.

`scripts/smoke-get-pr-diff.ts` is a throwaway (not part of `npm test`) script that exercises `getPrDiff` against the *real* GitHub API — run it with `GITHUB_TOKEN=... node --experimental-strip-types scripts/smoke-get-pr-diff.ts <pr-ref>` after `npm run build`, since it imports the compiled `@pr-reviewer/core` rather than source (Node's type-stripping does not resolve the `.js`-extension imports inside core's own source to their `.ts` files).

`packages/orchestrator/test/helpers/` has `fakeProvider(script)` (scripted `LLMProvider` responses, throws if called more times than scripted — a runaway loop fails the test instead of hanging) and `fakeToolCaller(tools, results)` (same idea for `ToolCaller`). `test/openrouter.test.ts` tests the real `ai` + `@openrouter/ai-sdk-provider` request/response encoding offline by injecting a fake `fetch` (same pattern as `GitHubClientConfig.fetchImpl`), not by mocking `generateText` itself — two of the first-draft assertions there were wrong about the wire format (system content comes back as a content-part array, not a bare string; a tool-result's `content` is already a JSON *string*, so re-stringifying it double-escapes) and were fixed against the real observed payloads. `test/run.test.ts` covers all five guardrails; each test doubles as the thing that would fail if that guardrail were removed (e.g. the iteration-cap test scripts exactly 8 responses — a bug that removed the cap would make `fakeProvider` itself throw on a 9th call, not just fail an assertion).

## TypeScript project structure

Root `tsconfig.json` has no files of its own; it only lists project references (`packages/core`, and future packages must be added here too). `tsconfig.base.json` sets the shared strict compiler options — notably `NodeNext` module resolution, `verbatimModuleSyntax: true`, and `exactOptionalPropertyTypes: false`. Because of ESM + `NodeNext`, relative imports within `packages/core/src` must use explicit `.js` extensions (as seen throughout the existing source) even though the files are `.ts`. `npm run typecheck` runs `tsc -b`, which respects the reference graph — adding a new workspace package requires adding it to the root `tsconfig.json` `references` array.
