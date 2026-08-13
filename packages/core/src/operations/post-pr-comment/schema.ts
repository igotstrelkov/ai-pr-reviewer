import * as z from 'zod/v4';
import { isValidOwner, isValidRepo } from '../../util/pr-ref.js';

/**
 * Deliberately does NOT include `dryRun`. Whether this call actually writes
 * to GitHub is a host/operator decision (PRD 8's "budgets are operator
 * config" rule extended to "write modes are operator config") — the model
 * chooses what to say, not whether saying it is a dry run.
 */
export const postPrCommentInputSchema = z.object({
  owner: z
    .string()
    .refine(isValidOwner, 'Must be a valid GitHub user or organisation name')
    .describe('The GitHub user or organisation that owns the repository, e.g. "vercel".'),
  repo: z
    .string()
    .refine(isValidRepo, 'Must be a valid GitHub repository name')
    .describe('The repository name on its own, without the owner prefix, e.g. "next.js".'),
  prNumber: z
    .number()
    .int()
    .positive()
    .describe('The pull request number as it appears in the PR URL, e.g. 1234.'),
  body: z
    .string()
    .min(1, 'Comment body must not be empty')
    .max(65_536, 'Comment body exceeds GitHub\'s maximum comment length')
    .describe('The comment text to post, in GitHub-flavored Markdown.'),
});

export type PostPrCommentInput = z.infer<typeof postPrCommentInputSchema>;

export const postPrCommentOutputSchema = z.object({
  commentUrl: z.string().optional().describe('The URL of the posted comment. Absent in dry-run mode.'),
  posted: z.boolean().describe('True when a comment was actually created on GitHub.'),
  dryRun: z.boolean().describe('True when this call validated the request without posting.'),
});

export type PostPrCommentOutput = z.infer<typeof postPrCommentOutputSchema>;

/**
 * Operator configuration, outside the model-facing input schema — see the
 * comment on `postPrCommentInputSchema` above.
 */
export interface PostPrCommentOptions {
  dryRun: boolean;
}
