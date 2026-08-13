import { describe, expect, it } from 'vitest';
import { fakeProvider } from './helpers/fake-provider.js';
import type { GenerateRequest } from '../src/provider.js';

const REQUEST: GenerateRequest = { system: 's', messages: [], tools: [], maxTokens: 100 };

describe('fakeProvider', () => {
  it('returns scripted responses in order and records the requests it was called with', async () => {
    const provider = fakeProvider([
      { text: 'first', toolCalls: [], stopReason: 'stop', model: 'fake' },
      { text: 'second', toolCalls: [], stopReason: 'stop', model: 'fake' },
    ]);

    await expect(provider.generate(REQUEST)).resolves.toMatchObject({ text: 'first' });
    await expect(provider.generate(REQUEST)).resolves.toMatchObject({ text: 'second' });
    expect(provider.calls).toHaveLength(2);
  });

  it('throws if called more times than scripted, so a runaway loop fails the test instead of hanging', async () => {
    const provider = fakeProvider([{ text: 'only', toolCalls: [], stopReason: 'stop', model: 'fake' }]);

    await provider.generate(REQUEST);

    await expect(provider.generate(REQUEST)).rejects.toThrow(/only 1 response/);
  });
});
