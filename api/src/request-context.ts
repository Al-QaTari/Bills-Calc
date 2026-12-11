import type { Env } from './env';
import { createDb, type Sql } from './db';

/**
 * Per-request state. The database client is created on first use and closed once
 * the response is on its way, so no socket outlives the request that opened it.
 */
export interface RequestContext {
  db(): Sql;
}

export function createContext(env: Env, executionCtx: ExecutionContext) {
  let sql: Sql | null = null;

  const ctx: RequestContext = {
    db(): Sql {
      if (!sql) sql = createDb(env);
      return sql;
    },
  };

  return {
    ctx,
    /** Called once the response exists; never blocks the response. */
    close(): void {
      if (!sql) return;
      const client = sql;
      executionCtx.waitUntil(
        client.end({ timeout: 1 }).catch(() => {
          // A socket that was already gone is not worth reporting.
        }),
      );
    },
  };
}
