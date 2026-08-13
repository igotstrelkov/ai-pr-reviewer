export { postPrComment } from './operation.js';
export {
  postPrCommentInputSchema,
  postPrCommentOutputSchema,
  type PostPrCommentInput,
  type PostPrCommentOutput,
  type PostPrCommentOptions,
} from './schema.js';

/**
 * Model-facing tool description. Lives beside the operation so the adapter
 * has nothing to invent, and every surface advertises the tool identically.
 */
export const POST_PR_COMMENT_TOOL_DESCRIPTION =
  'Post a single comment on a GitHub pull request. This is the only tool in this set that writes to ' +
  'GitHub — call it once, deliberately, after you are confident in your review. It does not accept a ' +
  'dry-run flag: whether this call actually posts is controlled by the host running you, not by you.';
