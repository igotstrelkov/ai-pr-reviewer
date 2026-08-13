# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

An AI agent that reviews GitHub pull requests by orchestrating MCP tools, grounding its comments in the codebase via retrieval, and posting a structured review back to the PR. **Status: milestone 3 (stage 1) of 12** — core has `get_pr_diff` and `post_pr_comment` (the only mutating operation), both exposed by the local stdio MCP adapter (`packages/mcp-server`). The agent orchestrator, a provider integration, and the CLI entry point are the rest of milestone 3 and not yet built. Everything past that (UI, remote MCP server, eval harness) is further out.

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
```

`packages/mcp-server` targets the MCP TypeScript SDK **v2** (`@modelcontextprotocol/server` / `@modelcontextprotocol/client`, spec `2026-07-28`) — a rewrite of the pre-v2 `@modelcontextprotocol/sdk` package. Its API differs meaningfully from that older package (e.g. `serveStdio(factory)` from `@modelcontextprotocol/server/stdio` instead of manually constructing `StdioServerTransport` and calling `server.connect()`; `import * as z from 'zod/v4'`). When touching this package, verify assumptions against the installed package's own `.d.mts` rather than trusting general MCP SDK familiarity — the cancellation signal, for instance, is at `ctx.mcpReq.signal`, not `ctx.signal`, despite what the type nesting might suggest at a glance.

`buildServer`'s credential seam is the load-bearing design decision in this package: it takes a `GetOperationContext` callback (`(signal) => OperationContext | Promise<OperationContext>`) rather than reading `process.env` or building a `GitHubClient` itself. `server.ts` is the only file that knows the token comes from `GITHUB_TOKEN` — a future remote/HTTP adapter would supply a different closure (reading an OAuth-authenticated request) without changing `build-server.ts` at all.

`post_pr_comment`'s `dryRun` gets the same treatment via a second callback, `GetWritePolicy` (`'confirm' | 'deny' | 'dry-run'`). It's deliberately not a field on `postPrCommentInputSchema` — the orchestrator and the MCP server are different *processes* connected over stdio, so there's no in-process closure a per-call host decision could travel through, and there is no other channel to carry a host decision except the wire itself, which the model can also see. The seam is therefore process-level, not call-level: `server.ts` reads `PR_REVIEWER_WRITE_POLICY` once at startup (same pattern as `GITHUB_TOKEN`), defaulting to `'dry-run'` for anything unset or unrecognised. A future orchestrator sets that env var when it spawns this server as a child process, based on its own `--dry-run` flag or automated policy — see milestone 3 stage 4's host-side confirmation gate. The server-side `input_required` elicitation from the PRD is a separate, later milestone and is explicitly not this.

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

## TypeScript project structure

Root `tsconfig.json` has no files of its own; it only lists project references (`packages/core`, and future packages must be added here too). `tsconfig.base.json` sets the shared strict compiler options — notably `NodeNext` module resolution, `verbatimModuleSyntax: true`, and `exactOptionalPropertyTypes: false`. Because of ESM + `NodeNext`, relative imports within `packages/core/src` must use explicit `.js` extensions (as seen throughout the existing source) even though the files are `.ts`. `npm run typecheck` runs `tsc -b`, which respects the reference graph — adding a new workspace package requires adding it to the root `tsconfig.json` `references` array.
