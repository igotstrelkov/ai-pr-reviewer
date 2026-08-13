import * as z from 'zod/v4';
import type { OperationContext } from '../../context.js';
import { OperationError } from '../../errors.js';
import { parseNextLink } from '../../github/client.js';
import { byteLength, truncateText, truncationNotice } from '../../util/truncate.js';
import { isGeneratedPath, orderByReviewability } from '../../util/generated-paths.js';
import {
  DEFAULT_DIFF_LIMITS,
  getPrDiffInputSchema,
  type ChangedFile,
  type DiffLimits,
  type GetPrDiffOutput,
} from './schema.js';

/** Shape of the GitHub REST responses we actually consume. */
interface PullRequestPayload {
  title: string;
  changed_files: number;
  base: { ref: string };
  head: { ref: string; sha: string };
}

interface PullRequestFilePayload {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
  previous_filename?: string;
}

const KNOWN_STATUSES = new Set([
  'added',
  'removed',
  'modified',
  'renamed',
  'copied',
  'changed',
  'unchanged',
]);

const PER_PAGE = 100;

function normaliseStatus(status: string): ChangedFile['status'] {
  // GitHub has added status values before; an unknown one should degrade to a
  // sensible default rather than fail schema validation and kill the run.
  return KNOWN_STATUSES.has(status) ? (status as ChangedFile['status']) : 'changed';
}

/**
 * Fetch a pull request's diff, bounded by an explicit budget.
 *
 * The budget is the must-have context-window guardrail from PRD 6.3. When it
 * binds, the operation degrades in a specific order chosen so the model always
 * knows the *shape* of the change even when it cannot see all of it:
 *
 *   1. Oversized individual patches are truncated (head kept, marker appended).
 *   2. Once the total patch budget is spent, remaining files keep their
 *      metadata but lose their patch entirely (`patchOmitted`).
 *   3. Beyond `maxFiles`, files are dropped and counted in `truncation`.
 *
 * Every degradation is reported in the output, so the agent can decide to pull
 * a specific file with `get_file_contents` rather than silently reviewing a
 * partial diff as if it were whole.
 */
export async function getPrDiff(
  rawInput: unknown,
  ctx: OperationContext,
  limits: DiffLimits = DEFAULT_DIFF_LIMITS,
): Promise<GetPrDiffOutput> {
  const parsed = getPrDiffInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new OperationError('invalid_input', 'Invalid arguments for get_pr_diff', {
      details: { issues: z.treeifyError(parsed.error) },
    });
  }
  const { owner, repo, prNumber } = parsed.data;
  const base = `/repos/${owner}/${repo}/pulls/${prNumber}`;

  const { data: pr } = await ctx.github.request<PullRequestPayload>({ path: base });

  const rawFiles = await fetchAllFiles(ctx, base, limits.maxFiles);
  const filesOmitted = Math.max(0, (pr.changed_files ?? rawFiles.length) - rawFiles.length);

  let spentBytes = 0;
  let patchesTruncated = 0;
  let patchesOmitted = 0;

  // Within the files already fetched, spend the patch budget on real source
  // changes before vendored/generated ones — the ordering shifts what gets
  // truncated, not what gets fetched (no extra pages, no extra API calls).
  const files: ChangedFile[] = orderByReviewability(rawFiles).map((file) => {
    const entry: ChangedFile = {
      filename: file.filename,
      status: normaliseStatus(file.status),
      additions: file.additions ?? 0,
      deletions: file.deletions ?? 0,
      patchTruncated: false,
      patchOmitted: false,
      generated: isGeneratedPath(file.filename),
      ...(file.previous_filename ? { previousFilename: file.previous_filename } : {}),
    };

    // Binary files have no patch at all; that is not an omission we caused.
    if (file.patch === undefined) return entry;

    const remaining = limits.maxTotalPatchBytes - spentBytes;
    if (remaining <= 0) {
      entry.patchOmitted = true;
      patchesOmitted += 1;
      return entry;
    }

    const budget = Math.min(limits.maxPatchBytesPerFile, remaining);
    const result = truncateText(file.patch, budget);
    const shownBytes = byteLength(result.text);

    entry.patch = result.truncated
      ? result.text + truncationNotice(shownBytes, result.originalBytes)
      : result.text;
    entry.patchTruncated = result.truncated;
    if (result.truncated) patchesTruncated += 1;
    spentBytes += shownBytes;

    return entry;
  });

  const truncated = filesOmitted > 0 || patchesTruncated > 0 || patchesOmitted > 0;

  return {
    owner,
    repo,
    prNumber,
    title: pr.title,
    baseRef: pr.base.ref,
    headRef: pr.head.ref,
    headSha: pr.head.sha,
    files,
    totalFiles: pr.changed_files ?? rawFiles.length,
    truncated,
    truncation: {
      filesOmitted,
      patchesTruncated,
      patchesOmitted,
      ...(truncated
        ? {
            reason: `Diff exceeded the configured budget (max ${limits.maxFiles} files, ${limits.maxTotalPatchBytes} total patch bytes). Use get_file_contents at headSha for anything omitted.`,
          }
        : {}),
    },
  };
}

/** Follow `Link: rel="next"` until we run out of pages or hit the file cap. */
async function fetchAllFiles(
  ctx: OperationContext,
  base: string,
  maxFiles: number,
): Promise<PullRequestFilePayload[]> {
  const collected: PullRequestFilePayload[] = [];
  let path: string | undefined = `${base}/files`;
  let searchParams: Record<string, number> | undefined = { per_page: PER_PAGE };

  while (path && collected.length < maxFiles) {
    ctx.signal?.throwIfAborted();

    const page: { data: PullRequestFilePayload[]; link: string | undefined } =
      await ctx.github.request<PullRequestFilePayload[]>({ path, searchParams });

    if (!Array.isArray(page.data)) {
      throw new OperationError('upstream_error', 'GitHub returned an unexpected file list');
    }
    collected.push(...page.data);

    // Subsequent pages come from the Link header, which already carries its
    // own query string — do not re-apply searchParams.
    path = parseNextLink(page.link);
    searchParams = undefined;
  }

  return collected.slice(0, maxFiles);
}
