import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import type { ToolSpec } from './provider.js';
import type { ToolCallOutcome, ToolCaller } from './tool-caller.js';

export interface McpToolCallerConfig {
  /** Path to the compiled mcp-server entry point (packages/mcp-server/dist/server.js). */
  serverPath: string;
  /**
   * Env vars for the spawned server process (GITHUB_TOKEN,
   * PR_REVIEWER_WRITE_POLICY). `StdioClientTransport` does NOT inherit the
   * parent process's environment when `env` is omitted — it falls back to
   * a filtered safe subset — so these are merged over that subset, not the
   * full `process.env`. This is also the write-policy seam from milestone
   * 3 stage 1: the orchestrator decides the policy once, here, per run.
   */
  env: Record<string, string>;
}

export interface McpToolCallerHandle extends ToolCaller {
  close(): Promise<void>;
}

/**
 * The real `ToolCaller`: spawns the stdio MCP server as a child process and
 * talks the protocol to it. Kept separate from `run.ts`'s loop logic (which
 * only ever depends on the `ToolCaller` interface) so every guardrail test
 * runs against `FakeToolCaller` instead — no subprocess, no flakiness.
 */
export async function connectMcpToolCaller(config: McpToolCallerConfig): Promise<McpToolCallerHandle> {
  const transport = new StdioClientTransport({
    command: 'node',
    args: [config.serverPath],
    env: { ...getDefaultEnvironment(), ...config.env },
  });
  const client = new Client({ name: 'pr-reviewer-orchestrator', version: '0.1.0' });
  await client.connect(transport);

  return {
    async listTools(): Promise<ToolSpec[]> {
      const { tools } = await client.listTools();
      return tools.map((tool): ToolSpec => ({
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        inputSchema: tool.inputSchema,
      }));
    },

    async callTool(name, input, signal): Promise<ToolCallOutcome> {
      const result = await client.callTool(
        { name, arguments: input as Record<string, unknown> | undefined },
        signal ? { signal } : undefined,
      );

      if (result.isError) {
        return { isError: true, output: parseErrorContent(result.content) };
      }
      return { isError: false, output: result.structuredContent };
    },

    async close(): Promise<void> {
      await client.close();
    },
  };
}

/**
 * `build-server.ts` always puts the JSON-stringified `StructuredError` in
 * the first text content block on failure (see packages/mcp-server). Parsed
 * back out here so the loop and the model see the real `code`/`retryable`
 * fields, not an opaque string — falls back to a generic shape only if a
 * future tool ever breaks that convention.
 */
function parseErrorContent(content: Array<{ type: string; text?: string }>): unknown {
  const block = content.find((c) => c.type === 'text' && typeof c.text === 'string');
  if (!block?.text) {
    return { error: { code: 'internal_error', message: 'Tool call failed with no error detail', retryable: false } };
  }
  try {
    return JSON.parse(block.text);
  } catch {
    return { error: { code: 'internal_error', message: block.text, retryable: false } };
  }
}
