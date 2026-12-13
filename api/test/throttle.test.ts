import { describe, expect, it } from 'vitest';
import throttleSql from '../sql/006_auth_throttle.sql?raw';
import { checkThrottle, clearThrottle, delayFor, recordFailure, WINDOW_ATTEMPTS } from '../src/throttle';
import type { Sql } from '../src/db';

/**
 * أ٠٤: six attempts in ten minutes per subject, then a refusal that says how
 * long to wait. Runs on a real Postgres engine (PGlite) so the window is the
 * SQL window, not a mock's idea of one.
 */
const PGLITE = '@electric-sql/pglite';
type Queryable = { query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> };
type PGliteLike = Queryable & {
  exec(sql: string): Promise<unknown>;
  transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};
const module_ = (await import(/* @vite-ignore */ PGLITE).catch(() => null)) as
  | { PGlite: new () => PGliteLike }
  | null;
const PGlite = module_?.PGlite ?? null;
const live = PGlite ? describe : describe.skip;
if (!PGlite) console.log('pglite not installed: skipping the throttle checks');

function shim(db: Queryable): Sql {
  const tag = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    let text = strings[0] ?? '';
    values.forEach((value, index) => {
      text += `$${index + 1}${strings[index + 1] ?? ''}`;
    });
    return db.query(text, values).then((result) => result.rows as unknown[]);
  }) as unknown as Sql;
  (tag as unknown as { unsafe: unknown }).unsafe = (text: string, values: unknown[] = []) =>
    db.query(text, values).then((result) => result.rows as unknown[]);
  (tag as unknown as { begin: unknown }).begin = (fn: (tx: Sql) => Promise<unknown>) =>
    (db as unknown as PGliteLike).transaction((tx) => fn(shim(tx as Queryable)));
  return tag;
}

describe('the rule itself', () => {
  it('spends the six allowed attempts with no wait', () => {
    for (let i = 1; i < WINDOW_ATTEMPTS; i += 1) expect(delayFor(i)).toBe(0);
  });

  it('closes the window on the sixth failure, so the seventh is refused', () => {
    expect(delayFor(WINDOW_ATTEMPTS, 0)).toBe(600);
    expect(delayFor(WINDOW_ATTEMPTS, 240)).toBe(360);
    // Never zero, or a refusal would say "wait 0 seconds" and never clear.
    expect(delayFor(WINDOW_ATTEMPTS, 600)).toBe(1);
  });
});

live('the window, in SQL', () => {
  it('blocks the seventh attempt and says how long to wait', async () => {
    const db = new PGlite!();
    // The migration grants to the API role, which the wasm engine does not have.
    await db.exec('create role bills_api;');
    await db.exec(throttleSql);
    const sql = shim(db);
    const subject = 'ip:1.2.3.4|acct:a1';

    expect((await checkThrottle(sql, subject)).blocked).toBe(false);
    for (let i = 0; i < WINDOW_ATTEMPTS - 1; i += 1) {
      const state = await recordFailure(sql, subject);
      expect(state.blocked).toBe(false);
    }
    const sixth = await recordFailure(sql, subject);
    expect(sixth.blocked).toBe(true);
    expect(sixth.retryAfterSeconds).toBeGreaterThan(500);
    expect(sixth.retryAfterSeconds).toBeLessThanOrEqual(600);

    const check = await checkThrottle(sql, subject);
    expect(check.blocked).toBe(true);
    expect(check.retryAfterSeconds).toBeGreaterThan(0);

    await clearThrottle(sql, subject);
    expect((await checkThrottle(sql, subject)).blocked).toBe(false);
    await db.close();
  });

  it('starts a fresh window once ten quiet minutes have passed', async () => {
    const db = new PGlite!();
    // The migration grants to the API role, which the wasm engine does not have.
    await db.exec('create role bills_api;');
    await db.exec(throttleSql);
    const sql = shim(db);
    const subject = 'ip:9.9.9.9';
    for (let i = 0; i < WINDOW_ATTEMPTS; i += 1) await recordFailure(sql, subject);
    // Age the row as if the attempts were made eleven minutes ago.
    await db.query(`update auth_throttle set last_failed_at = now() - interval '11 minutes' where subject = $1`, [subject]);
    const fresh = await recordFailure(sql, subject);
    expect(fresh.blocked).toBe(false);
    const rows = await db.query<{ failures: number }>(`select failures from auth_throttle where subject = $1`, [subject]);
    expect(rows.rows[0]?.failures).toBe(1);
    await db.close();
  });
});
