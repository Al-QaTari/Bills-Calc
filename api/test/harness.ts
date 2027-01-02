import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach } from 'vitest';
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
  /** Resolves once the wasm engine is up; absent on a handle that is already open. */
  waitReady?: Promise<void>;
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
 * the column it makes NOT NULL is already NOT NULL. `until` stops the chain at a
 * file, inclusive, which is the honest way to say "before 053": the migrations after
 * it never ran either.
 *
 * One wasm Postgres per test file was the reason the suite could not finish in one
 * command: starting PGlite costs seconds, running the fifty migrations costs a
 * fifth of one, and this function was called once per test. There is now one
 * cluster per process, and each call resets it - `drop schema public cascade` and
 * the migration chain again - which measured at 100-240 ms against 3.8 s for a new
 * instance. The roles live in the cluster, not the schema, and every migration
 * creates them guarded, so a reset leaves them where they belong.
 *
 * A test that holds two databases at once still gets a real second cluster: the
 * handle it already has must not be wiped from under it. `afterEach` clears the
 * count, so the next test is back on the shared one.
 */
export async function migrated(
  options: { except?: string[]; until?: string } = {},
): Promise<PGliteLike> {
  if (!PGlite) throw new Error('pglite is not installed');
  if (liveHandles > 0) return isolated(options);
  const db = await repair();
  await applyMigrations(db, new Set(options.except ?? []), options.until);
  return handle(db);
}

/**
 * A cluster of its own, for the tests that must start from a database nothing has
 * touched: a cold install, a migration runner, a snapshot written from scratch.
 */
export async function isolated(
  options: { except?: string[]; until?: string } = {},
): Promise<PGliteLike> {
  if (!PGlite) throw new Error('pglite is not installed');
  const db = new PGlite();
  await db.waitReady;
  await pinTimezone(db);
  await applyMigrations(db, new Set(options.except ?? []), options.until);
  return db;
}

/**
 * The product's calendar is Cairo (CONTRACT.md: every date the app sees is a Cairo
 * date), and the Worker reads "today" with `cairoToday()`. The database, here and
 * on Neon, defaults to UTC, so between midnight and 02:00 Cairo `current_date` is
 * yesterday's date: a test that took its expected date from the database and its
 * actual date from the handler - or the other way round - was red for two hours
 * every night. Pinning the session to Cairo makes the two clocks one clock.
 *
 * Neon itself is still UTC; that half is a product question, not a test one.
 */
export const CAIRO = 'Africa/Cairo';

async function pinTimezone(db: PGliteLike): Promise<void> {
  await db.exec(`set timezone = '${CAIRO}'`);
}

let sharedDb: PGliteLike | null = null;
let liveHandles = 0;


/**
 * The shared cluster: booted from a dump when one is there.
 *
 * Booting the wasm engine measured at 6.6 s and running all fifty-five
 * migrations at 0.7 s, so the boot was the whole cost of a file's first test and
 * the reason a single test took fifteen seconds on a loaded machine. A cluster
 * dumped once and reloaded measures 1.4 s.
 *
 * What is cached is a **bare** cluster: the engine up, the Cairo timezone set,
 * no migrations applied. The migrations still run per `migrated()` call, which
 * is what makes `except` exact - a dump that already carried the schema would
 * hand back the very migration a test asked to start without, and would carry
 * the cluster-level roles that migrations create. Only the boot is reused.
 *
 * The key covers the PGlite version, this harness's own bytes, and the
 * timezone pin: a stale dump after an upgrade, a harness change or a timezone
 * change is exactly the kind of quiet wrongness a cache is good at.
 */
function dumpPath(): string {
  const hash = createHash('sha256');
  hash.update('v2');
  hash.update(pgliteVersion());
  hash.update(readFileSync(fileURLToPath(import.meta.url)));
  hash.update(CAIRO);
  return join(tmpdir(), `bills-api-pglite-${hash.digest('hex').slice(0, 16)}.dump`);
}

