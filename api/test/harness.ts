import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Sql } from '../src/db';

/**
 * A local database that behaves like the real one.
 *
 * PGlite is Postgres in wasm, so the migrations run for real and row-level
 * security is enforced for real - which is the whole point: the defects these
 * tests guard against were invisible to every fake, because a fake has no
 * policies and no role. Every statement the Worker would run here runs as
 * `bills_api` inside a transaction (`set local role`), exactly like
 * src/db.ts:withAccount and the bare statements around it.
 *
 * The schema is every file in sql/, in order, read from the directory. Nothing
 * here is written by hand any more: the hand-written list this replaced had
 * drifted, and a test that passes on a schema the database does not have is
 * worse than no test.
 */
const PGLITE = '@electric-sql/pglite';

export type TxLike = {
  exec(sql: string): Promise<unknown>;
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
};

export type PGliteLike = TxLike & {
  transaction<T>(fn: (tx: TxLike) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

type PGliteModule = { PGlite: new () => PGliteLike };
const module_ = (await import(/* @vite-ignore */ PGLITE).catch(() => null)) as PGliteModule | null;

export const PGlite = module_?.PGlite ?? null;
if (!PGlite) console.log('pglite not installed: skipping the live-database checks');


const SQL_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'sql');

/**
 * Every file in api/sql, in the order the repository applies them.
 *
 * Read from the directory, not listed here. The list this replaced was kept by
 * hand and had drifted: 000, 028, 029, 031, 032, 035 and 041 were never applied,
 * so every test below ran against a schema the real database does not have - no
 * `account_id NOT NULL` (029), no `alert_recipients()` (041), no `bills_py` role
 * (032), no purge functions (031). A suite can be green on a schema that cannot
 * be deployed. `test/migrations-cold-install.test.ts` asserts this list is the
 * directory, and asserts the objects the late files create.
 */
export const MIGRATION_FILES: string[] = readdirSync(SQL_DIR)
  .filter((name) => name.endsWith('.sql'))
  .sort();

/**
 * Every migration, applied in order, on an empty database.
 *
 * `except` leaves files out, for a test of a migration that has to start from the
 * state before it: 029 cannot be tested on a database where it already ran, because
 * the column it makes NOT NULL is already NOT NULL.
 */
export async function migrated(options: { except?: string[] } = {}): Promise<PGliteLike> {
  if (!PGlite) throw new Error('pglite is not installed');
  const db = new PGlite();
  const skip = new Set(options.except ?? []);
  for (const name of MIGRATION_FILES) {
    if (skip.has(name)) continue;
    try {
      await db.exec(readFileSync(join(SQL_DIR, name), 'utf8'));
    } catch (e) {
      throw new Error(
        `migration ${name} failed: ${String((e as Error).message).split('\n')[0]}`,
      );
    }
  }
  // Row 50: nothing is granted here any more.
  //
  // This used to grant bills_api everything on every table, sequence and function,
  // so a migration that forgot a grant was invisible: the suite passed on a schema
  // the Worker could not actually use, and the gap only showed up in production as
  // a 500. The grants now come from the migration chain itself - each file grants
  // what it creates, guarded on the role existing (002, 032, 048, 049 and the rest)
  // - and `test/schema-catalogue.test.ts` compares the result with the checked-in
  // catalogue, so a missing grant fails a test here instead of a customer there.
  // (An earlier comment pointed at a `sql/049_api_grants.sql` that was never
  // written; 049 is the snapshot generation.)
  return db;
}

/**
 * The postgres.js surface the Worker uses, with every statement running as
 * `bills_api` inside a transaction - the same way the real client runs under the
 * policies.
 */
export function pgliteSql(db: PGliteLike, options: { onStatement?: (text: string) => void } = {}): Sql {
  const build = (strings: TemplateStringsArray, values: unknown[]): string => {
    let text = strings[0] ?? '';
    values.forEach((value, index) => {
      text += `$${index + 1}${strings[index + 1] ?? ''}`;
    });
    return text;
  };
  const run = async (tx: TxLike, text: string, values: unknown[]): Promise<unknown> => {
    options.onStatement?.(text);
    return (await tx.query(text, values)).rows;
  };
  const asRole = <T>(fn: (tx: TxLike) => Promise<T>): Promise<T> =>
    db.transaction(async (tx) => {
      await tx.exec('set local role bills_api');
      return fn(tx);
    });
  const scoped = (tx: TxLike) => {
    const tag = (strings: TemplateStringsArray, ...values: unknown[]) =>
      run(tx, build(strings, values), values);
    const mutable = tag as unknown as Record<string, unknown>;
    mutable.unsafe = (text: string, values: unknown[] = []) => run(tx, text, values);
    return tag as unknown as Sql;
  };
  const sql = ((strings: TemplateStringsArray, ...values: unknown[]) =>
    asRole((tx) => run(tx, build(strings, values), values))) as unknown as Sql;
  const mutable = sql as unknown as Record<string, unknown>;
  mutable.begin = (fn: (tx: Sql) => Promise<unknown>) => asRole((tx) => fn(scoped(tx)));
  mutable.unsafe = (text: string, values: unknown[] = []) => asRole((tx) => run(tx, text, values));
  return sql;
}

/** A request the app would send. */
export function apiRequest(
  path: string,
  init: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Request {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'cf-connecting-ip': '198.51.100.4',
    ...(init.headers ?? {}),
  };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  return new Request(`https://api.example.com${path}`, {
    method: init.method ?? 'POST',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

/** Today on the Cairo calendar, plus `days`. */
export function cairoDayPlus(days: number): string {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  const date = new Date(`${today}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
