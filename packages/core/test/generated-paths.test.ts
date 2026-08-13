import { describe, expect, it } from 'vitest';
import { isGeneratedPath, orderByReviewability } from '../src/util/generated-paths.js';

describe('isGeneratedPath', () => {
  it('flags common vendored and build-output paths', () => {
    for (const filename of [
      'node_modules/lodash/index.js',
      'packages/app/dist/main.js',
      'build/output.css',
      'vendor/bundle/gem.rb',
      'coverage/lcov-report/index.html',
      'public/app.min.js',
      'styles.min.css',
      'package-lock.json',
      'yarn.lock',
      'pnpm-lock.yaml',
      'Cargo.lock',
      'Gemfile.lock',
      'composer.lock',
      'src/schema.generated.ts',
    ]) {
      expect(isGeneratedPath(filename), filename).toBe(true);
    }
  });

  it('does not flag ordinary source paths', () => {
    for (const filename of [
      'src/index.ts',
      'packages/core/src/operations/get-pr-diff/operation.ts',
      'README.md',
      'nodemodules-lookalike/index.js',
      'my-vendor-utils/index.ts',
    ]) {
      expect(isGeneratedPath(filename), filename).toBe(false);
    }
  });
});

describe('orderByReviewability', () => {
  it('moves generated files after non-generated ones, preserving relative order within each group', () => {
    const files = [
      { filename: 'package-lock.json' },
      { filename: 'src/a.ts' },
      { filename: 'node_modules/x/index.js' },
      { filename: 'src/b.ts' },
    ];

    expect(orderByReviewability(files).map((f) => f.filename)).toEqual([
      'src/a.ts',
      'src/b.ts',
      'package-lock.json',
      'node_modules/x/index.js',
    ]);
  });

  it('does not mutate the input array', () => {
    const files = [{ filename: 'dist/x.js' }, { filename: 'src/a.ts' }];
    const original = [...files];

    orderByReviewability(files);

    expect(files).toEqual(original);
  });

  it('is a no-op when nothing is generated', () => {
    const files = [{ filename: 'src/b.ts' }, { filename: 'src/a.ts' }];
    expect(orderByReviewability(files)).toEqual(files);
  });
});
