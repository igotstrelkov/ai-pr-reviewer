import { describe, expect, it } from 'vitest';
import { getFileContents } from '../src/operations/get-file-contents/operation.js';
import { getFileContentsOutputSchema } from '../src/operations/get-file-contents/schema.js';
import { OperationError } from '../src/errors.js';
import type { OperationContext } from '../src/context.js';
import { contentsRoute, fakeGitHub, fileContentsPayload } from './helpers/fake-github.js';

const VALID_INPUT = { owner: 'acme', repo: 'widgets', path: 'src/server.ts', ref: 'a'.repeat(40) };

function ctxWith(payload: unknown): { ctx: OperationContext; github: ReturnType<typeof fakeGitHub> } {
  const github = fakeGitHub([contentsRoute(payload)]);
  return { ctx: { github }, github };
}

describe('getFileContents', () => {
  it('returns the whole file when no line range is given', async () => {
    const text = 'line1\nline2\nline3\n';
    const { ctx } = ctxWith(fileContentsPayload(text));

    const result = await getFileContents(VALID_INPUT, ctx);

    expect(result.content).toBe('line1\nline2\nline3');
    expect(result.startLine).toBe(1);
    expect(result.endLine).toBe(3);
    expect(result.totalLines).toBe(3);
    expect(result.truncated).toBe(false);
    expect(result.isBinary).toBe(false);
    expect(() => getFileContentsOutputSchema.parse(result)).not.toThrow();
  });

  it('slices to the requested line range', async () => {
    const text = Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join('\n');
    const { ctx } = ctxWith(fileContentsPayload(text));

    const result = await getFileContents({ ...VALID_INPUT, startLine: 3, endLine: 5 }, ctx);

    expect(result.content).toBe('line3\nline4\nline5');
    expect(result.startLine).toBe(3);
    expect(result.endLine).toBe(5);
    expect(result.totalLines).toBe(10);
  });

  it('clamps an endLine past EOF instead of erroring', async () => {
    const text = 'line1\nline2\nline3';
    const { ctx } = ctxWith(fileContentsPayload(text));

    const result = await getFileContents({ ...VALID_INPUT, startLine: 2, endLine: 999 }, ctx);

    expect(result.startLine).toBe(2);
    expect(result.endLine).toBe(3);
    expect(result.content).toBe('line2\nline3');
  });

  it('rejects endLine < startLine', async () => {
    const { ctx } = ctxWith(fileContentsPayload('line1\nline2\n'));

    await expect(
      getFileContents({ ...VALID_INPUT, startLine: 5, endLine: 2 }, ctx),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('rejects path traversal and absolute paths before making any GitHub call', async () => {
    const { ctx, github } = ctxWith(fileContentsPayload('irrelevant'));

    await expect(getFileContents({ ...VALID_INPUT, path: '../etc/passwd' }, ctx)).rejects.toMatchObject({
      code: 'invalid_input',
    });
    await expect(getFileContents({ ...VALID_INPUT, path: '/etc/passwd' }, ctx)).rejects.toMatchObject({
      code: 'invalid_input',
    });
    await expect(getFileContents({ ...VALID_INPUT, path: '' }, ctx)).rejects.toMatchObject({
      code: 'invalid_input',
    });
    expect(github.calls).toHaveLength(0);
  });

  it('detects binary content and omits it rather than dumping base64', async () => {
    const binaryText = 'PNG\x00\x01\x02garbage';
    const { ctx } = ctxWith(fileContentsPayload(binaryText, { name: 'logo.png' }));

    const result = await getFileContents({ ...VALID_INPUT, path: 'logo.png' }, ctx);

    expect(result.isBinary).toBe(true);
    expect(result.content).toBeUndefined();
    expect(() => getFileContentsOutputSchema.parse(result)).not.toThrow();
  });

  it('fails cleanly, not a crash, when the file exceeds the inline-content ceiling', async () => {
    const { ctx } = ctxWith({
      type: 'file',
      encoding: 'none',
      content: '',
      size: 5_000_000,
      name: 'huge.bin',
      path: 'huge.bin',
      sha: 'c'.repeat(40),
    });

    await expect(getFileContents({ ...VALID_INPUT, path: 'huge.bin' }, ctx)).rejects.toMatchObject({
      code: 'invalid_input',
      retryable: false,
      details: { sizeBytes: 5_000_000 },
    });
  });

  it('rejects a path that resolves to a directory instead of crashing on the array shape', async () => {
    const github = fakeGitHub([contentsRoute([fileContentsPayload('a'), fileContentsPayload('b')])]);

    await expect(getFileContents({ ...VALID_INPUT, path: 'src' }, { github })).rejects.toMatchObject({
      code: 'invalid_input',
    });
  });

  it('maps a missing file to not_found', async () => {
    const github: OperationContext['github'] = {
      async request() {
        throw new OperationError('not_found', 'Not Found', { details: { status: 404 } });
      },
    };

    await expect(getFileContents(VALID_INPUT, { github })).rejects.toMatchObject({
      code: 'not_found',
      retryable: false,
    });
  });

  it('rejects malformed input as invalid_input', async () => {
    const { ctx } = ctxWith(fileContentsPayload('x'));

    await expect(getFileContents({ owner: 'acme', repo: 'widgets' }, ctx)).rejects.toMatchObject({
      code: 'invalid_input',
    });
  });
});
