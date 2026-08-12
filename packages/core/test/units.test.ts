import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parsePrRef } from '../src/util/pr-ref.js';
import { byteLength, truncateText } from '../src/util/truncate.js';
import { createGitHubClient, parseNextLink } from '../src/github/client.js';
import { OperationError, toOperationError } from '../src/errors.js';

describe('parsePrRef', () => {
  it('accepts the URL forms a developer actually pastes', () => {
    const expected = { owner: 'acme', repo: 'widgets', prNumber: 42 };
    for (const input of [
      'https://github.com/acme/widgets/pull/42',
      'https://github.com/acme/widgets/pull/42/files',
      'https://github.com/acme/widgets/pull/42#issuecomment-1',
      'https://www.github.com/acme/widgets/pull/42/',
      'github.com/acme/widgets/pull/42',
      '  https://github.com/acme/widgets/pull/42  ',
    ]) {
      expect(parsePrRef(input), input).toEqual(expected);
    }
  });

  it('accepts the owner/repo#number shorthand used by the eval golden set', () => {
    expect(parsePrRef('acme/widgets#42')).toEqual({ owner: 'acme', repo: 'widgets', prNumber: 42 });
    expect(parsePrRef('vercel/next.js#1234').repo).toBe('next.js');
  });

  it('fails closed on hosts that are not GitHub', () => {
    // PR bodies are untrusted input; an injected link must not become a target.
    expect(() => parsePrRef('https://evil.example.com/acme/widgets/pull/42')).toThrow(OperationError);
    expect(() => parsePrRef('https://github.com.evil.example/a/b/pull/1')).toThrow(OperationError);
  });

  it('honours an explicit enterprise host allowlist', () => {
    expect(
      parsePrRef('https://git.acme.internal/acme/widgets/pull/7', {
        allowedHosts: ['git.acme.internal'],
      }),
    ).toEqual({ owner: 'acme', repo: 'widgets', prNumber: 7 });
  });

  it('rejects malformed references', () => {
    for (const input of ['', '   ', 'not a url', 'https://github.com/acme/widgets', 'acme/widgets#0']) {
      expect(() => parsePrRef(input), input).toThrow(OperationError);
    }
  });
});

describe('truncateText', () => {
  it('leaves text under budget untouched', () => {
    const result = truncateText('hello\nworld', 100);
    expect(result).toEqual({ text: 'hello\nworld', truncated: false, originalBytes: 11 });
  });

  it('cuts on a line boundary when one is available', () => {
    const text = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n');
    const result = truncateText(text, 100);
    expect(result.truncated).toBe(true);
    expect(result.text.endsWith('\n')).toBe(false);
    expect(result.text.split('\n').at(-1)).toMatch(/^line \d+$/);
  });

  it('still returns content when there is no usable line boundary', () => {
    const result = truncateText('x'.repeat(500), 50);
    expect(result.truncated).toBe(true);
    expect(result.text.length).toBeGreaterThan(0);
  });

  it('measures budgets in bytes, so multibyte content cannot overrun', () => {
    const emoji = '🚀'.repeat(100); // 4 bytes each
    expect(byteLength(emoji)).toBe(400);
    const result = truncateText(emoji, 100);
    expect(result.truncated).toBe(true);
    expect(byteLength(result.text)).toBeLessThanOrEqual(100);
  });
});

describe('parseNextLink', () => {
  it('extracts only the next relation', () => {
    const header = '<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=9>; rel="last"';
    expect(parseNextLink(header)).toBe('https://api.github.com/x?page=2');
  });

  it('returns undefined on the last page', () => {
    expect(parseNextLink('<https://api.github.com/x?page=1>; rel="prev"')).toBeUndefined();
    expect(parseNextLink(undefined)).toBeUndefined();
  });
});

describe('createGitHubClient', () => {
  function clientReturning(status: number, body: unknown, headers: Record<string, string> = {}) {
    const fetchImpl = (async () =>
      new Response(JSON.stringify(body), { status, headers })) as unknown as typeof fetch;
    return createGitHubClient({ token: 'test-token', fetchImpl });
  }

  it('maps HTTP status codes onto the error taxonomy', async () => {
    const cases: Array<[number, string, Record<string, string>]> = [
      [404, 'not_found', {}],
      [401, 'unauthorized', {}],
      [403, 'unauthorized', { 'x-ratelimit-remaining': '55' }],
      [403, 'rate_limited', { 'x-ratelimit-remaining': '0' }],
      [429, 'rate_limited', {}],
      [422, 'invalid_input', {}],
      [500, 'upstream_error', {}],
    ];

    for (const [status, code, headers] of cases) {
      const client = clientReturning(status, { message: 'boom' }, headers);
      await expect(client.request({ path: '/x' }), `${status}`).rejects.toMatchObject({ code });
    }
  });

  it('marks transport failures retryable', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('network down');
    }) as unknown as typeof fetch;
    const client = createGitHubClient({ token: 't', fetchImpl });

    await expect(client.request({ path: '/x' })).rejects.toMatchObject({
      code: 'upstream_error',
      retryable: true,
    });
  });

  it('sends the token as a header and never in the URL', async () => {
    let seenUrl = '';
    let seenHeaders: Record<string, string> = {};
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seenUrl = url;
      seenHeaders = init.headers as Record<string, string>;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    await createGitHubClient({ token: 'secret-token', fetchImpl }).request({
      path: '/repos/a/b/pulls/1',
      searchParams: { per_page: 100 },
    });

    expect(seenUrl).not.toContain('secret-token');
    expect(seenHeaders['Authorization']).toBe('Bearer secret-token');
    expect(seenUrl).toContain('per_page=100');
  });
});

describe('error funnel', () => {
  it('wraps unknown throwables so an adapter can never leak a raw crash', () => {
    const wrapped = toOperationError(new TypeError('kaboom'));
    expect(wrapped.code).toBe('internal_error');
    expect(wrapped.toStructured().error.message).toBe('kaboom');
  });

  it('omits cause and stack from the structured form sent to the model', () => {
    const err = new OperationError('not_found', 'nope', { cause: new Error('inner detail') });
    expect(JSON.stringify(err.toStructured())).not.toContain('inner detail');
  });
});

describe('core package boundary', () => {
  it('declares no adapter, MCP, or LLM dependencies', () => {
    // PRD 5 says core owns the operations and imports no MCP SDK, no LLM
    // client, no HTTP server. Asserting it here means the boundary is enforced
    // by CI rather than by good intentions.
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    const deps = Object.keys(pkg.dependencies ?? {});

    expect(deps).toEqual(['zod']);
    for (const forbidden of ['@modelcontextprotocol', 'openai', '@anthropic-ai', 'express', 'hono', 'next']) {
      expect(deps.some((d) => d.includes(forbidden)), `${forbidden} must not be a core dependency`).toBe(false);
    }
  });
});
