import { describe, expect, it } from 'vitest';
import type { PrRef } from '@pr-reviewer/core';
import { runReview, ReviewParseError } from '../src/run.js';
import type { GenerateResponse, ToolSpec } from '../src/provider.js';
import { fakeProvider } from './helpers/fake-provider.js';
import { fakeToolCaller } from './helpers/fake-tool-caller.js';

const PR_REF: PrRef = { owner: 'acme', repo: 'widgets', prNumber: 42 };

const TOOL_SPEC: ToolSpec = {
  name: 'get_pr_diff',
  description: 'Fetch the diff for a pull request.',
  inputSchema: { type: 'object', properties: {} },
};

const VALID_REVIEW = {
  summary: 'Adds rate limiting to the API.',
  findings: [{ file: 'src/server.ts', line: 10, severity: 'minor' as const, comment: 'Extract this constant.' }],
  risks: [],
  suggestions: ['Add a test for the new limiter.'],
};

function textResponse(text: string): GenerateResponse {
  return { text, toolCalls: [], stopReason: 'stop', model: 'fake' };
}

function toolCallResponse(name: string, input: unknown, id = 'call_1'): GenerateResponse {
  return { text: '', toolCalls: [{ id, name, input }], stopReason: 'tool_calls', model: 'fake' };
}

describe('runReview happy path', () => {
  it('calls a tool, then returns the parsed final review', async () => {
    const provider = fakeProvider([
      toolCallResponse('get_pr_diff', { owner: 'acme', repo: 'widgets', prNumber: 42 }),
      textResponse(JSON.stringify(VALID_REVIEW)),
    ]);
    const toolCaller = fakeToolCaller([TOOL_SPEC], [{ isError: false, output: { totalFiles: 1 } }]);

    const result = await runReview({ prRef: PR_REF, provider, toolCaller });

    expect(result).toEqual({ review: VALID_REVIEW, hitCap: false, iterations: 2, trace: expect.any(Array) });
    expect(toolCaller.calls).toEqual([{ name: 'get_pr_diff', input: { owner: 'acme', repo: 'widgets', prNumber: 42 } }]);
  });
});

describe('guardrail: iteration cap', () => {
  it('stops at exactly 8 model calls and returns a best-effort review flagged hitCap', async () => {
    const alwaysCallsTool = Array.from({ length: 8 }, (_, i) =>
      toolCallResponse('get_pr_diff', { owner: 'acme', repo: 'widgets', prNumber: 42 }, `call_${i}`),
    );
    const provider = fakeProvider(alwaysCallsTool);
    const toolCaller = fakeToolCaller(
      [TOOL_SPEC],
      Array.from({ length: 8 }, () => ({ isError: false, output: {} })),
    );

    const result = await runReview({ prRef: PR_REF, provider, toolCaller });

    expect(provider.calls).toHaveLength(8);
    expect(result.hitCap).toBe(true);
    expect(result.iterations).toBe(8);
    expect(result.review.summary).toMatch(/iteration limit/i);
  });
});

describe('guardrail: tool-failure recovery', () => {
  it('surfaces an isError tool result to the model instead of aborting the run', async () => {
    const provider = fakeProvider([
      toolCallResponse('get_pr_diff', { owner: 'acme', repo: 'widgets', prNumber: 42 }),
      textResponse(JSON.stringify(VALID_REVIEW)),
    ]);
    const toolCaller = fakeToolCaller(
      [TOOL_SPEC],
      [{ isError: true, output: { error: { code: 'not_found', message: 'PR not found', retryable: false } } }],
    );

    const result = await runReview({ prRef: PR_REF, provider, toolCaller });

    expect(result.review).toEqual(VALID_REVIEW);
    // The second call is what the model saw after the failure — the
    // structured error, including `retryable`, must have reached it.
    const secondCallText = JSON.stringify(provider.calls[1]!.messages);
    expect(secondCallText).toContain('not_found');
    expect(secondCallText).toContain('retryable');
  });
});

describe('guardrail: repo pinning', () => {
  it('rejects a tool call targeting a different repo before it reaches the tool caller', async () => {
    const provider = fakeProvider([
      toolCallResponse('get_pr_diff', { owner: 'evil-org', repo: 'other-repo', prNumber: 999 }),
      textResponse(JSON.stringify(VALID_REVIEW)),
    ]);
    const toolCaller = fakeToolCaller([TOOL_SPEC], []); // never expected to be called

    const result = await runReview({ prRef: PR_REF, provider, toolCaller });

    expect(toolCaller.calls).toHaveLength(0);
    expect(result.review).toEqual(VALID_REVIEW);
    const secondCallText = JSON.stringify(provider.calls[1]!.messages);
    expect(secondCallText).toContain('acme/widgets#42');
    expect(secondCallText).toContain('evil-org');
  });
});

describe('guardrail: output validation and repair', () => {
  it('repairs once when the final response fails to parse', async () => {
    const provider = fakeProvider([
      textResponse('That looks fine, no notes!'), // not JSON at all
      textResponse(JSON.stringify(VALID_REVIEW)),
    ]);
    const toolCaller = fakeToolCaller([TOOL_SPEC], []);

    const result = await runReview({ prRef: PR_REF, provider, toolCaller });

    expect(result.review).toEqual(VALID_REVIEW);
    expect(provider.calls).toHaveLength(2);
    const repairPromptText = JSON.stringify(provider.calls[1]!.messages);
    expect(repairPromptText).toContain('could not be parsed');
  });

  it('fails gracefully with a clear error when the repair attempt also fails to parse', async () => {
    const provider = fakeProvider([textResponse('nope'), textResponse('still nope')]);
    const toolCaller = fakeToolCaller([TOOL_SPEC], []);

    await expect(runReview({ prRef: PR_REF, provider, toolCaller })).rejects.toBeInstanceOf(ReviewParseError);
    expect(provider.calls).toHaveLength(2); // exactly one repair attempt, not more
  });
});

describe('guardrail: context budget', () => {
  it('drops the oldest tool results once the conversation exceeds the configured ceiling', async () => {
    const bigOutput = (marker: string) => ({ marker, filler: marker.repeat(200) });

    const provider = fakeProvider([
      toolCallResponse('get_pr_diff', { owner: 'acme', repo: 'widgets', prNumber: 42 }, 'call_a'),
      toolCallResponse('get_pr_diff', { owner: 'acme', repo: 'widgets', prNumber: 42 }, 'call_b'),
      textResponse(JSON.stringify(VALID_REVIEW)),
    ]);
    const toolCaller = fakeToolCaller(
      [TOOL_SPEC],
      [
        { isError: false, output: bigOutput('MARKER_A') },
        { isError: false, output: bigOutput('MARKER_B') },
      ],
    );

    const result = await runReview({ prRef: PR_REF, provider, toolCaller, maxContextTokens: 100 });

    expect(result.review).toEqual(VALID_REVIEW);
    const finalCallText = JSON.stringify(provider.calls[2]!.messages);
    expect(finalCallText).not.toContain('MARKER_A');
    expect(result.trace.some((e) => e.type === 'context_budget_trimmed')).toBe(true);
  });
});
