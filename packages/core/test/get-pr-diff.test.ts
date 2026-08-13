import { describe, expect, it } from 'vitest';
import { getPrDiff } from '../src/operations/get-pr-diff/operation.js';
import { getPrDiffOutputSchema } from '../src/operations/get-pr-diff/schema.js';
import { OperationError } from '../src/errors.js';
import type { OperationContext } from '../src/context.js';
import {
  fakeGitHub,
  filePayload,
  filesRoute,
  prRoute,
  pullRequestPayload,
} from './helpers/fake-github.js';

const VALID_INPUT = { owner: 'acme', repo: 'widgets', prNumber: 42 };

function ctxWith(pr: unknown, pages: unknown[][]): OperationContext {
  return { github: fakeGitHub([prRoute(pr), filesRoute(pages)]) };
}

describe('getPrDiff', () => {
  it('returns a diff that satisfies its own declared output schema', async () => {
    const ctx = ctxWith(pullRequestPayload(), [[filePayload(), filePayload({ filename: 'src/x.ts' })]]);

    const result = await getPrDiff(VALID_INPUT, ctx);

    // The contract the MCP adapter declares as outputSchema must actually hold.
    expect(() => getPrDiffOutputSchema.parse(result)).not.toThrow();
    expect(result.files).toHaveLength(2);
    expect(result.truncated).toBe(false);
    expect(result.headSha).toBe('a'.repeat(40));
    expect(result.baseRef).toBe('main');
  });

  it('rejects malformed input as invalid_input rather than crashing', async () => {
    const ctx = ctxWith(pullRequestPayload(), [[]]);

    await expect(getPrDiff({ owner: 'acme', repo: 'widgets' }, ctx)).rejects.toMatchObject({
      code: 'invalid_input',
      retryable: false,
    });
    await expect(getPrDiff({ ...VALID_INPUT, prNumber: -3 }, ctx)).rejects.toBeInstanceOf(OperationError);
    // Owner patterns are enforced so the model cannot smuggle a path traversal.
    await expect(getPrDiff({ ...VALID_INPUT, owner: '../etc' }, ctx)).rejects.toMatchObject({
      code: 'invalid_input',
    });
  });

  it('follows pagination until the file list is exhausted', async () => {
    const pageOne = Array.from({ length: 3 }, (_, i) => filePayload({ filename: `a${i}.ts` }));
    const pageTwo = Array.from({ length: 2 }, (_, i) => filePayload({ filename: `b${i}.ts` }));
    const ctx = ctxWith(pullRequestPayload({ changed_files: 5 }), [pageOne, pageTwo]);

    const result = await getPrDiff(VALID_INPUT, ctx);

    expect(result.files.map((f) => f.filename)).toEqual(['a0.ts', 'a1.ts', 'a2.ts', 'b0.ts', 'b1.ts']);
    expect(result.truncated).toBe(false);
  });

  it('caps the number of files and reports the omission', async () => {
    const files = Array.from({ length: 10 }, (_, i) => filePayload({ filename: `f${i}.ts` }));
    const ctx = ctxWith(pullRequestPayload({ changed_files: 10 }), [files]);

    const result = await getPrDiff(VALID_INPUT, ctx, {
      maxFiles: 4,
      maxPatchBytesPerFile: 10_000,
      maxTotalPatchBytes: 100_000,
    });

    expect(result.files).toHaveLength(4);
    expect(result.totalFiles).toBe(10);
    expect(result.truncated).toBe(true);
    expect(result.truncation.filesOmitted).toBe(6);
    expect(result.truncation.reason).toBeDefined();
  });

  it('truncates an oversized patch but keeps the file visible', async () => {
    const huge = Array.from({ length: 500 }, (_, i) => `+line ${i}`).join('\n');
    const ctx = ctxWith(pullRequestPayload({ changed_files: 1 }), [[filePayload({ patch: huge })]]);

    const result = await getPrDiff(VALID_INPUT, ctx, {
      maxFiles: 50,
      maxPatchBytesPerFile: 200,
      maxTotalPatchBytes: 100_000,
    });

    const file = result.files[0]!;
    expect(file.patchTruncated).toBe(true);
    expect(file.patchOmitted).toBe(false);
    expect(file.patch).toContain('truncated');
    expect(file.patch!.length).toBeLessThan(huge.length);
    expect(result.truncation.patchesTruncated).toBe(1);
  });

  it('drops patches once the total budget is spent, preserving file metadata', async () => {
    const patch = 'x'.repeat(400);
    const files = Array.from({ length: 5 }, (_, i) => filePayload({ filename: `f${i}.ts`, patch }));
    const ctx = ctxWith(pullRequestPayload({ changed_files: 5 }), [files]);

    const result = await getPrDiff(VALID_INPUT, ctx, {
      maxFiles: 50,
      maxPatchBytesPerFile: 400,
      maxTotalPatchBytes: 800,
    });

    // Every file is still listed — the model must know what changed even when
    // it cannot see how.
    expect(result.files).toHaveLength(5);
    expect(result.files.filter((f) => f.patchOmitted).length).toBeGreaterThan(0);
    for (const file of result.files) {
      expect(file.filename).toBeTruthy();
      expect(file.additions).toBe(10);
    }
    expect(result.truncated).toBe(true);
  });

  it('handles binary files, which have no patch, without marking them omitted', async () => {
    const ctx = ctxWith(pullRequestPayload({ changed_files: 1 }), [
      [filePayload({ filename: 'logo.png', patch: undefined })],
    ]);

    const result = await getPrDiff(VALID_INPUT, ctx);

    const file = result.files[0]!;
    expect(file.patch).toBeUndefined();
    expect(file.patchOmitted).toBe(false);
    expect(result.truncated).toBe(false);
  });

  it('preserves rename metadata and degrades unknown statuses', async () => {
    const ctx = ctxWith(pullRequestPayload({ changed_files: 2 }), [
      [
        filePayload({ filename: 'new.ts', status: 'renamed', previous_filename: 'old.ts' }),
        filePayload({ filename: 'odd.ts', status: 'some_future_status' }),
      ],
    ]);

    const result = await getPrDiff(VALID_INPUT, ctx);

    expect(result.files[0]!.previousFilename).toBe('old.ts');
    expect(result.files[1]!.status).toBe('changed');
    expect(() => getPrDiffOutputSchema.parse(result)).not.toThrow();
  });

  it('flags generated paths and reorders them after reviewable ones within the fetched patch budget', async () => {
    const files = [
      filePayload({ filename: 'package-lock.json', patch: 'x'.repeat(300) }),
      filePayload({ filename: 'src/a.ts', patch: 'x'.repeat(300) }),
      filePayload({ filename: 'src/b.ts', patch: 'x'.repeat(300) }),
    ];
    const ctx = ctxWith(pullRequestPayload({ changed_files: 3 }), [files]);

    const result = await getPrDiff(VALID_INPUT, ctx, {
      maxFiles: 50,
      maxPatchBytesPerFile: 400,
      // Only enough total budget for two of the three patches — the
      // lockfile should be the one left without a patch, not src/b.ts.
      maxTotalPatchBytes: 600,
    });

    expect(result.files.map((f) => f.filename)).toEqual(['src/a.ts', 'src/b.ts', 'package-lock.json']);
    expect(result.files.map((f) => f.generated)).toEqual([false, false, true]);
    expect(result.files.find((f) => f.filename === 'package-lock.json')?.patchOmitted).toBe(true);
    expect(result.files.find((f) => f.filename === 'src/b.ts')?.patchOmitted).toBe(false);
  });

  it('propagates upstream failures as OperationError, not raw throws', async () => {
    const ctx: OperationContext = {
      github: {
        async request() {
          throw new OperationError('not_found', 'Not Found', { details: { status: 404 } });
        },
      },
    };

    await expect(getPrDiff(VALID_INPUT, ctx)).rejects.toMatchObject({
      code: 'not_found',
      retryable: false,
    });
  });

  it('aborts paging when the request signal is cancelled', async () => {
    const controller = new AbortController();
    const ctx: OperationContext = {
      ...ctxWith(pullRequestPayload(), [[filePayload()]]),
      signal: controller.signal,
    };
    controller.abort();

    await expect(getPrDiff(VALID_INPUT, ctx)).rejects.toThrow();
  });
});
