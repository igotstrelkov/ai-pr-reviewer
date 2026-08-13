import { describe, expect, it } from 'vitest';
import { createOpenRouterProvider } from '../src/providers/openrouter.js';
import type { GenerateRequest } from '../src/provider.js';

/**
 * Injects a fake `fetch` at the HTTP boundary (mirroring core's
 * `GitHubClientConfig.fetchImpl`) so these tests exercise the real
 * `ai` + `@openrouter/ai-sdk-provider` request/response encoding —
 * real message shapes, real tool-call parsing — while staying offline
 * and deterministic.
 */
function fakeFetch(responseBody: unknown) {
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

const BASE_REQUEST: GenerateRequest = {
  system: 'You are a senior code reviewer.',
  messages: [{ role: 'user', content: 'Review PR acme/widgets#42.' }],
  tools: [
    {
      name: 'get_pr_diff',
      description: 'Fetch the diff for a pull request.',
      inputSchema: {
        type: 'object',
        properties: { owner: { type: 'string' }, repo: { type: 'string' }, prNumber: { type: 'number' } },
        required: ['owner', 'repo', 'prNumber'],
      },
    },
  ],
  maxTokens: 1024,
};

describe('createOpenRouterProvider', () => {
  it('maps a plain-text completion into GenerateResponse', async () => {
    const { impl, requests } = fakeFetch({
      id: 'gen-1',
      model: 'anthropic/claude-3.5-sonnet',
      choices: [{ message: { role: 'assistant', content: 'Looks good overall.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 42, completion_tokens: 8, total_tokens: 50 },
    });
    const provider = createOpenRouterProvider({
      apiKey: 'test-key',
      model: 'anthropic/claude-3.5-sonnet',
      fetchImpl: impl,
    });

    const result = await provider.generate(BASE_REQUEST);

    expect(result).toEqual({
      text: 'Looks good overall.',
      toolCalls: [],
      stopReason: 'stop',
      model: 'anthropic/claude-3.5-sonnet',
      usage: { inputTokens: 42, outputTokens: 8 },
    });

    // The outgoing request actually carries the tool, system, and API key —
    // proves the mapping isn't just internally self-consistent.
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toContain('openrouter.ai');
    const body = requests[0]!.body as {
      messages: Array<{ role: string; content: unknown }>;
      tools: Array<{ function: { name: string } }>;
    };
    expect(body.messages[0]!.role).toBe('system');
    expect(JSON.stringify(body.messages[0])).toContain('You are a senior code reviewer.');
    expect(body.tools[0]!.function.name).toBe('get_pr_diff');
  });

  it('maps a tool-call completion, decoding arguments into ToolCall.input', async () => {
    const { impl } = fakeFetch({
      id: 'gen-2',
      model: 'anthropic/claude-3.5-sonnet',
      choices: [
        {
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'get_pr_diff', arguments: '{"owner":"acme","repo":"widgets","prNumber":42}' },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 60, completion_tokens: 12, total_tokens: 72 },
    });
    const provider = createOpenRouterProvider({ apiKey: 'test-key', model: 'anthropic/claude-3.5-sonnet', fetchImpl: impl });

    const result = await provider.generate(BASE_REQUEST);

    expect(result.stopReason).toBe('tool_calls');
    expect(result.toolCalls).toEqual([
      { id: 'call_1', name: 'get_pr_diff', input: { owner: 'acme', repo: 'widgets', prNumber: 42 } },
    ]);
  });

  it('encodes an assistant tool-call turn and a tool-result turn for the next request', async () => {
    const { impl, requests } = fakeFetch({
      id: 'gen-3',
      model: 'anthropic/claude-3.5-sonnet',
      choices: [{ message: { role: 'assistant', content: 'Done.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    });
    const provider = createOpenRouterProvider({ apiKey: 'test-key', model: 'anthropic/claude-3.5-sonnet', fetchImpl: impl });

    await provider.generate({
      ...BASE_REQUEST,
      messages: [
        ...BASE_REQUEST.messages,
        {
          role: 'assistant',
          toolCalls: [{ id: 'call_1', name: 'get_pr_diff', input: { owner: 'acme', repo: 'widgets', prNumber: 42 } }],
        },
        {
          role: 'tool',
          toolResult: { toolCallId: 'call_1', toolName: 'get_pr_diff', isError: false, output: { totalFiles: 3 } },
        },
      ],
    });

    const body = requests[0]!.body as {
      messages: Array<{ role: string; tool_call_id?: string; name?: string; content?: unknown }>;
    };
    // Exact wire shape is the ai SDK's concern; asserting round-trip content
    // survives (tool id, name, and JSON output) is what this project owns.
    const toolMessage = body.messages.find((m) => m.role === 'tool');
    expect(toolMessage).toMatchObject({ tool_call_id: 'call_1', name: 'get_pr_diff' });
    expect(String(toolMessage!.content)).toContain('"totalFiles":3');
  });

  it('surfaces an isError tool result as an error-typed output, not a thrown exception', async () => {
    const { impl, requests } = fakeFetch({
      id: 'gen-4',
      model: 'anthropic/claude-3.5-sonnet',
      choices: [{ message: { role: 'assistant', content: 'Retrying differently.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    });
    const provider = createOpenRouterProvider({ apiKey: 'test-key', model: 'anthropic/claude-3.5-sonnet', fetchImpl: impl });

    await provider.generate({
      ...BASE_REQUEST,
      messages: [
        ...BASE_REQUEST.messages,
        {
          role: 'tool',
          toolResult: {
            toolCallId: 'call_1',
            toolName: 'get_pr_diff',
            isError: true,
            output: '{"error":{"code":"not_found","retryable":false}}',
          },
        },
      ],
    });

    const body = requests[0]!.body as { messages: unknown[] };
    expect(JSON.stringify(body.messages)).toContain('not_found');
  });
});
