import type { ToolSpec } from './provider.js';

export interface ToolCallOutcome {
  isError: boolean;
  /** Parsed JSON on success or failure — never a preformatted string, so a
   *  failure's `retryable`/`code` fields stay inspectable by the loop and
   *  visible to the model rather than buried in opaque text. */
  output: unknown;
}

/**
 * The loop's only view of MCP: discover tools, call one, get a result back.
 * `McpToolCaller` is the real implementation (spawns the stdio server via
 * `StdioClientTransport`); `FakeToolCaller` in test helpers is scripted and
 * offline. Every guardrail test runs against the fake — none of them need
 * to spawn a real subprocess, matching this project's "tests are offline
 * and deterministic" rule.
 */
export interface ToolCaller {
  listTools(): Promise<ToolSpec[]>;
  callTool(name: string, input: unknown, signal?: AbortSignal): Promise<ToolCallOutcome>;
}
