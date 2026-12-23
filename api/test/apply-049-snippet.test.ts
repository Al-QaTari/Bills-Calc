import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PGlite } from './harness';

/**
 * The Neon SQL Editor version of 049.
 *
 * There is no node on the machine that applies migrations and the console is where
 * they are applied, so the file has to work as a paste: no psql, no \i, one
 * transaction, and the ledger row written with it. If it were two steps, a failed
 * migration would be recorded as applied for ever - the exact failure the ledger
 * exists to prevent.
 *
 * The last check is the one that matters most: a database that already recorded a
 * DIFFERENT checksum for 049 must make this file raise, not overwrite the record.
 */
const here = dirname(fileURLToPath(import.meta.url));
const SNIPPET = join(here, '..', 'docs', 'operations', 'apply-049-neon.sql');
const MIGRATION = join(here, '..', 'sql', '049_snapshot_generation.sql');
const live = PGlite ? describe : describe.skip;

function checksumOf(path: string): string {
  return createHash('sha256').update(readFileSync(path, 'utf8'), 'utf8').digest('hex');
}

live('the paste-in-the-editor version of 049', () => {
  it('is one transaction, with no psql-only syntax', () => {
    const text = readFileSync(SNIPPET, 'utf8');
    const lines = text.split('\n').map((line) => line.trim());
    expect(lines.filter((line) => /^begin;$/i.test(line))).toHaveLength(1);
    expect(lines.filter((line) => /^commit;$/i.test(line))).toHaveLength(1);
    expect(text.split('\n').some((line) => line.trim().startsWith('\\'))).toBe(false);
  });

  it('carries the checksum of the migration file it contains', () => {
    const text = readFileSync(SNIPPET, 'utf8');
    const recorded = (text.match(/expected constant text := '([0-9a-f]{64})'/) ?? [])[1];
    expect(recorded).toBe(checksumOf(MIGRATION));
  });

  it('applies the table and records the row in one go', async () => {
    const db = new PGlite!();
    await db.exec(`create table accounts (id uuid primary key);
                   create table schema_migrations (version text primary key, checksum text not null,
                     applied_at timestamptz not null default now());`);
    await db.exec(readFileSync(SNIPPET, 'utf8'));
    const rows = await db.query<{ version: string; checksum: string }>(
      'select version, checksum from schema_migrations',
    );
    expect(rows.rows).toEqual([{ version: '049_snapshot_generation.sql', checksum: checksumOf(MIGRATION) }]);
    const table = await db.query<{ n: number }>(
      `select count(*)::int as n from information_schema.tables where table_name = 'snapshot_generation'`,
    );
    expect(table.rows[0]?.n).toBe(1);
    await db.close();
  });

  it('raises instead of overwriting a different checksum already recorded', async () => {
    const db = new PGlite!();
    await db.exec(`create table accounts (id uuid primary key);
                   create table schema_migrations (version text primary key, checksum text not null,
                     applied_at timestamptz not null default now());
                   insert into schema_migrations (version, checksum)
                   values ('049_snapshot_generation.sql', 'a-different-049-that-already-ran');`);
    const snippet = readFileSync(SNIPPET, 'utf8');
    const parts = snippet.split('do $$');
    const guard = parts[parts.length - 1] ?? '';
    // The guard is the last statement of the file, and this is the sentence the
    // editor shows: it names both checksums rather than overwriting the record.
    await expect(db.exec(`do $$${guard}`)).rejects.toThrow(/different checksum/);
    const rows = await db.query<{ checksum: string }>(
      `select checksum from schema_migrations where version = '049_snapshot_generation.sql'`,
    );
    expect(rows.rows[0]?.checksum).toBe('a-different-049-that-already-ran');
    await db.close();
  });
});
