/**
 * Heuristic classification of vendored/build output paths, so a reviewer
 * (human or model) can be told "this changed but isn't worth reading line by
 * line" rather than spending attention — or patch budget — on it.
 */
const GENERATED_PATH_PATTERNS: RegExp[] = [
  /(^|\/)node_modules\//,
  /(^|\/)dist\//,
  /(^|\/)build\//,
  /(^|\/)vendor\//,
  /(^|\/)coverage\//,
  /\.min\.(js|css)$/,
  /(^|\/)package-lock\.json$/,
  /(^|\/)yarn\.lock$/,
  /(^|\/)pnpm-lock\.yaml$/,
  /(^|\/)Cargo\.lock$/,
  /(^|\/)Gemfile\.lock$/,
  /(^|\/)composer\.lock$/,
  /\.generated\.[^/]+$/,
];

export function isGeneratedPath(filename: string): boolean {
  return GENERATED_PATH_PATTERNS.some((pattern) => pattern.test(filename));
}

/**
 * Stable-sorts non-generated files ahead of generated ones. Relies on
 * `Array.prototype.sort`'s spec-guaranteed stability (ES2019+) to leave
 * files within the same class in their original relative order.
 */
export function orderByReviewability<T extends { filename: string }>(files: readonly T[]): T[] {
  return [...files].sort((a, b) => Number(isGeneratedPath(a.filename)) - Number(isGeneratedPath(b.filename)));
}
