# Provider comparison — milestone 4

First data point for the eventual eval harness's provider comparison. Both runs used the
same PR, the same `SYSTEM_PROMPT`, and the same underlying model (`gpt-4o-mini`) — one via
`createOpenRouterProvider`, one via `createOpenAIProvider` (native OpenAI Chat Completions,
strict function-calling mode) — so any difference below reflects the provider seam, sampling
variance, and (for OpenRouter) an extra hop through OpenRouter's own gateway, not a model
difference.

- Target: `igotstrelkov/ai-pr-reviewer#4` ("Added the CLI entry point")
- Mode: `--dry-run` (no GitHub write)
- Date: 2026-08-13

## Results

| | OpenRouter (`openai/gpt-4o-mini`) | Native OpenAI (`gpt-4o-mini`) |
|---|---|---|
| Tools called | `get_pr_diff` once (iteration 1) | `get_pr_diff` once (iteration 1) |
| Iterations | 3 | 2 |
| Repair path | Used once — iteration 2's output failed JSON parse ("Bad control character in string literal"), repaired successfully in iteration 3 | Not needed — parsed on first attempt |
| Token usage (per model call) | it1 in:870/out:30, it2 in:6122/out:326, it3 in:6516/out:324 | it1 in:870/out:30, it2 in:6122/out:254 |
| Total output tokens | 680 | 284 |
| Wall clock (full CLI run, incl. MCP spawn) | not captured with `time` (see note) | 6.45s |

Note: the OpenRouter run wasn't wrapped in `time` before the OpenAI credit issue below was
discovered; re-running it purely for a timing number would have produced a different
(non-deterministic) transcript, so it's left unrecorded rather than guessed.

One operational hiccup worth recording: the first OpenAI attempt failed outright with
`429 You have no credits remaining` — the account's own billing state, not a code defect.
It did, however, confirm `providers/openai.ts`'s error path: the SDK's `RateLimitError` was
correctly normalised to `ProviderError{code: 'rate_limited', retryable: true}` and the CLI
exited cleanly on the message rather than crashing.

## Where the reviews disagree

Both identify the same four files and land on the same overall shape (one `major` on
`cli.ts`, everything else `info`/`minor`), but:

- **OpenRouter's run needed a repair round-trip; OpenAI's didn't.** The extra iteration (and
  its ~650 extra output tokens) came entirely from producing then fixing malformed JSON —
  not from deeper analysis. This is the most notable difference and plausibly an example of
  the same underlying model behaving slightly differently through OpenRouter's gateway
  (different sampling params/proxying) versus the native API for this one generation.
- **`risks`**: OpenRouter's review populated `risks` with one entry ("a new CLI interface may
  lead to user errors..."); OpenAI's left `risks` empty and folded the same concern into a
  `suggestions` entry instead. Same underlying observation, different bucket.
- **`render-review.ts` severity**: OpenRouter called it `minor` ("should be validated for...
  edge cases"); OpenAI called it `info` ("New function added to convert..."). Neither flags
  anything OpenRouter's `major` finding didn't already cover.
- No factual disagreement — no finding present in one and contradicted by the other, and
  both stayed grounded in the four files the diff actually touched.
