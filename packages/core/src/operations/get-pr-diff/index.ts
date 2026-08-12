export { getPrDiff } from './operation.js';
export {
  getPrDiffInputSchema,
  getPrDiffOutputSchema,
  changedFileSchema,
  changedFileStatusSchema,
  truncationSchema,
  DEFAULT_DIFF_LIMITS,
  type GetPrDiffInput,
  type GetPrDiffOutput,
  type ChangedFile,
  type DiffLimits,
} from './schema.js';

/**
 * Model-facing tool description. Lives beside the operation so the adapter has
 * nothing to invent, and every surface advertises the tool identically.
 */
export const GET_PR_DIFF_TOOL_DESCRIPTION =
  'Fetch the list of files changed by a GitHub pull request, with the unified diff for each. ' +
  'Call this first when reviewing a pull request. Large diffs are truncated to fit the context ' +
  'window: check the `truncated` and `truncation` fields, and use get_file_contents at the ' +
  'returned `headSha` to read anything that was shortened or omitted.';
