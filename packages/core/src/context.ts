import type { GitHubClient } from './github/client.js';

/**
 * Everything an operation needs that is *not* a model-supplied argument.
 *
 * This split is the mechanism behind PRD 8's "credentials are never tool
 * arguments": the tool's Zod `inputSchema` describes only what the model may
 * choose, while authenticated clients arrive here from the adapter's own
 * context. A model cannot name a credential it cannot see.
 */
export interface OperationContext {
  github: GitHubClient;
  /** Propagated into GitHub calls so long-running work can be cancelled. */
  signal?: AbortSignal | undefined;
}
