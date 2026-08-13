import { createOpenAIProvider } from '../../src/providers/openai.js';
import type { ProviderTestAdapter } from './provider-test-adapter.js';

export const openaiAdapter: ProviderTestAdapter = {
  name: 'openai',

  createProvider(fetchImpl) {
    return createOpenAIProvider({ apiKey: 'test-key', model: 'test-model', fetchImpl, maxRetries: 0 });
  },

  // Strict mode: every property must be present in the arguments object;
  // one not supplied is represented as `null`, not omitted.
  toWireArguments(presentArgs, allProperties) {
    const full: Record<string, unknown> = {};
    for (const prop of allProperties) {
      full[prop] = prop in presentArgs ? presentArgs[prop] : null;
    }
    return JSON.stringify(full);
  },

  extractToolResultContent(requestBody, toolCallId) {
    const body = requestBody as { messages?: Array<{ role: string; tool_call_id?: string; content?: unknown }> };
    const message = body.messages?.find((m) => m.role === 'tool' && m.tool_call_id === toolCallId);
    return message ? String(message.content) : undefined;
  },

  stopReasonCases: [
    { wireValue: 'stop', expected: 'stop' },
    { wireValue: 'tool_calls', expected: 'tool_calls' },
    { wireValue: 'length', expected: 'max_tokens' },
  ],
};
