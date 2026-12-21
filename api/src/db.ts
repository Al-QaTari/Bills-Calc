import postgres from 'postgres';
import { ApiError } from './errors';
import type { Env } from './env';

export type Sql = ReturnType<typeof postgres>;

/**
 * One client per request, not one per isolate.
 *
 * The first version cached a client in a module variable. That is what broke on
 * the first request after Neon suspended: the isolate was still alive, the
 * pooled socket underneath it was not, and the query wrote into a dead
 * connection. Hyperdrive is the pool here; a client that outlives a request only
 * keeps a socket alive to go stale.
 */
export function createDb(env: Env): Sql {
  const connectionString = env.DB?.connectionString;
  if (!connectionString) {
    throw new ApiError(503, 'db_not_configured', 'قاعدة البيانات غير مربوطة بعد.');
  }
  return postgres(connectionString, {
    max: 1,
    connect_timeout: 10,
    idle_timeout: 20,
    prepare: false,
    fetch_types: false,
  });
}

/** Connection-level failures: the socket, not the query. */
const CONNECTION_CODES = new Set([
  'CONNECTION_CLOSED',
  'CONNECTION_ENDED',
  'CONNECTION_DESTROYED',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  '57P01', // admin shutdown
  '57P02', // crash shutdown
  '57P03', // cannot connect now (starting up)
]);

const CONNECTION_MESSAGE =
  /CONNECTION_CLOSED|CONNECTION_ENDED|Connection terminated|connection closed|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|write CONNECTION|read CONNECTION/i;

/**
 * A deliberate, narrow test. A syntax error, a unique violation or a bad cast is
 * a bug or a real conflict and must surface as itself, never as a retry.
 */
export function isConnectionError(error: unknown): boolean {
  const candidate = error as { code?: unknown; message?: unknown } | null;
  if (candidate && typeof candidate.code === 'string' && CONNECTION_CODES.has(candidate.code)) {
    return true;
  }
  const message = String(candidate?.message ?? '');
  return CONNECTION_MESSAGE.test(message);
}

export interface TransactionOptions {
  /**
   * True only for work that is safe to run twice: reads, and writes that set the
   * same value again. A write that may already have committed must leave this
   * false, because a replay could insert twice.
   */
  retry?: boolean;
}

/**
 * Work that must wait for the COMMIT.
 *
 * A snapshot cache entry is a statement about what the database says. Clearing it
 * before the transaction lands is the wrong order: between the clear and the
 * commit another request can read the old rows and put them straight back, and
 * then the commit leaves that stale entry behind for its whole lifetime. Clearing
 * after the commit cannot lose a race that way, and a rolled-back transaction
 * clears nothing, because nothing changed.
 */
export const AFTER_COMMIT = Symbol('bills.afterCommit');
export type AfterCommitWork = Array<() => Promise<void> | void>;

/** Queue work for after this transaction commits. A rollback drops it. */
export function afterCommit(tx: Sql, work: () => Promise<void> | void): void {
  const holder = tx as unknown as Record<symbol, AfterCommitWork | undefined>;
  const queue = holder[AFTER_COMMIT];
  if (queue) queue.push(work);
  else holder[AFTER_COMMIT] = [work];
}

async function runTransaction<T>(sql: Sql, accountId: string, fn: (tx: Sql) => Promise<T>): Promise<T> {
  const pending: AfterCommitWork = [];
  const result = await sql.begin(async (tx) => {
    const scoped = tx as unknown as Sql;
    (scoped as unknown as Record<symbol, AfterCommitWork>)[AFTER_COMMIT] = pending;
    await tx`select set_config('app.account_id', ${accountId}, true)`;
    return fn(scoped);
  });
  // Committed: only now is it true that the old snapshot is gone.
  for (const work of pending) {
    try {
      await work();
    } catch {
      // The cache is an optimisation; a failed clear costs one stale read at
      // most, and never the write that already landed.
    }
  }
  return result as T;
}

/**
 * Runs fn inside a transaction whose session variable carries the account id.
 * Row-level security reads that variable, so isolation is enforced by Postgres
 * and not by a WHERE clause somebody can forget to write.
 */
export async function withAccount<T>(
  sql: Sql,
  accountId: string,
  fn: (tx: Sql) => Promise<T>,
  options: TransactionOptions = {},
): Promise<T> {
  try {
    return await runTransaction(sql, accountId, fn);
  } catch (error) {
    if (!isConnectionError(error)) throw error;

    if (options.retry !== true) {
      // We cannot prove the transaction did not commit, so replaying it could
      // insert twice. Say so plainly and let the user decide.
      throw new ApiError(
        503,
        'db_connection_lost',
        'انقطع الاتصال بقاعدة البيانات قبل إتمام العملية. حاول مرة أخرى، وتأكد من المحفظة قبل تكرار أي إضافة.',
      );
    }

    // A read (or a write that sets the same value) is safe to run once more.
    // The client is per-request and opens a fresh connection on the next query,
    // so the retry does not reuse the dead socket.
    try {
      return await runTransaction(sql, accountId, fn);
    } catch (retryError) {
      if (!isConnectionError(retryError)) throw retryError;
      throw new ApiError(
        503,
        'db_connection_lost',
        'تعذّر الوصول إلى قاعدة البيانات الآن. حاول بعد لحظات.',
      );
    }
  }
}
