import * as z from 'zod/v4';
import type { OperationContext } from '../../context.js';
import { OperationError } from '../../errors.js';
import {
  postPrCommentInputSchema,
  type PostPrCommentOptions,
  type PostPrCommentOutput,
} from './schema.js';

/** Shape of the GitHub REST response we actually consume. */
interface IssueCommentPayload {
  html_url: string;
}

/**
 * Post a single comment on a pull request. The only mutating operation in
 * this project — `options.dryRun` decides whether GitHub is actually called,
 * and is required (no default) so a caller cannot forget to make that choice
 * explicit.
 */
export async function postPrComment(
  rawInput: unknown,
  ctx: OperationContext,
  options: PostPrCommentOptions,
): Promise<PostPrCommentOutput> {
  const parsed = postPrCommentInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new OperationError('invalid_input', 'Invalid arguments for post_pr_comment', {
      details: { issues: z.treeifyError(parsed.error) },
    });
  }
  const { owner, repo, prNumber, body } = parsed.data;

  if (options.dryRun) {
    return { posted: false, dryRun: true };
  }

  const { data } = await ctx.github.request<IssueCommentPayload>({
    // PRs are issues in GitHub's data model; this posts a general PR
    // comment (not a line-anchored review comment).
    path: `/repos/${owner}/${repo}/issues/${prNumber}/comments`,
    method: 'POST',
    body: { body },
  });

  return { commentUrl: data.html_url, posted: true, dryRun: false };
}
