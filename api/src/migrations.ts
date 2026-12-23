import { createHash } from 'node:crypto';
import type { Sql } from './db';

/**
 * The migration ledger.
 *
 * Until now `api/sql/` was a pile of files a person applied by hand in the Neon
 * console. Nothing recorded which of them had run, so a schema mismatch showed up
 * as a 500 in the app (or as a silent no-op, which is worse), and there was no way
 * to answer "is this database at 023 or at 019?" without reading every table.
 *
 * This module keeps one row per applied file: its name, when it ran, and the
 * SHA-256 of the bytes that ran. Three rules follow, and they are the whole point:
 *
 *   1. A file that has already run is never run again.
 *   2. A file that has already run and has since changed is refused loudly. The
 *      alternative - applying a different version of 023 to a database that ran
 *      the old 023 - is a schema nobody can reason about.
 *   3. A gap in the numbering is reported, not hidden. 007 was skipped when the
 *      sequence was written; that is a fact about the repository, and the runner
 *      says it out loud instead of quietly applying 008 after 006.
 *
 * The functions here take the file list as an argument, so the rules can be tested
 * against a real Postgres engine without touching a filesystem. The CLI in
 * scripts/migrate.mjs is the part that reads sql/ and connects.
 */

export interface MigrationFile {
  /** The file's name, e.g. `024_bill_idempotency.sql`. The ledger key. */
  version: string;
  sql: string;
}

export interface MigrationPlan {
  /** Files whose version is not in the ledger, in order: these will run. */
  pending: MigrationFile[];
  /** Files already recorded with the same checksum: nothing to do. */
  already: string[];
  /** Files recorded under a different checksum: refused, never applied. */
  changed: { version: string; recorded: string; current: string }[];
  /** Numbers missing from the sequence, as three-digit strings. */
  missing: string[];
}

export const LEDGER_TABLE = 'schema_migrations';

/** The bytes as they will be recorded, so a whitespace change is a change. */
export function checksum(sql: string): string {
  return createHash('sha256').update(sql, 'utf8').digest('hex');
}

/** `024_bill_idempotency.sql` -> `024`. Anything else keeps its whole name. */
export function versionNumber(version: string): string | null {
  const match = /^(\d{3})_/.exec(version);
  return match ? (match[1] as string) : null;
}

/**
 * The gaps in a sequence of numbers, as three-digit strings.
 *
 * Only a real gap counts: the run stops at the highest number present, so a
 * sequence that simply has not grown yet is not "missing" anything.
 */
export function missingNumbers(versions: string[]): string[] {
  const numbers = versions
    .map(versionNumber)
    .filter((value): value is string => value !== null)
    .map(Number)
    .sort((a, b) => a - b);
  if (numbers.length === 0) return [];
  const present = new Set(numbers);
  const missing: string[] = [];
  for (let n = numbers[0] as number; n <= (numbers[numbers.length - 1] as number); n += 1) {
    if (!present.has(n)) missing.push(String(n).padStart(3, '0'));
  }
  return missing;
}

export async function ensureLedger(sql: Sql): Promise<void> {
  await sql.unsafe(
    `create table if not exists ${LEDGER_TABLE} (
       version    text primary key,
       checksum   text not null,
       applied_at timestamptz not null default now()
     )`,
  );
}

/**
 * The one database the runner must not replay: a schema that is already there and a
 * ledger that does not begin at the first file.
 *
 * That is a database built before this ledger existed - Neon is exactly it. 000-047
 * were applied by hand in the console, so their rows are missing and only the last
 * few files have one. Replaying from 000 is not the harmless no-op the ledger
 * assumes: 017 fails with 42P13 because 025 renamed its parameter, and on the way
 * there 005 - which 010 supersedes - puts the max(id) bill-id function back, so two
 * accounts allocate the same bill number. A run stops here instead, before anything
 * moves, and says why.
 *
 * A cold database is not this case: it has no accounts table, and the replay is the
 * only way to build it. Neither is a database whose ledger is a clean prefix and
 * whose only pending files are the new ones at the end - that is the ordinary case
 * of adding a migration.
 */
