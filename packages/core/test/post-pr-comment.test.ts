import { describe, expect, it } from 'vitest';
import { postPrComment } from '../src/operations/post-pr-comment/operation.js';
import { OperationError } from '../src/errors.js';
import type { OperationContext } from '../src/context.js';
import { commentPayload, commentRoute, fakeGitHub } from './helpers/fake-github.js';

const VALID_INPUT = { owner: 'acme', repo: 'widgets', prNumber: 42, body: 'Looks good to me.' };

describe('postPrComment', () => {
  it('posts a comment and returns its URL', async () => {
    const github = fakeGitHub([commentRoute(commentPayload())]);
    const ctx: OperationContext = { github };

    const result = await postPrComment(VALID_INPUT, ctx, { dryRun: false });

    expect(result).toEqual({
      commentUrl: 'https://github.com/acme/widgets/pull/42#issuecomment-1',
      posted: true,
      dryRun: false,
    });
    expect(github.calls).toHaveLength(1);
    expect(github.calls[0]).toMatchObject({
      path: '/repos/acme/widgets/issues/42/comments',
      method: 'POST',
      body: { body: 'Looks good to me.' },
    });
  });

  it('dry run validates without calling GitHub at all', async () => {
    const github = fakeGitHub([commentRoute(commentPayload())]);
    const ctx: OperationContext = { github };

    const result = await postPrComment(VALID_INPUT, ctx, { dryRun: true });

    expect(result).toEqual({ posted: false, dryRun: true });
    expect(github.calls).toHaveLength(0);
  });

  it('rejects malformed input as invalid_input rather than crashing', async () => {
    const github = fakeGitHub([commentRoute(commentPayload())]);
    const ctx: OperationContext = { github };

    await expect(postPrComment({ ...VALID_INPUT, body: '' }, ctx, { dryRun: true })).rejects.toMatchObject({
      code: 'invalid_input',
      retryable: false,
    });
    await expect(
      postPrComment({ ...VALID_INPUT, body: 'x'.repeat(65_537) }, ctx, { dryRun: true }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      postPrComment({ ...VALID_INPUT, owner: '../etc' }, ctx, { dryRun: true }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      postPrComment({ ...VALID_INPUT, prNumber: -1 }, ctx, { dryRun: true }),
    ).rejects.toBeInstanceOf(OperationError);

    // Invalid input is rejected before any network call, dry run or not.
    expect(github.calls).toHaveLength(0);
  });

  it('propagates upstream failures as OperationError, not raw throws', async () => {
    const ctx: OperationContext = {
      github: {
        async request() {
          throw new OperationError('rate_limited', 'Rate limited', { retryable: true });
        },
      },
    };

    await expect(postPrComment(VALID_INPUT, ctx, { dryRun: false })).rejects.toMatchObject({
      code: 'rate_limited',
      retryable: true,
    });
  });
});
