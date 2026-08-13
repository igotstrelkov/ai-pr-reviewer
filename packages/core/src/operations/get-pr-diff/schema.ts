import * as z from 'zod/v4';
import { isValidOwner, isValidRepo } from '../../util/pr-ref.js';

/**
 * This is the *only* schema written for this tool. The MCP adapter passes it
 * straight to `registerTool` as `inputSchema`; the SDK derives the JSON Schema
 * the model sees, validates arguments before the handler runs, and infers the
 * handler's types from it. The provider adapter (PRD 6.2) derives the
 * OpenAI/Claude tool definitions from the same object.
 *
 * `.describe()` text is therefore model-facing documentation, not a comment.
 * Note what is absent: no token, no base URL, no limits. Credentials come from
 * the adapter's context (PRD 8) and budgets are operator config, not something
 * the model may raise to blow its own context window.
 */
export const getPrDiffInputSchema = z.object({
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
});

export type GetPrDiffInput = z.infer<typeof getPrDiffInputSchema>;

export const changedFileStatusSchema = z.enum([
  'added',
  'removed',
  'modified',
  'renamed',
  'copied',
  'changed',
  'unchanged',
]);

export const changedFileSchema = z.object({
  filename: z.string().describe('Path of the file relative to the repository root.'),
  status: changedFileStatusSchema.describe('How the file changed in this pull request.'),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  /**
   * Absent for binary files, and dropped (not truncated) when the total patch
   * budget is exhausted — the file still appears so the model knows it changed.
   */
  patch: z.string().optional().describe('Unified diff hunk for this file. Absent for binary files or when the diff budget was exhausted.'),
  patchTruncated: z
    .boolean()
    .describe('True when the patch shown is only the beginning of a larger diff.'),
  patchOmitted: z
    .boolean()
    .describe('True when this file changed but no patch is shown at all.'),
  previousFilename: z.string().optional().describe('Former path, for renamed or copied files.'),
  generated: z
    .boolean()
    .describe(
      'True when this path looks vendored or build-generated (e.g. a lockfile, node_modules, dist/). ' +
        'Worth noting if a PR commits it, not worth reviewing line by line.',
    ),
});

export type ChangedFile = z.infer<typeof changedFileSchema>;

export const truncationSchema = z.object({
  filesOmitted: z.number().int().nonnegative(),
  patchesTruncated: z.number().int().nonnegative(),
  patchesOmitted: z.number().int().nonnegative(),
  reason: z.string().optional(),
});

export const getPrDiffOutputSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  prNumber: z.number().int().positive(),
  title: z.string(),
  baseRef: z.string().describe('Branch the pull request targets.'),
  headRef: z.string().describe('Branch the pull request comes from.'),
  /**
   * Pinning to the head SHA matters: a follow-up `get_file_contents` call that
   * passed the branch name would read whatever HEAD is at that moment, which
   * may no longer be what this diff describes.
   */
  headSha: z.string().describe('Commit SHA of the pull request head. Pass this as `ref` when reading file contents so the view stays consistent with this diff.'),
  files: z.array(changedFileSchema),
  totalFiles: z.number().int().nonnegative().describe('Number of changed files in the pull request, which may exceed the number returned here.'),
  truncated: z.boolean().describe('True when this response is not the complete diff.'),
  truncation: truncationSchema,
});

export type GetPrDiffOutput = z.infer<typeof getPrDiffOutputSchema>;

/**
 * Operator configuration, deliberately outside the model-facing input schema.
 * Defaults are sized for a ~200k-token context with room left for retrieval
 * results and the review itself.
 */
export interface DiffLimits {
  maxFiles: number;
  maxPatchBytesPerFile: number;
  maxTotalPatchBytes: number;
}

export const DEFAULT_DIFF_LIMITS: DiffLimits = {
  maxFiles: 50,
  maxPatchBytesPerFile: 20_000,
  maxTotalPatchBytes: 120_000,
};
