export { getFileContents } from './operation.js';
export {
  getFileContentsInputSchema,
  getFileContentsOutputSchema,
  DEFAULT_FILE_LIMITS,
  type GetFileContentsInput,
  type GetFileContentsOutput,
  type FileLimits,
} from './schema.js';

/**
 * Model-facing tool description. Lives beside the operation so the adapter has
 * nothing to invent, and every surface advertises the tool identically.
 */
export const GET_FILE_CONTENTS_TOOL_DESCRIPTION =
  'Read a slice of a file from a GitHub repository at a specific commit. Use this to recover content that ' +
  'get_pr_diff truncated or omitted (check its `truncated`, `patchTruncated`, and `patchOmitted` fields), or to ' +
  'read a caller, interface, or test the diff never showed, before judging whether a change is safe. Always pass ' +
  'the `headSha` returned by get_pr_diff as `ref`, so the read stays pinned to the exact commit the diff ' +
  'described rather than whatever a branch has moved to since. Pass startLine/endLine to fetch just the region ' +
  'you need — omit both only when you actually need the whole file. Files get_pr_diff flagged `generated: true` ' +
  'are vendored or build output and are not worth reading this way.';
