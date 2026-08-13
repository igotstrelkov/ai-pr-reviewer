import * as z from 'zod/v4';
import type { OperationContext } from '../../context.js';
import { OperationError } from '../../errors.js';
import { byteLength, truncateText, truncationNotice } from '../../util/truncate.js';
import {
  DEFAULT_FILE_LIMITS,
  getFileContentsInputSchema,
  type FileLimits,
  type GetFileContentsOutput,
} from './schema.js';

/** Shape of the GitHub REST "Get repository content" response we consume. */
interface ContentsPayload {
  type: string;
  encoding?: string;
  size: number;
  content?: string;
}

// Git's own binary-detection heuristic: a NUL byte in a leading slice of the
// file is a reliable enough signal without decoding the whole thing twice.
const BINARY_SCAN_BYTES = 8000;

function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

/**
 * Portable base64 -> bytes. Deliberately not `Buffer` — core has no
 * Node-specific dependency today (only web-standard TextEncoder/TextDecoder
 * elsewhere in this package) and this keeps it that way. `atob` performs a
 * "forgiving" decode per the WHATWG spec, so the embedded newlines GitHub
 * wraps base64 content in do not need stripping first.
 */
function decodeBase64(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function looksBinary(bytes: Uint8Array): boolean {
  const scanLength = Math.min(bytes.length, BINARY_SCAN_BYTES);
  for (let i = 0; i < scanLength; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * Read a slice of a file at a pinned commit, bounded by a byte budget.
 *
 * This exists so the agent can recover what `get_pr_diff`'s context budget
 * cut (`patchTruncated` / `patchOmitted` / `truncated`), and so it can read a
 * caller, interface, or test the diff never touched before judging whether a
 * change is safe. `ref` is required precisely so that recovery reads the
 * commit the diff described, not whatever a branch has moved to since.
 */
export async function getFileContents(
  rawInput: unknown,
  ctx: OperationContext,
  limits: FileLimits = DEFAULT_FILE_LIMITS,
): Promise<GetFileContentsOutput> {
  const parsed = getFileContentsInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new OperationError('invalid_input', 'Invalid arguments for get_file_contents', {
      details: { issues: z.treeifyError(parsed.error) },
    });
  }
  const { owner, repo, path, ref, startLine: rawStart, endLine: rawEnd } = parsed.data;

  // Checked before clamping: a caller-given range with end < start is a real
  // mistake, not an out-of-bounds request clamping should quietly absorb.
  if (rawStart !== undefined && rawEnd !== undefined && rawEnd < rawStart) {
    throw new OperationError('invalid_input', `endLine (${rawEnd}) must be >= startLine (${rawStart})`);
  }

  const { data } = await ctx.github.request<ContentsPayload | ContentsPayload[]>({
    path: `/repos/${owner}/${repo}/contents/${encodePath(path)}`,
    searchParams: { ref },
  });

  if (Array.isArray(data)) {
    throw new OperationError('invalid_input', `"${path}" is a directory, not a file`);
  }
  if (data.type !== 'file') {
    throw new OperationError('invalid_input', `"${path}" is a ${data.type}, not a regular file`);
  }

  // GitHub's Contents API only returns inline content for files up to ~1 MB.
  // Between 1 MB and 100 MB it still answers 200, but with `content: ""` and
  // `encoding: "none"` under the default JSON media type (the `.raw` media
  // type would work, but this client has no per-call Accept override); past
  // 100 MB the endpoint is unsupported outright. Either way there is nothing
  // here to slice, so this is a clean structured failure, not a crash.
  if (data.encoding !== 'base64' || data.content === undefined) {
    throw new OperationError(
      'invalid_input',
      `"${path}" is too large for get_file_contents to read (${data.size} bytes). ` +
        'GitHub only returns inline file content up to about 1 MB via this API.',
      { details: { sizeBytes: data.size }, retryable: false },
    );
  }

  const bytes = decodeBase64(data.content);
  if (looksBinary(bytes)) {
    return { path, ref, startLine: 0, endLine: 0, totalLines: 0, truncated: false, isBinary: true };
  }

  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  const trailingNewline = text.endsWith('\n');
  const allLines = text.split('\n');
  const totalLines = trailingNewline ? allLines.length - 1 : allLines.length;

  if (totalLines === 0) {
    return { path, ref, content: '', startLine: 0, endLine: 0, totalLines: 0, truncated: false, isBinary: false };
  }

  const startLine = clamp(rawStart ?? 1, 1, totalLines);
  const endLine = clamp(rawEnd ?? totalLines, startLine, totalLines);

  const slice = allLines.slice(startLine - 1, endLine).join('\n');
  const result = truncateText(slice, limits.maxContentBytes);
  const shownBytes = byteLength(result.text);
  const content = result.truncated ? result.text + truncationNotice(shownBytes, result.originalBytes) : result.text;

  return { path, ref, content, startLine, endLine, totalLines, truncated: result.truncated, isBinary: false };
}
