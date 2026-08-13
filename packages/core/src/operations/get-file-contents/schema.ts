import * as z from 'zod/v4';
import { isValidOwner, isValidRepo } from '../../util/pr-ref.js';

/**
 * The model chooses this value and PR content is untrusted, so this is a
 * real boundary, not ceremony: no leading slash (would escape the repo root
 * when interpolated into the API path), and no "." / ".." / empty segment
 * (path traversal or a malformed double slash).
 */
function isValidRelativePath(path: string): boolean {
  if (path.length === 0 || path.startsWith('/')) return false;
  return path.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

export const getFileContentsInputSchema = z.object({
  owner: z
    .string()
    .refine(isValidOwner, 'Must be a valid GitHub user or organisation name')
    .describe('The GitHub user or organisation that owns the repository, e.g. "vercel".'),
  repo: z
    .string()
    .refine(isValidRepo, 'Must be a valid GitHub repository name')
    .describe('The repository name on its own, without the owner prefix, e.g. "next.js".'),
  path: z
    .string()
    .refine(isValidRelativePath, 'Must be a relative path with no ".." segments')
    .describe('Path to the file, relative to the repository root, e.g. "src/index.ts". No leading slash, no ".." segments.'),
  ref: z
    .string()
    .min(1, 'ref must not be empty')
    .describe(
      'The commit to read the file at — pass the `headSha` returned by get_pr_diff. A branch name reads ' +
        'whatever HEAD is at call time, which may have moved past the exact code the diff described.',
    ),
  startLine: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('1-based, inclusive. Omit to start from the beginning of the file.'),
  endLine: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('1-based, inclusive. Omit to read to the end of the file.'),
});

export type GetFileContentsInput = z.infer<typeof getFileContentsInputSchema>;

export const getFileContentsOutputSchema = z.object({
  path: z.string(),
  ref: z.string(),
  content: z
    .string()
    .optional()
    .describe('The file content for the returned line range. Absent when isBinary is true.'),
  startLine: z.number().int().nonnegative().describe('First line actually returned, after clamping to the file.'),
  endLine: z.number().int().nonnegative().describe('Last line actually returned, after clamping to the file.'),
  totalLines: z.number().int().nonnegative().describe('Total number of lines in the file.'),
  truncated: z.boolean().describe('True when the returned content was cut to fit the byte budget.'),
  isBinary: z
    .boolean()
    .describe('True when the file looks binary. content is omitted rather than dumped as base64.'),
});

export type GetFileContentsOutput = z.infer<typeof getFileContentsOutputSchema>;

/**
 * Operator configuration, deliberately outside the model-facing input
 * schema — same rule as `DiffLimits` in get-pr-diff/schema.ts.
 */
export interface FileLimits {
  maxContentBytes: number;
}

export const DEFAULT_FILE_LIMITS: FileLimits = {
  maxContentBytes: 20_000,
};
