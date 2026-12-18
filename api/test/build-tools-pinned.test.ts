import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Item 9: the build tools are pinned, and Dependabot is what moves them.
 *
 * A caret on a dev dependency means a build can change without a commit: the same
 * source, a different compiler or bundler. The lockfile already pins what installs,
 * but the manifest said "^7.0.2" and a fresh install on a machine without the lock,
 * or a Dependabot bump read by hand, is where that turns into a surprise.
 *
 * This test is the guard: a dev dependency that is not an exact version fails here,
 * with the instruction to pin it and let Dependabot raise the pull request.
 */
const here = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')) as {
  devDependencies?: Record<string, string>;
};

describe('the build tools', () => {
  it('are pinned to exact versions, not ranges', () => {
    const loose = Object.entries(pkg.devDependencies ?? {}).filter(
      ([, version]) => !/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(version),
    );
    expect(loose, `pin these exactly: ${loose.map(([name]) => name).join(', ')}`).toEqual([]);
  });

  it('include the compiler, the runner and the deploy tool', () => {
    for (const name of ['typescript', 'vitest', 'wrangler']) {
      expect(pkg.devDependencies?.[name], `${name} must be a dev dependency`).toBeDefined();
    }
  });
});
