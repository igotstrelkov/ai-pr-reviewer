import { fileURLToPath } from 'node:url';
import { parsePrRef } from '@pr-reviewer/core';
import { createOpenRouterProvider } from './providers/openrouter.js';
import { createOpenAIProvider } from './providers/openai.js';
import { connectMcpToolCaller } from './mcp-tool-caller.js';
import { runReview } from './run.js';
import { renderReviewMarkdown } from './render-review.js';
import type { LLMProvider } from './provider.js';
import type { TraceEvent } from './review.js';

const DEFAULT_OPENROUTER_MODEL = 'openai/gpt-4o-mini';
// A long-established, verifiably real model id — deliberately not a guess at
// whatever the newest id happens to be, since that goes stale fast. Override
// via OPENAI_MODEL for anything newer.
const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';

type ProviderChoice = 'openrouter' | 'openai';

/**
 * Provider selection, resolved once, here — the "one place" milestone 4
 * asks for. Defaults to openrouter (the provider that already works) so a
 * missing OPENAI_API_KEY never breaks an existing run that never asked for
 * the new provider.
 */
function resolveProviderChoice(): ProviderChoice {
  const raw = process.env['PR_REVIEWER_PROVIDER'];
  if (!raw || raw === 'openrouter') return 'openrouter';
  if (raw === 'openai') return 'openai';
  usageError(`Unknown PR_REVIEWER_PROVIDER "${raw}". Expected "openrouter" or "openai".`);
}

function createProvider(choice: ProviderChoice): { provider: LLMProvider; model: string } {
  if (choice === 'openai') {
    const apiKey = process.env['OPENAI_API_KEY'];
    if (!apiKey) usageError('OPENAI_API_KEY is not set (PR_REVIEWER_PROVIDER=openai).');
    const model = process.env['OPENAI_MODEL'] || DEFAULT_OPENAI_MODEL;
    return { provider: createOpenAIProvider({ apiKey, model }), model };
  }
  const apiKey = process.env['OPENROUTER_API_KEY'];
  if (!apiKey) usageError('OPENROUTER_API_KEY is not set.');
  const model = process.env['OPENROUTER_MODEL'] || DEFAULT_OPENROUTER_MODEL;
  return { provider: createOpenRouterProvider({ apiKey, model }), model };
}

// Matches mcp-server's WritePolicy, minus 'deny' — the CLI only ever offers
// "show me" or "post for real"; 'deny' exists for other ToolCaller/server
// callers (e.g. a CI policy that wants a hard refusal), not this entry point.
type WritePolicy = 'confirm' | 'dry-run';

function usageError(message: string): never {
  console.error(message);
  console.error('Usage: cli.js <pr-url-or-owner/repo#number> [--dry-run | --confirm]');
  process.exit(1);
}

function parseArgs(argv: string[]): { prRefArg: string; writePolicy: WritePolicy } {
  const flags = argv.filter((a) => a.startsWith('--'));
  const positional = argv.filter((a) => !a.startsWith('--'));

  if (positional.length !== 1) usageError('Expected exactly one PR reference argument.');
  if (flags.includes('--dry-run') && flags.includes('--confirm')) {
    usageError('--dry-run and --confirm are mutually exclusive.');
  }
  for (const flag of flags) {
    if (flag !== '--dry-run' && flag !== '--confirm') usageError(`Unknown flag: ${flag}`);
  }

  // No flags at all is also dry-run: a real post requires the explicit
  // --confirm opt-in, never just the absence of --dry-run. See the
  // write-policy discussion in build-server.ts / server.ts.
  const writePolicy: WritePolicy = flags.includes('--confirm') ? 'confirm' : 'dry-run';
  return { prRefArg: positional[0]!, writePolicy };
}

function formatTraceEvent(event: TraceEvent): string {
  switch (event.type) {
    case 'model_call': {
      const usage = event.usage ? ` (in:${event.usage.inputTokens ?? '?'} out:${event.usage.outputTokens ?? '?'})` : '';
      return `[${event.iteration}] model call -> ${event.stopReason}${usage}`;
    }
    case 'tool_call':
      return `[${event.iteration}] tool call: ${event.name}(${JSON.stringify(event.input)})`;
    case 'tool_result':
      return `[${event.iteration}] tool result: ${event.name} ${event.isError ? 'ERROR' : 'ok'}`;
    case 'tool_call_rejected':
      return `[${event.iteration}] tool call REJECTED: ${event.name} — ${event.reason}`;
    case 'context_budget_trimmed':
      return `[${event.iteration}] context budget: dropped ${event.droppedMessages} message(s)`;
    case 'output_repair_attempted':
      return `[${event.iteration}] output repair attempted: ${event.parseError}`;
    case 'iteration_cap_hit':
      return `[${event.iteration}] iteration cap hit`;
  }
}

async function main(): Promise<void> {
  const { prRefArg, writePolicy } = parseArgs(process.argv.slice(2));

  const providerChoice = resolveProviderChoice();
  const githubToken = process.env['GITHUB_TOKEN'];
  if (!githubToken) usageError('GITHUB_TOKEN is not set.');
  const { provider, model } = createProvider(providerChoice);

  const prRef = parsePrRef(prRefArg);
  // packages/orchestrator/dist/cli.js -> packages/mcp-server/dist/server.js
  const serverPath = fileURLToPath(new URL('../../mcp-server/dist/server.js', import.meta.url));

  const toolCaller = await connectMcpToolCaller({
    serverPath,
    env: { GITHUB_TOKEN: githubToken, PR_REVIEWER_WRITE_POLICY: writePolicy },
  });

  try {
    console.error(
      `Reviewing ${prRef.owner}/${prRef.repo}#${prRef.prNumber} with ${providerChoice}:${model} (write policy: ${writePolicy})...`,
    );
    const result = await runReview({ prRef, provider, toolCaller });

    for (const event of result.trace) console.error(formatTraceEvent(event));
    if (result.hitCap) console.error('WARNING: hit the iteration cap; review is best-effort.');

    const body = renderReviewMarkdown(result.review);
    // Always attempted — dry-run vs. a real post is entirely the spawned
    // server's decision (PR_REVIEWER_WRITE_POLICY above), not a branch here.
    const postOutcome = await toolCaller.callTool('post_pr_comment', {
      owner: prRef.owner,
      repo: prRef.repo,
      prNumber: prRef.prNumber,
      body,
    });

    if (postOutcome.isError) {
      console.error(`post_pr_comment failed: ${JSON.stringify(postOutcome.output)}`);
    } else {
      const output = postOutcome.output as { posted: boolean; dryRun: boolean; commentUrl?: string };
      if (output.dryRun) {
        console.error('Dry run — comment NOT posted. Rendered body:\n' + body);
      } else {
        console.error(`Posted comment: ${output.commentUrl}`);
      }
    }

    console.log(JSON.stringify(result.review, null, 2));
  } finally {
    await toolCaller.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
