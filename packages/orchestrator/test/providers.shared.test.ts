import { describe, expect, it } from 'vitest';
import * as z from 'zod/v4';
import type { GenerateRequest, ToolSpec } from '../src/provider.js';
import { chatCompletionsResponseBody, fakeFetch, type ProviderTestAdapter } from './helpers/provider-test-adapter.js';
import { openrouterAdapter } from './helpers/openrouter-adapter.js';
import { openaiAdapter } from './helpers/openai-adapter.js';

/**
 * Runs the same assertions against every registered `LLMProvider` — the
 * "prove it, don't assert it" part of milestone 4. Adding a third provider
 * later means adding one more adapter to this array; nothing below changes.
 */
const adapters: ProviderTestAdapter[] = [openrouterAdapter, openaiAdapter];

// Mirrors the shape of a real core schema with genuinely optional fields
// (see packages/core's changedFileSchema: patch?, previousFilename?), run
// through the same zod-v4 JSON Schema derivation the MCP SDK itself uses —
// not hand-written JSON Schema.
const fixtureInputSchema = z.object({
  filename: z.string().describe('Path of the file relative to the repository root.'),
  patch: z.string().optional().describe('Unified diff hunk for this file. Absent for binary files.'),
  previousFilename: z.string().optional().describe('Former path, for renamed or copied files.'),
});
const ALL_PROPERTIES = ['filename', 'patch', 'previousFilename'];
const FIXTURE_TOOL: ToolSpec = {
  name: 'inspect_file',
  description: 'A fixture tool for round-trip testing.',
  inputSchema: z.toJSONSchema(fixtureInputSchema),
};

const BASE_REQUEST: GenerateRequest = {
  system: 'You are a senior code reviewer.',
  messages: [{ role: 'user', content: 'Review PR acme/widgets#42.' }],
  tools: [FIXTURE_TOOL],
  maxTokens: 1024,
};

describe.each(adapters)('provider contract: $name', (adapter) => {
  it('advertises the fixture tool without losing its name', async () => {
    const body = chatCompletionsResponseBody({ model: 'test-model', finishReason: 'stop', message: { content: 'ok' } });
    const { impl, requests } = fakeFetch(body);
    const provider = adapter.createProvider(impl);

    await provider.generate(BASE_REQUEST);

    const requestBody = requests[0]!.body as { tools?: Array<{ function: { name: string } }> };
    expect(requestBody.tools?.[0]?.function.name).toBe('inspect_file');
  });

  it('decodes a tool call to the normalised ToolCall shape regardless of wire format', async () => {
    const argumentsJson = adapter.toWireArguments({ filename: 'a.ts' }, ALL_PROPERTIES);
    const body = chatCompletionsResponseBody({
      model: 'test-model',
      finishReason: 'tool_calls',
      message: { toolCalls: [{ id: 'call_1', name: 'inspect_file', argumentsJson }] },
    });
    const { impl } = fakeFetch(body);
    const provider = adapter.createProvider(impl);

    const result = await provider.generate(BASE_REQUEST);

    expect(result.toolCalls).toEqual([{ id: 'call_1', name: 'inspect_file', input: { filename: 'a.ts' } }]);
  });

  it('round-trips optional fields without loss when every field is supplied', async () => {
    const args = { filename: 'a.ts', patch: '@@ -1 +1 @@', previousFilename: 'old.ts' };
    const argumentsJson = adapter.toWireArguments(args, ALL_PROPERTIES);
    const body = chatCompletionsResponseBody({
      model: 'test-model',
      finishReason: 'tool_calls',
      message: { toolCalls: [{ id: 'call_2', name: 'inspect_file', argumentsJson }] },
    });
    const { impl } = fakeFetch(body);
    const provider = adapter.createProvider(impl);

    const result = await provider.generate(BASE_REQUEST);

    expect(result.toolCalls[0]!.input).toEqual(args);
  });

  it('round-trips optional fields as genuinely absent when the model omits them, not as null', async () => {
    const argumentsJson = adapter.toWireArguments({ filename: 'a.ts' }, ALL_PROPERTIES);
    const body = chatCompletionsResponseBody({
      model: 'test-model',
      finishReason: 'tool_calls',
      message: { toolCalls: [{ id: 'call_3', name: 'inspect_file', argumentsJson }] },
    });
    const { impl } = fakeFetch(body);
    const provider = adapter.createProvider(impl);

    const result = await provider.generate(BASE_REQUEST);

    const input = result.toolCalls[0]!.input as Record<string, unknown>;
    expect('patch' in input).toBe(false);
    expect('previousFilename' in input).toBe(false);
  });

  it('encodes a tool result correlated to its tool call id', async () => {
    const body = chatCompletionsResponseBody({ model: 'test-model', finishReason: 'stop', message: { content: 'Done.' } });
    const { impl, requests } = fakeFetch(body);
    const provider = adapter.createProvider(impl);

    await provider.generate({
      ...BASE_REQUEST,
      messages: [
        ...BASE_REQUEST.messages,
        {
          role: 'assistant',
          toolCalls: [{ id: 'call_4', name: 'inspect_file', input: { filename: 'a.ts' } }],
        },
        {
          role: 'tool',
          toolResult: { toolCallId: 'call_4', toolName: 'inspect_file', isError: false, output: { totalFiles: 3 } },
        },
      ],
    });

    const content = adapter.extractToolResultContent(requests[0]!.body, 'call_4');
    expect(content).toContain('"totalFiles":3');
  });

  it.each(adapter.stopReasonCases)(
    'normalises wire finish reason "$wireValue" to "$expected"',
    async ({ wireValue, expected }) => {
      const body = chatCompletionsResponseBody({ model: 'test-model', finishReason: wireValue, message: { content: 'ok' } });
      const { impl } = fakeFetch(body);
      const provider = adapter.createProvider(impl);

      const result = await provider.generate(BASE_REQUEST);

      expect(result.stopReason).toBe(expected);
    },
  );

  it('maps usage to the shared field names', async () => {
    const body = chatCompletionsResponseBody({
      model: 'test-model',
      finishReason: 'stop',
      message: { content: 'ok' },
      usage: { promptTokens: 123, completionTokens: 45 },
    });
    const { impl } = fakeFetch(body);
    const provider = adapter.createProvider(impl);

    const result = await provider.generate(BASE_REQUEST);

    expect(result.usage).toEqual({ inputTokens: 123, outputTokens: 45 });
  });
});
