import type { GitHubClient, GitHubRequest, GitHubResponse } from '../../src/github/client.js';

/**
 * Deterministic, offline stand-in for GitHub. Tests declare responses by path
 * fragment, so the suite is free to run and does not flake on rate limits
 * (PRD 6.9, "mock GitHub and the LLM").
 */
export interface FakeRoute {
  match: (req: GitHubRequest) => boolean;
  respond: () => GitHubResponse<unknown> | Promise<GitHubResponse<unknown>>;
}

export interface FakeGitHub extends GitHubClient {
  calls: GitHubRequest[];
}

export function fakeGitHub(routes: FakeRoute[]): FakeGitHub {
  const calls: GitHubRequest[] = [];
  return {
    calls,
    async request<T>(req: GitHubRequest): Promise<GitHubResponse<T>> {
      calls.push(req);
      const route = routes.find((r) => r.match(req));
      if (!route) throw new Error(`No fake route matched: ${req.method ?? 'GET'} ${req.path}`);
      return (await route.respond()) as GitHubResponse<T>;
    },
  };
}

export function pullRequestPayload(overrides: Record<string, unknown> = {}) {
  return {
    title: 'Add rate limiting to the run trigger',
    changed_files: 2,
    base: { ref: 'main' },
    head: { ref: 'feat/rate-limit', sha: 'a'.repeat(40) },
    ...overrides,
  };
}

export function filePayload(overrides: Record<string, unknown> = {}) {
  return {
    filename: 'src/server.ts',
    status: 'modified',
    additions: 10,
    deletions: 2,
    patch: '@@ -1,3 +1,5 @@\n+const limit = 10;\n context();\n',
    ...overrides,
  };
}

/** A route that answers the PR metadata call (`/pulls/123`, no `/files`). */
export function prRoute(payload: unknown): FakeRoute {
  return {
    match: (req) => /\/pulls\/\d+$/.test(req.path),
    respond: () => ({ data: payload, link: undefined }),
  };
}

/** A route that answers the file-list call, optionally across several pages. */
export function filesRoute(pages: unknown[][]): FakeRoute {
  let index = 0;
  return {
    match: (req) => req.path.includes('/files'),
    respond: () => {
      const data = pages[index] ?? [];
      const hasNext = index < pages.length - 1;
      index += 1;
      return {
        data,
        link: hasNext
          ? `<https://api.github.com/repositories/1/pulls/1/files?page=${index + 1}>; rel="next"`
          : undefined,
      };
    },
  };
}

export function commentPayload(overrides: Record<string, unknown> = {}) {
  return {
    html_url: 'https://github.com/acme/widgets/pull/42#issuecomment-1',
    ...overrides,
  };
}

/** Answers the issue-comment creation call (`POST /issues/123/comments`). */
export function commentRoute(payload: unknown): FakeRoute {
  return {
    match: (req) => req.method === 'POST' && req.path.includes('/comments'),
    respond: () => ({ data: payload, link: undefined }),
  };
}

/**
 * Builds a "Get repository content" response for a regular text/binary file.
 * `text` is encoded as base64 the way GitHub actually returns it — tests
 * exercise the real decode path, not a shortcut around it.
 */
export function fileContentsPayload(text: string, overrides: Record<string, unknown> = {}) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return {
    type: 'file',
    encoding: 'base64',
    size: bytes.length,
    name: 'file.ts',
    path: 'src/file.ts',
    sha: 'b'.repeat(40),
    content: btoa(binary),
    ...overrides,
  };
}

/** Answers the contents call (`GET /repos/o/r/contents/<path>`). */
export function contentsRoute(payload: unknown): FakeRoute {
  return {
    match: (req) => req.path.includes('/contents/'),
    respond: () => ({ data: payload, link: undefined }),
  };
}