/** The engine's version, read from the installed package rather than assumed. */
function pgliteVersion(): string {
  try {
    const pkg = join(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', PGLITE, 'package.json');
    return String((JSON.parse(readFileSync(pkg, 'utf8')) as { version?: string }).version ?? 'unknown');
  } catch {
    return 'unknown';
  }
}

type Dumpable = PGliteLike & { dumpDataDir(): Promise<Blob> };
const Bootable = PGlite as unknown as new (options?: {
  loadDataDir?: Blob;
}) => PGliteLike;

async function shared(): Promise<PGliteLike> {
  if (sharedDb) return sharedDb;
  const path = dumpPath();
  if (existsSync(path)) {
    try {
      const db = new Bootable({ loadDataDir: new Blob([readFileSync(path)]) });
      await db.waitReady;
      await pinTimezone(db);
      sharedDb = db;
      return db;
    } catch {
      // A stale or unreadable dump: fall through and build the cluster properly.
    }
  }
  const db = new Bootable();
  await db.waitReady;
  await pinTimezone(db);
  try {
    // A bare cluster, not a migrated one: the migrations belong to each call.
    const dump = await (db as Dumpable).dumpDataDir();
    const bytes = new Uint8Array(await dump.arrayBuffer());
    const scratch = `${path}.${process.pid}.tmp`;
    writeFileSync(scratch, bytes);
    renameSync(scratch, path);
  } catch {
    // No cache this run; the tests still run.
  }
  sharedDb = db;
  return db;
}

/**
 * The shared cluster, reset - or a new one if the old one cannot be reset.
 *
 * A test that leaves the session on another role, or a connection in a state only
 * a restart clears, must not poison every file after it. One retry on a fresh
 * cluster costs the same as one test file used to cost, and only ever happens
 * after something already went wrong.
 */
async function repair(): Promise<PGliteLike> {
  const first = await shared();
  try {
    await reset(first);
    return first;
  } catch {
    await first.close().catch(() => {});
    sharedDb = null;
    const second = await shared();
    await reset(second);
    return second;
  }
}

async function reset(db: PGliteLike): Promise<void> {
  // `reset role` first: a test that ran statements as `bills_api` leaves the
  // session on that role, and dropping the schema then fails with "must be owner
  // of schema public". The timezone is re-pinned because the reset is the one
  // place that could otherwise lose it.
  // A test that ended inside a failed transaction leaves the connection aborted,
  // where every statement answers "current transaction is aborted" - including
  // this reset. A bare rollback outside a transaction is only a warning.
  await db.exec('rollback');
  // Both, in this order: `reset role` undoes `set local role`, and `reset session
  // authorization` undoes `set session authorization bills_api`, which a test uses
  // to behave like the Worker's own role for a whole session.
  await db.exec('reset session authorization');
  await db.exec('reset role');
  await db.exec('drop schema if exists public cascade');
  await db.exec('create schema public');
  await db.exec(`set timezone = '${CAIRO}'`);
}

async function applyMigrations(
  db: PGliteLike,
  skip: Set<string>,
  until?: string,
): Promise<void> {
  for (const name of MIGRATION_FILES) {
    if (skip.has(name)) continue;
    // `until` stops the chain at a file, inclusive. Leaving a file out with `except`
    // alone used to mean the migrations after it ran too, which is a database no
    // upgrade path ever produces: skipping 053 left 069 correcting a sale_fee column
    // that only 053 creates. A test that needs the state before a migration asks for
    // that state, not for a hole in the middle of the chain.
    if (until !== undefined && name > until) break;
    try {
      await db.exec(readFileSync(join(SQL_DIR, name), 'utf8'));
    } catch (e) {
      throw new Error(
        `migration ${name} failed: ${String((e as Error).message).split('\n')[0]}`,
      );
    }
  }
}

/**
 * The handle a test is given: the shared cluster, with a `close()` that releases
 * the count instead of shutting the cluster down. Everything else is the same
 * object, so no test has to know the difference.
 */
function handle(db: PGliteLike): PGliteLike {
  liveHandles += 1;
  let released = false;
  return {
    exec: (sql: string) => db.exec(sql),
    query: <T>(sql: string, params?: unknown[]) => db.query<T>(sql, params),
    transaction: <T>(fn: (tx: TxLike) => Promise<T>) => db.transaction(fn),
    close: async () => {
      if (released) return;
      released = true;
      liveHandles = Math.max(liveHandles - 1, 0);
    },
  };
}

afterEach(() => {
  // A test that forgot to close its handle must not push the next one onto a
  // private cluster: the shared schema is reset on the next call anyway.
  liveHandles = 0;
});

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
