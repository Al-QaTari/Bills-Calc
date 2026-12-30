import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PGlite, migrated } from './harness';

/**
 * The Neon SQL Editor versions of 050 to 055.
 *
 * Production is a database where the files were written, the objects were created
 * by pasting, and the ledger was never told: 49 rows for 55 files, with `sale_fee`
 * and the notification writer live in the schema. That state is the reason these
 * files exist, and it is also the state they have to survive - so the test does not
 * apply them to an empty ledger on an empty schema. It takes a fully migrated
 * database, deletes the six rows, and runs the six pastes on top of objects that are
 * already there. Every statement in them is `if not exists` / `create or replace` /
 * `drop constraint if exists`, and this is what proves it.
 *
 * The last two checks are the ones that matter when a person is holding the paste:
 * a second paste changes nothing, and a database that already recorded a DIFFERENT
 * checksum for one of these makes the file raise instead of overwriting the record.
 */
const here = dirname(fileURLToPath(import.meta.url));
const OPS = join(here, '..', 'docs', 'operations');
const SQL = join(here, '..', 'sql');

const FILES = [
  ['050', '050_admin_client_stats_live_bills.sql'],
  ['051', '051_delete_trashed_bill.sql'],
  ['052', '052_notification_writers.sql'],
  ['053', '053_sale_commission.sql'],
  ['054', '054_grant_periods.sql'],
  ['055', '055_security_definer_grants.sql'],
] as const;

const snippetPath = (num: string): string => join(OPS, `apply-${num}-neon.sql`);
const checksumOf = (path: string): string =>
  createHash('sha256').update(readFileSync(path, 'utf8'), 'utf8').digest('hex');

const live = PGlite ? describe : describe.skip;

/**
 * The harness builds the schema from api/sql without the ledger: the runner is not
 * what it is testing. The real database has the table, so the test creates it here
 * first - and every paste file creates it again with `if not exists`, which is the
 * other thing this proves.
 */
async function ensureLedger(db: { exec(sql: string): Promise<unknown> }): Promise<void> {
  await db.exec(`create table if not exists schema_migrations (
    version    text primary key,
    checksum   text not null,
    applied_at timestamptz not null default now()
  )`);
}

live('the paste-in-the-editor versions of 050 to 055', () => {
  it('every one is one transaction, with no psql-only syntax', () => {
    for (const [num] of FILES) {
      const text = readFileSync(snippetPath(num), 'utf8');
      const lines = text.split('\n').map((line) => line.trim());
      expect(lines.filter((line) => /^begin;$/i.test(line)), num).toHaveLength(1);
      expect(lines.filter((line) => /^commit;$/i.test(line)), num).toHaveLength(1);
      expect(text.split('\n').some((line) => line.trim().startsWith('\\')), num).toBe(false);
    }
  });

  it('each carries the checksum of the migration file it contains', () => {
    for (const [num, name] of FILES) {
      const text = readFileSync(snippetPath(num), 'utf8');
      const recorded = (text.match(/expected constant text := '([0-9a-f]{64})'/) ?? [])[1];
      expect(recorded, num).toBe(checksumOf(join(SQL, name)));
    }
  });

  it('applies on top of the objects it creates, and records the six rows', async () => {
    const db = await migrated();
    await ensureLedger(db);
    const versions = FILES.map(([, name]) => name);
    await db.query(`delete from schema_migrations where version = any($1::text[])`, [versions]);

    for (const [num] of FILES) {
      const sql = readFileSync(snippetPath(num), 'utf8');
      await expect(db.exec(sql), num).resolves.toBeDefined();
    }

    const rows = await db.query<{ version: string; checksum: string }>(
      `select version, checksum from schema_migrations where version = any($1::text[]) order by version`,
      [versions],
    );
    expect(rows.rows.map((row) => row.version)).toEqual(versions);
    for (const [num, name] of FILES) {
      const row = rows.rows.find((candidate) => candidate.version === name);
      expect(row?.checksum, num).toBe(checksumOf(join(SQL, name)));
    }
  });

  it('a second paste changes nothing', async () => {
    const db = await migrated();
    await ensureLedger(db);
    const versions = FILES.map(([, name]) => name);
    await db.query(`delete from schema_migrations where version = any($1::text[])`, [versions]);

    for (const [num] of FILES) await db.exec(readFileSync(snippetPath(num), 'utf8'));
    for (const [num] of FILES) {
      await expect(db.exec(readFileSync(snippetPath(num), 'utf8')), num).resolves.toBeDefined();
    }

    const count = await db.query<{ n: number }>(
      `select count(*)::int as n from schema_migrations where version = any($1::text[])`,
      [versions],
    );
    expect(count.rows[0]?.n).toBe(FILES.length);

    // The objects are still the objects: one column, one function, one constraint.
    const objects = await db.query<{ sale_fee: number; dedupe_key: number; delete_trashed: number; write_notification: number }>(
      `select
         (select count(*)::int from information_schema.columns
           where table_name = 'tbill_purchases' and column_name = 'sale_fee') as sale_fee,
         (select count(*)::int from information_schema.columns
           where table_name = 'notifications' and column_name = 'dedupe_key') as dedupe_key,
         (select count(*)::int from pg_proc where proname = 'delete_trashed_bill') as delete_trashed,
         (select count(*)::int from pg_proc where proname = 'write_notification') as write_notification`,
    );
    // Two writers since 065: the five-argument one 052 created, and the
    // six-argument one that takes the event's own date. Pasting 050-055 again must
    // not add a third.
    expect(objects.rows[0]).toEqual({ sale_fee: 1, dedupe_key: 1, delete_trashed: 1, write_notification: 2 });
  });

  it('raises instead of overwriting a different checksum already recorded', async () => {
    const db = await migrated();
    await ensureLedger(db);
    const name = '050_admin_client_stats_live_bills.sql';
    await db.query(`delete from schema_migrations where version = $1`, [name]);
    await db.query(`insert into schema_migrations (version, checksum) values ($1, $2)`, [
      name,
      'a-different-050-that-already-ran',
    ]);

    const snippet = readFileSync(snippetPath('050'), 'utf8');
    const parts = snippet.split('do $$');
    const guard = parts[parts.length - 1] ?? '';
    await expect(db.exec(`do $$${guard}`)).rejects.toThrow(/different checksum/);

    const rows = await db.query<{ checksum: string }>(
      `select checksum from schema_migrations where version = $1`,
      [name],
    );
    expect(rows.rows[0]?.checksum).toBe('a-different-050-that-already-ran');
  });

  it('every apply file has a migration file beside it', () => {
    for (const [num, name] of FILES) {
      expect(existsSync(snippetPath(num)), num).toBe(true);
      expect(existsSync(join(SQL, name)), num).toBe(true);
    }
  });
});
