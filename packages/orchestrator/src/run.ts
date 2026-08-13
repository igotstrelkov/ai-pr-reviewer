import * as z from 'zod/v4';
import type { PrRef } from '@pr-reviewer/core';
import type { GenerateRequest, LLMProvider, Message, ToolCall } from './provider.js';
import type { ToolCaller } from './tool-caller.js';
import { reviewSchema, type Review, type RunResult, type TraceEvent } from './review.js';
import { SYSTEM_PROMPT } from './system-prompt.js';

export class ReviewParseError extends Error {
  override readonly name = 'ReviewParseError';
  constructor(
    message: string,
    readonly parseError: string,
  ) {
    super(message);
  }
}

export interface RunOptions {
  /** Pins this run to one PR — see the repo-pinning guardrail below. */
  prRef: PrRef;
  provider: LLMProvider;
  toolCaller: ToolCaller;
  /** Hard ceiling on model calls. Never loop unbounded. */
  maxIterations?: number;
  /** Output tokens requested per model call (not the context budget below). */
  maxTokensPerCall?: number;
  /** Approximate-token ceiling for the accumulated conversation. */
  maxContextTokens?: number;
  signal?: AbortSignal;
}

// Both sized from live evidence, not guesswork: milestone 5's verification
// against real PRs showed a thorough model (gpt-5.2) legitimately still
// investigating get_file_contents reads at iteration 8 on a large truncated
// diff (hitting the old cap with zero findings, not a runaway loop), and
// separately hitting the old 4096-token ceiling mid-answer on a normal-sized
// review, burning a full round-trip on the repair guardrail. Still a hard
// ceiling, not unbounded — just wide enough for a model that actually uses
// the recovery tools this project gives it.
const DEFAULT_MAX_ITERATIONS = 15;
const DEFAULT_MAX_TOKENS_PER_CALL = 8192;
const DEFAULT_MAX_CONTEXT_TOKENS = 100_000;

export async function runReview(options: RunOptions): Promise<RunResult> {
  const maxIterations = options.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const maxTokensPerCall = options.maxTokensPerCall ?? DEFAULT_MAX_TOKENS_PER_CALL;
  const maxContextTokens = options.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS;
  const trace: TraceEvent[] = [];

  const tools = await options.toolCaller.listTools();

  let messages: Message[] = [
    {
      role: 'user',
      content: `Review pull request ${options.prRef.owner}/${options.prRef.repo}#${options.prRef.prNumber}.`,
    },
  ];
  let repairAttempted = false;

  for (let iteration = 1; iteration <= maxIterations; iteration++) {
    messages = trimToContextBudget(messages, maxContextTokens, trace, iteration);

    const request: GenerateRequest = {
      system: SYSTEM_PROMPT,
      messages,
      tools,
      maxTokens: maxTokensPerCall,
      ...(options.signal ? { signal: options.signal } : {}),
    };
    const response = await options.provider.generate(request);
    trace.push({
      type: 'model_call',
      iteration,
      stopReason: response.stopReason,
      ...(response.usage ? { usage: response.usage } : {}),
    });

    if (response.toolCalls.length === 0) {
      const parsed = tryParseReview(response.text);
      if (parsed.success) {
        return { review: parsed.data, hitCap: false, iterations: iteration, trace };
      }

      if (repairAttempted) {
        throw new ReviewParseError(
          'Model failed to produce a valid review after one repair attempt.',
          parsed.error,
        );
      }
      repairAttempted = true;
      trace.push({ type: 'output_repair_attempted', iteration, parseError: parsed.error });

      messages = [
        ...messages,
        ...(response.text ? [{ role: 'assistant' as const, content: response.text }] : []),
        {
          role: 'user',
          content:
            `Your last response could not be parsed as valid JSON matching the required review ` +
            `schema. Parse error: ${parsed.error}\n\nRespond again with ONLY the corrected JSON object, ` +
            `no other text, no markdown code fences.`,
        },
      ];
      continue;
    }

    const assistantMessage: Message = {
      role: 'assistant',
      toolCalls: response.toolCalls,
      ...(response.text ? { content: response.text } : {}),
    };
    messages = [...messages, assistantMessage];

    for (const call of response.toolCalls) {
      const rejection = checkRepoPin(call, options.prRef);
      if (rejection) {
        trace.push({ type: 'tool_call_rejected', iteration, name: call.name, reason: rejection });
        messages = [
          ...messages,
          {
            role: 'tool',
            toolResult: {
              toolCallId: call.id,
              toolName: call.name,
              isError: true,
              output: { error: { code: 'invalid_input', message: rejection, retryable: false } },
            },
          },
        ];
        continue;
      }

      trace.push({ type: 'tool_call', iteration, name: call.name, input: call.input });
      const result = await options.toolCaller.callTool(call.name, call.input, options.signal);
      trace.push({ type: 'tool_result', iteration, name: call.name, isError: result.isError });

      messages = [
        ...messages,
        {
          role: 'tool',
          toolResult: { toolCallId: call.id, toolName: call.name, isError: result.isError, output: result.output },
        },
      ];
    }
  }

  trace.push({ type: 'iteration_cap_hit', iteration: maxIterations });
  return { review: bestEffortReview(), hitCap: true, iterations: maxIterations, trace };
}

