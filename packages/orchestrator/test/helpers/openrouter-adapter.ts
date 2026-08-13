import { createOpenRouterProvider } from '../../src/providers/openrouter.js';
import type { ProviderTestAdapter } from './provider-test-adapter.js';

export const openrouterAdapter: ProviderTestAdapter = {
  name: 'openrouter',

  createProvider(fetchImpl) {
    return createOpenRouterProvider({ apiKey: 'test-key', model: 'test-model', fetchImpl });
  },

  // Loose mode (no strict schema enforcement): a compliant model just omits
  // properties it has nothing to say for.
  toWireArguments(presentArgs) {
    return JSON.stringify(presentArgs);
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
