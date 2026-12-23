import { describe, expect, it } from 'vitest';
import { PGlite, type PGliteLike } from './harness';
import { applyMigrations, checksum, missingNumbers, planMigrations, versionNumber } from '../src/migrations';
import type { Sql } from '../src/db';

/**
 * The migration ledger.
 *
 * The report's item was "manual migrations with no record, and a gap at 007". The
 * files are still plain SQL a person runs, but now a run records itself: one row
 * per file with the SHA-256 of the bytes that ran. Three rules, each tested here
 * against a real Postgres engine: never re-run, refuse a changed file, report a gap.
 */
const live = PGlite ? describe : describe.skip;

/** A postgres.js-shaped client over PGlite. */
function shim(db: PGliteLike): Sql {
  const run = async (text: string, values: unknown[] = []): Promise<unknown> =>
    (await db.query(text, values)).rows;
  const tag = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    let text = strings[0] ?? '';
    values.forEach((_value, index) => {
      text += `$${index + 1}${strings[index + 1] ?? ''}`;
    });
    return run(text, values);
  }) as unknown as Sql;
  const mutable = tag as unknown as Record<string, unknown>;
  mutable.unsafe = (text: string, values: unknown[] = []) => run(text, values);
  mutable.begin = (fn: (tx: Sql) => Promise<unknown>) =>
    db.transaction((tx: unknown) => {
      const inner = shim(tx as PGliteLike);
      return fn(inner);
    });
  return tag;
}

const FILES = [
  { version: '001_first.sql', sql: 'create table if not exists one (id int primary key);' },
  { version: '002_second.sql', sql: 'create table if not exists two (id int primary key);' },
  { version: '004_fourth.sql', sql: 'create table if not exists four (id int primary key);' },
];

async function fresh(): Promise<PGliteLike> {
  if (!PGlite) throw new Error('pglite is not installed');
  return new PGlite();
}

async function ledger(db: PGliteLike): Promise<string[]> {
  const rows = await db.query<{ version: string }>('select version from schema_migrations order by version');
  return rows.rows.map((row) => row.version);
}

describe('the rules of the ledger', () => {
  it('numbers, checksums and gaps', () => {
    expect(versionNumber('024_bill_idempotency.sql')).toBe('024');
    expect(versionNumber('README.md')).toBeNull();
    expect(missingNumbers(['001_a.sql', '002_b.sql', '004_c.sql'])).toEqual(['003']);
    expect(missingNumbers(['001_a.sql', '002_b.sql'])).toEqual([]);
    expect(checksum('select 1')).toBe(checksum('select 1'));
    expect(checksum('select 1')).not.toBe(checksum('select 1 '));
  });
});

live('applying, re-applying, and refusing a changed file', () => {
  it('applies each file once and records it', async () => {
    const db = await fresh();
    const sql = shim(db);

    const first = await applyMigrations(sql, FILES);
    expect(first.applied).toEqual(['001_first.sql', '002_second.sql', '004_fourth.sql']);
    expect((await ledger(db)).sort()).toEqual(['001_first.sql', '002_second.sql', '004_fourth.sql']);
    // The gap is reported, not hidden.
    expect(first.plan.missing).toEqual(['003']);

    // Nothing runs twice.
    const second = await applyMigrations(sql, FILES);
    expect(second.applied).toEqual([]);
    expect(second.plan.already).toHaveLength(3);
    await db.close();
  });

  it('refuses the whole run when a recorded file has changed', async () => {
    const db = await fresh();
    const sql = shim(db);
    await applyMigrations(sql, FILES);

    const edited = FILES.map((file) =>
      file.version === '002_second.sql' ? { ...file, sql: `${file.sql}\n-- edited` } : file,
    );
    await expect(applyMigrations(sql, edited)).rejects.toThrow(/changed after they were applied: 002_second\.sql/);

    // And nothing new was applied on the way to the refusal.
    const withExtra = [...edited, { version: '005_fifth.sql', sql: 'create table if not exists five (id int);' }];
    const plan = await planMigrations(sql, withExtra);
    expect(plan.pending.map((file) => file.version)).toEqual(['005_fifth.sql']);
    await db.close();
  });

  it('a failed file leaves neither its objects nor its ledger row', async () => {
    const db = await fresh();
    const sql = shim(db);
    const broken = [
      { version: '001_ok.sql', sql: 'create table if not exists ok (id int);' },
      { version: '002_broken.sql', sql: 'create table if not exists ok (id int); select * from nothing_here;' },
    ];
    await expect(applyMigrations(sql, broken)).rejects.toThrow();
    expect(await ledger(db)).toEqual(['001_ok.sql']);
    await db.close();
  });

  // The database built before the ledger existed - Neon. Its schema is there and its
  // rows for the early files are not, so a replay would start at 000 and stop at 017.
  it('refuses a schema whose ledger does not start at the first file', async () => {
    const db = await fresh();
    const sql = shim(db);
    await db.exec('create table accounts (id uuid primary key);');

    await expect(applyMigrations(sql, FILES)).rejects.toThrow(/no record of which files ran/);
    // Nothing moved: not the ledger, and not the files.
    expect(await ledger(db)).toEqual([]);
    const one = await db.query("select to_regclass('public.one') as t");
    expect(one.rows[0]).toEqual({ t: null });
    await db.close();
  });

  it('refuses a ledger that skips a file an earlier one ran past', async () => {
    const db = await fresh();
    const sql = shim(db);
    await applyMigrations(sql, FILES);
    await db.exec('create table accounts (id uuid primary key);');
    await db.exec("delete from schema_migrations where version = '001_first.sql'");

    await expect(applyMigrations(sql, FILES)).rejects.toThrow(/not a prefix/);
    expect(await ledger(db)).toEqual(['002_second.sql', '004_fourth.sql']);
    await db.close();
  });

  it('a cold database still installs from the first file', async () => {
    const db = await fresh();
    const sql = shim(db);
    const cold = [{ version: '000_baseline.sql', sql: 'create table if not exists accounts (id int primary key);' }, ...FILES];
    const run = await applyMigrations(sql, cold);
    expect(run.applied).toHaveLength(4);
    expect((await ledger(db)).sort()).toEqual([
      '000_baseline.sql',
      '001_first.sql',
      '002_second.sql',
      '004_fourth.sql',
    ]);
    await db.close();
  });
});
