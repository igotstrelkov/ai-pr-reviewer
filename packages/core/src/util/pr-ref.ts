import { OperationError } from '../errors.js';

/**
 * The UI and CLI accept a pasted PR URL; the eval golden set uses the
 * `owner/repo#123` shorthand (PRD 6.7). Both normalise to the same reference
 * here, in core, so every surface parses identically and the logic is unit
 * testable without a browser.
 */
export interface PrRef {
  owner: string;
  repo: string;
  prNumber: number;
}

// GitHub's own constraints: owners are alphanumeric with single hyphens; repo
// names additionally allow dots and underscores.
const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

const DEFAULT_ALLOWED_HOSTS = ['github.com', 'www.github.com'];

export interface ParsePrRefOptions {
  /** Override for GitHub Enterprise. Fails closed on anything not listed. */
  allowedHosts?: string[];
}

export function isValidOwner(owner: string): boolean {
  return OWNER_PATTERN.test(owner);
}

export function isValidRepo(repo: string): boolean {
  // `.` and `..` would escape the path when interpolated into an API URL.
  if (repo === '.' || repo === '..') return false;
  return REPO_PATTERN.test(repo);
}

function build(owner: string, repo: string, rawNumber: string, input: string): PrRef {
  const prNumber = Number(rawNumber);
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new OperationError('invalid_input', `PR number must be a positive integer: "${input}"`);
  }
  if (!isValidOwner(owner)) {
    throw new OperationError('invalid_input', `Not a valid repository owner: "${owner}"`);
  }
  if (!isValidRepo(repo)) {
    throw new OperationError('invalid_input', `Not a valid repository name: "${repo}"`);
  }
  return { owner, repo, prNumber };
}

/**
 * Accepts:
 *   https://github.com/owner/repo/pull/123        (and /files, #comment, trailing /)
 *   github.com/owner/repo/pull/123
 *   owner/repo#123
 */
export function parsePrRef(input: string, options: ParsePrRefOptions = {}): PrRef {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new OperationError('invalid_input', 'No pull request reference supplied');
  }

  const shorthand = /^([^/\s]+)\/([^#\s]+)#(\d+)$/.exec(trimmed);
  if (shorthand) {
    return build(shorthand[1]!, shorthand[2]!, shorthand[3]!, trimmed);
  }

  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new OperationError('invalid_input', `Could not parse as a pull request reference: "${trimmed}"`);
  }

  const allowedHosts = options.allowedHosts ?? DEFAULT_ALLOWED_HOSTS;
  if (!allowedHosts.includes(url.hostname.toLowerCase())) {
    // Fail closed: an unrecognised host is far more likely to be a mistake or
    // an injected link from PR content than a real target (PRD 8).
    throw new OperationError('invalid_input', `Host is not an allowed GitHub host: "${url.hostname}"`);
  }

  const segments = url.pathname.split('/').filter(Boolean);
  // …/owner/repo/pull/123/(files|commits|…)
  const pullIndex = segments.indexOf('pull');
  if (pullIndex < 2 || segments.length <= pullIndex + 1) {
    throw new OperationError('invalid_input', `URL is not a pull request URL: "${trimmed}"`);
  }

  return build(
    segments[pullIndex - 2]!,
    segments[pullIndex - 1]!,
    segments[pullIndex + 1]!,
    trimmed,
  );
}
