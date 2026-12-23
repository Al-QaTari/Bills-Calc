import type { Sql } from './db';
import { logWorkerError } from './logging';

/**
 * The snapshot generation (sql/049), and what happens when the database has not
 * got it yet.
 *
 * The counter is the answer to "is this cached copy current?", and it lives in the
 * database so that a write cannot commit without moving it. Redis only stores
 * copies keyed by it, which is why a Redis failure is now a miss instead of a stale
 * hit.
 *
 * The migrations are applied by hand in the Neon console, so a Worker can be live
 * before `snapshot_generation` exists. That window must not be an outage: the
 * snapshot is built from the database and nothing is cached, and a write still
 * commits. It must not become an excuse either - only "the structure is absent"
 * (42P01, 42883) is forgiven. A counter that fails to move while the table exists
 * is a real failure, and the write goes with it: a commit without its bump is the
 * stale snapshot this whole mechanism removes.
 */

/** 42P01 = the table is not there yet; 42883 = the function is not there yet. */
function missingSchema(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === '42P01' || code === '42883';
}

/** The counter's value, or the error: the caller decides what a missing table means. */
export async function generationRow(sql: Sql, accountId: string): Promise<string> {
  const rows = await sql.unsafe<{ version: string | null }[]>(
    `select coalesce((select version from snapshot_generation where account_id = $1::uuid), 0)::text as version`,
    [accountId],
  );
  return rows[0]?.version ?? '0';
}

/**
 * Runs one statement that depends on sql/049, and survives the database not having
 * it yet.
 *
 * The catch alone is not enough inside a transaction: Postgres aborts the whole
 * transaction on the first failed statement, so a `catch` in JavaScript cannot save
 * the write that follows - it commits nothing. A savepoint is the only way to try a
 * statement and keep the transaction usable afterwards.
 */
export async function tolerateMissingGeneration<T>(tx: Sql, work: () => Promise<T>): Promise<T | null> {
  await tx.unsafe('savepoint snapshot_generation_guard');
  try {
    const value = await work();
    await tx.unsafe('release savepoint snapshot_generation_guard');
    return value;
  } catch (error) {
    await tx.unsafe('rollback to savepoint snapshot_generation_guard');
    if (!missingSchema(error)) throw error;
    logWorkerError('snapshot_generation_missing');
    return null;
  }
}

/**
 * The account's snapshot generation, from the database.
 *
 * `null` means the cache cannot be trusted for this request: the database has no
 * counter yet, so nothing can be proven current.
 */
export async function readSnapshotGeneration(sql: Sql, accountId: string): Promise<string | null> {
  try {
    return await generationRow(sql, accountId);
  } catch (error) {
    if (!missingSchema(error)) throw error;
    logWorkerError('snapshot_generation_missing');
    return null;
  }
}

/**
 * Retire the cached snapshots of every account a write changed.
 *
 * Every write path calls this, not only the ones that answer with a snapshot:
 * marking a notification read, switching an alert off, ending a device, linking a
 * chat, and the admin's edits to somebody else's account all change what a
 * snapshot would say. An admin editing a customer passes both ids: the customer's
 * body changed, and the admin's own snapshot carries the client list, the states
 * and the live codes.
 *
 * It runs in the caller's transaction, as a plain statement: a rollback takes the
 * bump with it and a commit carries it, so there is no window in which the data
 * moved and the generation did not.
 */
export async function bumpSnapshots(
  tx: Sql,
  ...accountIds: Array<string | null | undefined>
): Promise<void> {
  const ids = [...new Set(accountIds.filter((id): id is string => typeof id === 'string' && id !== ''))];
  for (const id of ids) {
    await tolerateMissingGeneration(tx, () => tx.unsafe(`select snapshot_generation_bump($1::uuid)`, [id]));
  }
}
