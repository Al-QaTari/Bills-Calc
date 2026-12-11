import postgres from 'postgres';
import { ApiError } from './errors';
import type { Env } from './env';

export type Sql = ReturnType<typeof postgres>;

let client: Sql | null = null;
let clientKey = '';

/** One pooled client per isolate. Hyperdrive does the real pooling in front of Neon. */
export function db(env: Env): Sql {
  const connectionString = env.DB?.connectionString;
  if (!connectionString) {
    throw new ApiError(503, 'db_not_configured', 'قاعدة البيانات غير مربوطة بعد.');
  }
  if (!client || clientKey !== connectionString) {
    client = postgres(connectionString, {
      max: 5,
      idle_timeout: 20,
      connect_timeout: 10,
      prepare: false,
      fetch_types: false,
    });
    clientKey = connectionString;
  }
  return client;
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
): Promise<T> {
  const result = await sql.begin(async (tx) => {
    await tx`select set_config('app.account_id', ${accountId}, true)`;
    return fn(tx as unknown as Sql);
  });
  return result as T;
}