export async function refuseUnledgeredSchema(
  sql: Sql,
  files: MigrationFile[],
  plan: MigrationPlan,
): Promise<void> {
  if (files.length === 0) return;
  const [state] = await sql.unsafe<{ schema: boolean; recorded: number }[]>(
    `select to_regclass('public.accounts') is not null as schema,
            (select count(*) from ${LEDGER_TABLE})::int as recorded`,
  );
  if (!state?.schema) return;

  const pending = new Set(plan.pending.map((file) => file.version));
  const firstPending = files.findIndex((file) => pending.has(file.version));
  if (firstPending === -1) return; // nothing to replay

  const first = files[firstPending] as MigrationFile;
  if (state.recorded === 0) {
    throw new Error(
      `this database has a schema but no record of which files ran: ${LEDGER_TABLE} is empty. ` +
        `Replaying from ${first.version} would stop at 017 (42P13) and would run 005, which 010 ` +
        'supersedes. Record the files that already ran, or rebuild the database; do not replay.',
    );
  }

  const recordedAfter = files.slice(firstPending).find((file) => !pending.has(file.version));
  if (recordedAfter) {
    throw new Error(
      `this database's ledger is not a prefix of api/sql: ${recordedAfter.version} is recorded but ` +
        `${first.version} is not, so the files before it ran without a row. Replaying ${first.version} ` +
        'would stop at 017 (42P13) and would run 005, which 010 supersedes. Record the files that ' +
        'already ran, or rebuild the database; do not replay.',
    );
  }
}

/** What would happen, without doing it. */
export async function planMigrations(sql: Sql, files: MigrationFile[]): Promise<MigrationPlan> {
  await ensureLedger(sql);
  const rows = await sql.unsafe<{ version: string; checksum: string }[]>(
    `select version, checksum from ${LEDGER_TABLE}`,
  );
  const recorded = new Map(rows.map((row) => [row.version, row.checksum]));

  const plan: MigrationPlan = { pending: [], already: [], changed: [], missing: missingNumbers(files.map((f) => f.version)) };
  for (const file of files) {
    const seen = recorded.get(file.version);
    if (seen === undefined) {
      plan.pending.push(file);
    } else if (seen === checksum(file.sql)) {
      plan.already.push(file.version);
    } else {
      plan.changed.push({ version: file.version, recorded: seen, current: checksum(file.sql) });
    }
  }
  return plan;
}

/**
 * Apply what is pending, in order, and record each file in the same transaction as
 * its own statements: a file either lands with its ledger row or not at all.
 *
 * Nothing is applied when any recorded file has changed - the whole run refuses
 * before it starts, because a half-applied sequence on top of a changed one is
 * exactly the state nobody can reconstruct.
 */
export async function applyMigrations(
  sql: Sql,
  files: MigrationFile[],
): Promise<{ applied: string[]; plan: MigrationPlan }> {
  const plan = await planMigrations(sql, files);
  await refuseUnledgeredSchema(sql, files, plan);
  if (plan.changed.length > 0) {
    const list = plan.changed.map((item) => item.version).join(', ');
    throw new Error(
      `migration files changed after they were applied: ${list}. ` +
        'Refusing to apply anything. Restore the original file, or add a new migration for the change.',
    );
  }

  const applied: string[] = [];
  for (const file of plan.pending) {
    await sql.begin(async (tx) => {
      await (tx as unknown as Sql).unsafe(file.sql);
      await (tx as unknown as Sql).unsafe(
        `insert into ${LEDGER_TABLE} (version, checksum) values ($1, $2)`,
        [file.version, checksum(file.sql)],
      );
    });
    applied.push(file.version);
  }
  return { applied, plan };
}
