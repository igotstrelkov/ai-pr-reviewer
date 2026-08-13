import { describe, expect, it } from 'vitest';
import * as z from 'zod/v4';
import { createOpenAIProvider } from '../src/providers/openai.js';
import { ProviderError } from '../src/provider.js';
import type { GenerateRequest, ToolSpec } from '../src/provider.js';
import { chatCompletionsResponseBody, fakeFetch } from './helpers/provider-test-adapter.js';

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

function fakeErrorFetch(status: number, errorBody: unknown): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ error: errorBody }), {
      status,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
}

describe('createOpenAIProvider', () => {
  it('maps a plain-text completion into GenerateResponse', async () => {
    const { impl, requests } = fakeFetch(
      chatCompletionsResponseBody({
        model: 'gpt-4o-mini',
        finishReason: 'stop',
        message: { content: 'Looks good overall.' },
        usage: { promptTokens: 42, completionTokens: 8 },
      }),
    );
    const provider = createOpenAIProvider({ apiKey: 'test-key', model: 'gpt-4o-mini', fetchImpl: impl });

    const result = await provider.generate(BASE_REQUEST);

    expect(result).toEqual({
      text: 'Looks good overall.',
      toolCalls: [],
      stopReason: 'stop',
      model: 'gpt-4o-mini',
      usage: { inputTokens: 42, outputTokens: 8 },
    });

    expect(requests).toHaveLength(1);
    const body = requests[0]!.body as { messages: Array<{ role: string; content: unknown }> };
    expect(body.messages[0]).toEqual({ role: 'system', content: 'You are a senior code reviewer.' });
  });

  it('decodes tool_calls[].function.arguments (a JSON string) into ToolCall.input', async () => {
    const { impl } = fakeFetch(
      chatCompletionsResponseBody({
        model: 'gpt-4o-mini',
        finishReason: 'tool_calls',
        message: {
          toolCalls: [
            { id: 'call_1', name: 'get_pr_diff', argumentsJson: '{"owner":"acme","repo":"widgets","prNumber":42}' },
          ],
        },
      }),
    );
    const provider = createOpenAIProvider({ apiKey: 'test-key', model: 'gpt-4o-mini', fetchImpl: impl });

    const result = await provider.generate(BASE_REQUEST);

    expect(result.stopReason).toBe('tool_calls');
    expect(result.toolCalls).toEqual([
      { id: 'call_1', name: 'get_pr_diff', input: { owner: 'acme', repo: 'widgets', prNumber: 42 } },
    ]);
  });

  it('encodes an assistant tool-call turn and a role:"tool" turn (no extra wrapper) for the next request', async () => {
    const { impl, requests } = fakeFetch(
      chatCompletionsResponseBody({ model: 'gpt-4o-mini', finishReason: 'stop', message: { content: 'Done.' } }),
    );
    const provider = createOpenAIProvider({ apiKey: 'test-key', model: 'gpt-4o-mini', fetchImpl: impl });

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
      messages: Array<{ role: string; tool_call_id?: string; content?: unknown; tool_calls?: unknown }>;
    };
    const assistantTurn = body.messages.find((m) => m.role === 'assistant' && m.tool_calls);
    expect(assistantTurn?.tool_calls).toEqual([
      { id: 'call_1', type: 'function', function: { name: 'get_pr_diff', arguments: '{"owner":"acme","repo":"widgets","prNumber":42}' } },
    ]);
    const toolTurn = body.messages.find((m) => m.role === 'tool');
    expect(toolTurn).toEqual({ role: 'tool', tool_call_id: 'call_1', content: '{"totalFiles":3}' });
  });

  it('massages an optional-field schema for strict mode: additionalProperties, full required, nullable optionals', async () => {
    const schema = z.object({
      filename: z.string(),
      patch: z.string().optional(),
    });
    const tool: ToolSpec = { name: 'inspect_file', inputSchema: z.toJSONSchema(schema) };
    const { impl, requests } = fakeFetch(
      chatCompletionsResponseBody({ model: 'gpt-4o-mini', finishReason: 'stop', message: { content: 'ok' } }),
    );
    const provider = createOpenAIProvider({ apiKey: 'test-key', model: 'gpt-4o-mini', fetchImpl: impl });

    await provider.generate({ ...BASE_REQUEST, tools: [tool] });

    const body = requests[0]!.body as {
      tools: Array<{ function: { name: string; strict: boolean; parameters: Record<string, unknown> } }>;
    };
    const fn = body.tools[0]!.function;
    expect(fn.strict).toBe(true);
    expect(fn.parameters['additionalProperties']).toBe(false);
    expect(fn.parameters['required']).toEqual(['filename', 'patch']);
    const patchSchema = (fn.parameters['properties'] as Record<string, { type: unknown }>)['patch']!;
    expect(patchSchema.type).toEqual(['string', 'null']);
  });

  it('normalises a 429 into a retryable rate_limited ProviderError', async () => {
    const provider = createOpenAIProvider({
      apiKey: 'test-key',
      model: 'gpt-4o-mini',
      maxRetries: 0,
      fetchImpl: fakeErrorFetch(429, { message: 'Rate limit exceeded', type: 'rate_limit_error', code: 'rate_limit_exceeded' }),
    });

    const err = await provider.generate(BASE_REQUEST).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe('rate_limited');
    expect((err as ProviderError).retryable).toBe(true);
  });

  it('normalises a 400 context_length_exceeded into a non-retryable context_length_exceeded ProviderError', async () => {
    const provider = createOpenAIProvider({
      apiKey: 'test-key',
      model: 'gpt-4o-mini',
      maxRetries: 0,
      fetchImpl: fakeErrorFetch(400, {
        message: "This model's maximum context length is 128000 tokens.",
        type: 'invalid_request_error',
        code: 'context_length_exceeded',
      }),
    });

    const err = await provider.generate(BASE_REQUEST).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe('context_length_exceeded');
    expect((err as ProviderError).retryable).toBe(false);
  });

  it('normalises a transport/connection failure into a retryable transport_error ProviderError', async () => {
    const throwingFetch = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const provider = createOpenAIProvider({ apiKey: 'test-key', model: 'gpt-4o-mini', maxRetries: 0, fetchImpl: throwingFetch });

    const err = await provider.generate(BASE_REQUEST).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe('transport_error');
    expect((err as ProviderError).retryable).toBe(true);
  });
});
