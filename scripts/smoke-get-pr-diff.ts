/**
 * Throwaway smoke test: exercise `getPrDiff` against the real GitHub API.
 * Every unit test uses `fakeGitHub`, so this is the first time the operation
 * sees an actual response shape. Run with:
 *
 *   npm run build   # this script consumes the compiled @pr-reviewer/core
 *   GITHUB_TOKEN=ghp_... node --experimental-strip-types scripts/smoke-get-pr-diff.ts <pr-ref>
 *
 * <pr-ref> accepts anything parsePrRef accepts: a full PR URL, `github.com/...`,
 * or the `owner/repo#123` shorthand.
 */
import {
  createGitHubClient,
  getPrDiff,
  parsePrRef,
  toOperationError,
} from '@pr-reviewer/core';

const prRefArg = process.argv[2];
if (!prRefArg) {
  console.error('Usage: smoke-get-pr-diff.ts <pr-ref>');
  console.error('  e.g. smoke-get-pr-diff.ts https://github.com/acme/widgets/pull/123');
  process.exit(1);
}

const token = process.env['GITHUB_TOKEN'];
if (!token) {
  console.error('GITHUB_TOKEN is not set.');
  process.exit(1);
}

async function main() {
  const prRef = parsePrRef(prRefArg!);
  const github = createGitHubClient({ token: token! });

  // Default limits deliberately, not raised: the point is to see what real
  // truncation looks like under the limits the MCP adapter will actually ship.
  const result = await getPrDiff(prRef, { github });

  console.log(JSON.stringify(result, null, 2));
  console.log(
    `\nfiles=${result.files.length} totalFiles=${result.totalFiles} truncated=${result.truncated} ` +
      `filesOmitted=${result.truncation.filesOmitted} patchesTruncated=${result.truncation.patchesTruncated} ` +
      `patchesOmitted=${result.truncation.patchesOmitted}`,
  );
}

main().catch((err) => {
  console.error(JSON.stringify(toOperationError(err).toStructured(), null, 2));
  process.exit(1);
});
