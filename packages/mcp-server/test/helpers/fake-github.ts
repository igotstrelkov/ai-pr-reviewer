import type { GitHubClient, GitHubRequest, GitHubResponse } from '@pr-reviewer/core';

/**
 * Minimal offline stand-in for GitHub, scoped to what this package's
 * contract test needs. Core's own fake (packages/core/test/helpers) isn't
 * part of core's published exports, so this is the "write the minimal
 * equivalent" branch rather than reaching across a package boundary into
 * another package's test directory.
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
    changed_files: 1,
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

/** Answers the PR metadata call (`/pulls/123`, no `/files`). */
export function prRoute(payload: unknown): FakeRoute {
  return {
    match: (req) => /\/pulls\/\d+$/.test(req.path),
    respond: () => ({ data: payload, link: undefined }),
  };
}

/** Answers the file-list call with a single page. */
export function filesRoute(files: unknown[]): FakeRoute {
  return {
    match: (req) => req.path.includes('/files'),
    respond: () => ({ data: files, link: undefined }),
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

/** Builds a "Get repository content" response for a regular text file. */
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