function bestEffortReview(): Review {
  return {
    summary: 'Review incomplete: the agent reached its iteration limit before producing a final review.',
    findings: [],
    risks: ['Review did not complete within the iteration budget; treat as unreviewed.'],
    suggestions: [],
  };
}

/**
 * Before any tool call reaches `ToolCaller`, reject arguments naming a
 * different owner/repo/prNumber than this run was started with. A PR diff
 * is untrusted input; an agent that can be talked into acting on a
 * different repository is the failure mode this guards against. Fields the
 * tool call doesn't carry are not checked — this generalises across tools
 * without hard-coding get_pr_diff/post_pr_comment's specific shapes.
 */
function checkRepoPin(call: ToolCall, prRef: PrRef): string | undefined {
  if (typeof call.input !== 'object' || call.input === null) return undefined;
  const input = call.input as Record<string, unknown>;
  const mismatches: string[] = [];
  if ('owner' in input && input.owner !== prRef.owner) {
    mismatches.push(`owner "${String(input.owner)}" (pinned: "${prRef.owner}")`);
  }
  if ('repo' in input && input.repo !== prRef.repo) {
    mismatches.push(`repo "${String(input.repo)}" (pinned: "${prRef.repo}")`);
  }
  if ('prNumber' in input && input.prNumber !== prRef.prNumber) {
    mismatches.push(`prNumber ${String(input.prNumber)} (pinned: ${prRef.prNumber})`);
  }
  if (mismatches.length === 0) return undefined;
  return (
    `Rejected: this run is pinned to ${prRef.owner}/${prRef.repo}#${prRef.prNumber} and will not act ` +
    `on a different target. Mismatched: ${mismatches.join('; ')}.`
  );
}

function tryParseReview(text: string): { success: true; data: Review } | { success: false; error: string } {
  const candidate = extractJsonObject(stripCodeFences(text));
  if (candidate === undefined) {
    return { success: false, error: 'No JSON object found in the response.' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch (err) {
    return { success: false, error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }

  const result = reviewSchema.safeParse(parsed);
  if (!result.success) {
    return { success: false, error: JSON.stringify(z.treeifyError(result.error)) };
  }
  return { success: true, data: result.data };
}

function stripCodeFences(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/.exec(trimmed);
  return match ? match[1]! : trimmed;
}

function extractJsonObject(text: string): string | undefined {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) return undefined;
  return text.slice(start, end + 1);
}

function estimateTokens(message: Message): number {
  // A rough, deliberately simple chars/4 heuristic — this only needs to be
  // in the right ballpark to trigger trimming before a real request fails,
  // not an exact tokenizer match.
  return Math.ceil(JSON.stringify(message).length / 4);
}

/**
 * Drops the oldest tool-call/tool-result turns (never the pinned PR's
 * initial user message) once the running estimate exceeds budget. Relies on
 * an invariant only this loop needs to know: an assistant message with
 * `toolCalls` is always immediately followed by exactly its own tool-result
 * messages, in order, with nothing interleaved — true because this loop is
 * the only thing that constructs `messages`.
 */
function trimToContextBudget(
  messages: Message[],
  maxTokens: number,
  trace: TraceEvent[],
  iteration: number,
): Message[] {
  let total = messages.reduce((sum, m) => sum + estimateTokens(m), 0);
  if (total <= maxTokens || messages.length <= 1) return messages;

  const result = [...messages];
  let droppedCount = 0;

  while (total > maxTokens && result.length > 1) {
    const oldest = result[1];
    if (!oldest || oldest.role !== 'assistant' || !oldest.toolCalls?.length) break;

    let end = 2;
    while (end < result.length && result[end]?.role === 'tool') end++;

    const removed = result.splice(1, end - 1);
    for (const m of removed) total -= estimateTokens(m);
    droppedCount += removed.length;
  }

  if (droppedCount > 0) {
    trace.push({ type: 'context_budget_trimmed', iteration, droppedMessages: droppedCount });
  }
  return result;
}
