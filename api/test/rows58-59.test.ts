import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Row 58: `Number(null)` is 0 and `Number.isInteger(0)` is true, so a delete with
 * no version passed the guard and answered 409 «somebody else changed it».
 * Row 59: mapDatabaseError was called twice per failed request.
 */
describe('row 58: a delete with no version is a bad request', () => {
  const source = readFileSync(
    join(process.cwd(), 'src', 'handlers', 'ledger.ts'),
    'utf8',
  );

  it('reads the raw parameter before trusting Number()', () => {
    expect(source).toContain('const rawVersion = url.searchParams.get(\'version\');');
    expect(source).toContain('rawVersion === null');
    expect(source).toContain('version < 1');
  });
});

describe('row 59: the database error is mapped once', () => {
  const source = readFileSync(join(process.cwd(), 'src', 'index.ts'), 'utf8');

  it('calls mapDatabaseError exactly once', () => {
    const calls = source.match(/mapDatabaseError\(/g) ?? [];
    // Exactly one call site (the import has no parentheses).
    expect(calls.length).toBe(1);
    expect(source).toContain('const mapped = error instanceof ApiError ? null : mapDatabaseError(error);');
    expect(source).not.toContain('mapDatabaseError(error)!');
  });
});
