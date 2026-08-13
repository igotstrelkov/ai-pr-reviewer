import type { ToolSpec } from '../../src/provider.js';
import type { ToolCallOutcome, ToolCaller } from '../../src/tool-caller.js';

export interface FakeToolCallRecord {
  name: string;
  input: unknown;
}

export interface FakeToolCaller extends ToolCaller {
  readonly calls: FakeToolCallRecord[];
}

/**
 * `results` is consumed in call order, one entry per `callTool` invocation,
 * regardless of which tool was named — deterministic scripting, same idea
 * as `fakeProvider`. A guardrail test that expects a tool to be rejected
 * before it ever reaches `callTool` (repo pinning) asserts on `calls`
 * staying short, not on what this fake returns.
 */
export function fakeToolCaller(tools: ToolSpec[], results: ToolCallOutcome[]): FakeToolCaller {
  const calls: FakeToolCallRecord[] = [];
  let index = 0;

  return {
    calls,
    async listTools() {
      return tools;
    },
    async callTool(name, input) {
      calls.push({ name, input });
      if (index >= results.length) {
        throw new Error(`FakeToolCaller.callTool called ${index + 1} times but only ${results.length} result(s) scripted`);
      }
      const result = results[index]!;
      index += 1;
      return result;
    },
  };
}
