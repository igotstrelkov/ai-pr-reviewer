import type { GenerateRequest, GenerateResponse, LLMProvider } from '../../src/provider.js';

/**
 * The agent loop is non-deterministic (real models are), but the scaffolding
 * around it must not be — this is what makes the loop testable. Scripts a
 * fixed sequence of responses; each `generate()` call consumes the next one
 * and records the request it was called with, so a test can assert both
 * what the loop did with a response and what it sent on the next turn.
 */
export interface FakeProvider extends LLMProvider {
  readonly calls: GenerateRequest[];
}

export function fakeProvider(script: GenerateResponse[]): FakeProvider {
  const calls: GenerateRequest[] = [];
  let index = 0;

  return {
    calls,
    async generate(req: GenerateRequest): Promise<GenerateResponse> {
      calls.push(req);
      if (index >= script.length) {
        throw new Error(`FakeProvider called ${index + 1} times but only ${script.length} response(s) scripted`);
      }
      const response = script[index]!;
      index += 1;
      return response;
    },
  };
}
