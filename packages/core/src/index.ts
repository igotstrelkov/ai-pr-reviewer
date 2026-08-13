/**
 * Public surface of the core package.
 *
 * Core is LLM-agnostic and adapter-agnostic: no MCP SDK, no model client, no
 * HTTP server, no terminal I/O. Every surface (local MCP, remote MCP, CLI,
 * eval harness) imports from here, so there are no drifting copies of the
 * tool logic (PRD 5, 6.1).
 */

export {
  OperationError,
  isOperationError,
  toOperationError,
  OPERATION_ERROR_CODES,
  type OperationErrorCode,
  type StructuredError,
} from './errors.js';

export type { OperationContext } from './context.js';

export {
  createGitHubClient,
  parseNextLink,
  type GitHubClient,
  type GitHubClientConfig,
  type GitHubRequest,
  type GitHubResponse,
} from './github/client.js';

export {
  parsePrRef,
  isValidOwner,
  isValidRepo,
  type PrRef,
  type ParsePrRefOptions,
} from './util/pr-ref.js';

export { truncateText, byteLength, truncationNotice, type TruncateResult } from './util/truncate.js';

export { isGeneratedPath, orderByReviewability } from './util/generated-paths.js';

export * from './operations/get-pr-diff/index.js';
export * from './operations/post-pr-comment/index.js';
export * from './operations/get-file-contents/index.js';
