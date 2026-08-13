import { McpServer } from '@modelcontextprotocol/server';
import {
  GET_FILE_CONTENTS_TOOL_DESCRIPTION,
  GET_PR_DIFF_TOOL_DESCRIPTION,
  POST_PR_COMMENT_TOOL_DESCRIPTION,
  getFileContents,
  getFileContentsInputSchema,
  getFileContentsOutputSchema,
  getPrDiff,
  getPrDiffInputSchema,
  getPrDiffOutputSchema,
  postPrComment,
  postPrCommentInputSchema,
  postPrCommentOutputSchema,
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

/**
 * The write-policy seam for `post_pr_comment`, the one mutating tool.
 * `dryRun` is deliberately absent from `postPrCommentInputSchema` (see that
 * schema's comment), so there is no wire field the model can set to control
 * it — but the orchestrator (a separate process talking to this server over
 * stdio) still needs a way to decide it per run. It does so the same way it
 * supplies credentials: by controlling what this server process is started
 * with, not by adding a hidden argument the model could also reach.
 *
 * The host-side confirm/deny UX (asking a human, or an automated policy)
 * lives in the orchestrator, milestone 3 stage 4 — this seam just carries
 * whatever that decision already was down to the tool call. The server-side
 * `input_required` elicitation from the PRD is explicitly out of scope here
 * and gets its own milestone.
 */
export type WritePolicy = 'confirm' | 'deny' | 'dry-run';
export type GetWritePolicy = (signal: AbortSignal | undefined) => WritePolicy | Promise<WritePolicy>;

export function buildServer(
  getOperationContext: GetOperationContext,
  getWritePolicy: GetWritePolicy,
): McpServer {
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

  server.registerTool(
    'get_file_contents',
    {
      description: GET_FILE_CONTENTS_TOOL_DESCRIPTION,
      inputSchema: getFileContentsInputSchema,
      outputSchema: getFileContentsOutputSchema,
    },
    async (args, ctx) => {
      try {
        const opCtx = await getOperationContext(ctx.mcpReq.signal);
        const result = await getFileContents(args, opCtx);
        return { content: [], structuredContent: result };
      } catch (err) {
        const structured = toOperationError(err).toStructured();
        logger.error(`get_file_contents failed: ${JSON.stringify(structured)}`);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(structured) }],
          isError: true,
        };
      }
    },
  );

  server.registerTool(
    'post_pr_comment',
    {
      description: POST_PR_COMMENT_TOOL_DESCRIPTION,
      inputSchema: postPrCommentInputSchema,
      outputSchema: postPrCommentOutputSchema,
    },
    async (args, ctx) => {
      const signal = ctx.mcpReq.signal;
      try {
        const policy = await getWritePolicy(signal);
        if (policy === 'deny') {
          logger.info('post_pr_comment denied by host write policy');
          return {
            content: [{ type: 'text' as const, text: 'Posting was denied by host policy.' }],
            isError: true,
          };
        }

        const opCtx = await getOperationContext(signal);
        const result = await postPrComment(args, opCtx, { dryRun: policy === 'dry-run' });
        return { content: [], structuredContent: result };
      } catch (err) {
        const structured = toOperationError(err).toStructured();
        logger.error(`post_pr_comment failed: ${JSON.stringify(structured)}`);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(structured) }],
          isError: true,
        };
      }
    },
  );

  return server;
}
