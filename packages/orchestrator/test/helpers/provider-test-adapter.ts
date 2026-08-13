import type { LLMProvider, StopReason } from '../../src/provider.js';

/**
 * The contract a provider must satisfy to be covered by
 * `test/providers.shared.test.ts`. A third provider (native Anthropic, say)
 * inherits the whole suite by adding one more file like
 * `openai-adapter.ts`/`openrouter-adapter.ts` and registering it there —
 * nothing in the shared suite itself changes.
 */
export interface ProviderTestAdapter {
  name: string;
  createProvider(fetchImpl: typeof fetch): LLMProvider;
  /**
   * Builds the wire-level `function.arguments` JSON string a compliant
   * model of this provider would send for `presentArgs`, given the tool's
   * full property list. Providers differ here on purpose: OpenAI's strict
   * mode requires every property present (using `null` for the ones not
   * supplied); a loose/non-strict caller can just omit them.
   */
  toWireArguments(presentArgs: Record<string, unknown>, allProperties: string[]): string;
  /** Finds the outgoing tool-result message for `toolCallId` in the parsed request body and returns its content for a substring assertion, or undefined if absent. */
  extractToolResultContent(requestBody: unknown, toolCallId: string): string | undefined;
  /** Wire-level finish/stop-reason values this provider's protocol can emit, each mapped to the shared `StopReason` it must normalise to. */
  stopReasonCases: Array<{ wireValue: string; expected: StopReason }>;
}

/**
 * Both providers under test currently speak an OpenAI-compatible chat-
 * completions wire format (OpenRouter deliberately mirrors it; the native
 * OpenAI provider talks to the real thing) — so one fixture builder covers
 * both today. A future provider with a genuinely different wire format
 * (e.g. Anthropic's Messages API) would supply its own in its adapter file
 * instead of this one; nothing here assumes every provider shares it.
 */
export function chatCompletionsResponseBody(opts: {
  model: string;
  finishReason: string;
  message: { content?: string | null; toolCalls?: Array<{ id: string; name: string; argumentsJson: string }> };
  usage?: { promptTokens: number; completionTokens: number };
}): unknown {
  const promptTokens = opts.usage?.promptTokens ?? 0;
  const completionTokens = opts.usage?.completionTokens ?? 0;
  return {
    id: 'gen-test',
    object: 'chat.completion',
    created: 0,
    model: opts.model,
    choices: [
      {
        index: 0,
        finish_reason: opts.finishReason,
        logprobs: null,
        message: {
          role: 'assistant',
          content: opts.message.content ?? null,
          ...(opts.message.toolCalls?.length
            ? {
                tool_calls: opts.message.toolCalls.map((tc) => ({
                  id: tc.id,
                  type: 'function',
                  function: { name: tc.name, arguments: tc.argumentsJson },
                })),
              }
            : {}),
        },
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

/** Same fake-fetch pattern as openrouter.test.ts / core's GitHubClientConfig.fetchImpl: records outgoing requests, always answers with one fixed response body. */
export function fakeFetch(responseBody: unknown): {
  impl: typeof fetch;
  requests: Array<{ url: string; body: unknown }>;
} {
  const requests: Array<{ url: string; body: unknown }> = [];
  const impl = (async (url: string | URL, init?: RequestInit) => {
    requests.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify(responseBody), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { impl, requests };
}
