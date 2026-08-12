import { McpServer } from '@modelcontextprotocol/server';
import {
  GET_PR_DIFF_TOOL_DESCRIPTION,
  getPrDiff,
  getPrDiffInputSchema,
  getPrDiffOutputSchema,
  toOperationError,
  type OperationContext,
} from '@pr-reviewer/core';
import { logger } from './logger.js';

/**
 * The credential seam: `buildServer` never reads `process.env` and never
 * constructs a `GitHubClient` itself. It asks the caller for an
 * `OperationContext` once per tool call instead, so this exact factory can
 * be handed a closure that resolves a token from an environment variable
 * (this package's stdio entry, `server.ts`) today, and a closure that reads
 * an OAuth-authenticated HTTP request tomorrow, without changing a line
 * here. The `signal` flows in from the tool call so the caller's context can
 * carry per-invocation cancellation.
 */
export type GetOperationContext = (
  signal: AbortSignal | undefined,
) => OperationContext | Promise<OperationContext>;

export function buildServer(getOperationContext: GetOperationContext): McpServer {
  const server = new McpServer({ name: 'pr-reviewer-mcp', version: '0.1.0' });

  server.registerTool(
    'get_pr_diff',
    {
      description: GET_PR_DIFF_TOOL_DESCRIPTION,
      inputSchema: getPrDiffInputSchema,
      outputSchema: getPrDiffOutputSchema,
    },
    async (args, ctx) => {
      try {
        const opCtx = await getOperationContext(ctx.mcpReq.signal);
        const result = await getPrDiff(args, opCtx);
        return { content: [], structuredContent: result };
      } catch (err) {
        const structured = toOperationError(err).toStructured();
        logger.error(`get_pr_diff failed: ${JSON.stringify(structured)}`);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(structured) }],
          isError: true,
        };
      }
    },
  );

  return server;
}
