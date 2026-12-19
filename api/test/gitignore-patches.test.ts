import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Patch files are the delivery, not the program: he applies one in the
 * Codespaces terminal and it must never be committable. The old list named
 * exactly one file (`api-full.patch`), so the next patch was one `git add`
 * away from landing in the repository.
 */
describe('.gitignore', () => {
  const lines = readFileSync(join(__dirname, '..', '..', '.gitignore'), 'utf8')
    .split('\n')
    .map((line) => line.trim());

  const patterns = lines.filter((line) => line !== '' && !line.startsWith('#'));

  it('ignores every patch and diff file, not one named file', () => {
    expect(patterns).toContain('*.patch');
    expect(patterns).toContain('*.diff');
  });

  it('no longer carries the single-file exception', () => {
    expect(patterns).not.toContain('api-full.patch');
  });
});
