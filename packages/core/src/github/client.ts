import { OperationError } from '../errors.js';

/**
 * A deliberately small GitHub surface. Core depends on this interface, not on
 * `fetch` or Octokit, so tests inject a fake and the suite stays deterministic
 * and offline (PRD 6.9).
 */
export interface GitHubRequest {
  path: string;
  searchParams?: Record<string, string | number> | undefined;
  method?: 'GET' | 'POST';
  body?: unknown;
}

export interface GitHubResponse<T> {
  data: T;
  /** Raw `Link` header, used for pagination. */
  link: string | undefined;
}

export interface GitHubClient {
  request<T>(req: GitHubRequest): Promise<GitHubResponse<T>>;
}

export interface GitHubClientConfig {
  /**
   * Read by the *adapter* from its own context (env var for local MCP, the
   * authenticated request for remote MCP) and handed in here. Tokens are never
   * tool arguments (PRD 8).
   */
  token: string;
  baseUrl?: string;
  userAgent?: string;
  /** Injection seam for tests. */
  fetchImpl?: typeof fetch;
}

const DEFAULT_BASE_URL = 'https://api.github.com';
const DEFAULT_USER_AGENT = 'ai-pr-reviewer/0.1.0';

/** Parse `rel="next"` out of a GitHub `Link` header. */
export function parseNextLink(link: string | undefined): string | undefined {
  if (!link) return undefined;
  for (const part of link.split(',')) {
    const match = /<([^>]+)>\s*;\s*rel="([^"]+)"/.exec(part.trim());
    if (match && match[2] === 'next') return match[1];
  }
  return undefined;
}

function mapStatus(status: number, headers: Headers, bodyMessage: string | undefined): OperationError {
  const message = bodyMessage ?? `GitHub responded ${status}`;
  const details = { status };

  // A 403 with an exhausted quota is a rate limit, not an auth problem. The
  // distinction matters: one is retryable after a wait, the other never is.
  const remaining = headers.get('x-ratelimit-remaining');
  if ((status === 403 && remaining === '0') || status === 429) {
    const reset = headers.get('x-ratelimit-reset');
    return new OperationError('rate_limited', message, {
      details: { ...details, ...(reset ? { resetAt: Number(reset) } : {}) },
    });
  }

  if (status === 401 || status === 403) {
    return new OperationError('unauthorized', message, { details });
  }
  if (status === 404) {
    // GitHub returns 404 rather than 403 for private repos an unauthorised
    // token cannot see, so this message stays deliberately non-committal.
    return new OperationError('not_found', message, { details });
  }
  if (status === 422) {
    return new OperationError('invalid_input', message, { details });
  }
  return new OperationError('upstream_error', message, { details });
}

export function createGitHubClient(config: GitHubClientConfig): GitHubClient {
  const baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const doFetch = config.fetchImpl ?? globalThis.fetch;

  if (typeof doFetch !== 'function') {
    throw new OperationError('internal_error', 'No fetch implementation available');
  }

  return {
    async request<T>(req: GitHubRequest): Promise<GitHubResponse<T>> {
      // An absolute path means we are following a pagination link GitHub gave us.
      const url = req.path.startsWith('http') ? new URL(req.path) : new URL(baseUrl + req.path);
      for (const [key, value] of Object.entries(req.searchParams ?? {})) {
        url.searchParams.set(key, String(value));
      }

      let response: Response;
      try {
        response = await doFetch(url.toString(), {
          method: req.method ?? 'GET',
          headers: {
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            Authorization: `Bearer ${config.token}`,
            'User-Agent': config.userAgent ?? DEFAULT_USER_AGENT,
            ...(req.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(req.body !== undefined ? { body: JSON.stringify(req.body) } : {}),
        });
      } catch (cause) {
        // Network-level failure: no response at all. Retryable.
        throw new OperationError('upstream_error', 'Could not reach the GitHub API', { cause });
      }

      if (!response.ok) {
        let bodyMessage: string | undefined;
        try {
          const parsed = (await response.json()) as { message?: unknown };
          if (typeof parsed.message === 'string') bodyMessage = parsed.message;
        } catch {
          // Non-JSON error body; the status alone will have to do.
        }
        throw mapStatus(response.status, response.headers, bodyMessage);
      }

      try {
        return {
          data: (await response.json()) as T,
          link: response.headers.get('link') ?? undefined,
        };
      } catch (cause) {
        throw new OperationError('upstream_error', 'GitHub returned a malformed JSON body', { cause });
      }
    },
  };
}
