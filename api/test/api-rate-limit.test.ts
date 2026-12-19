import { describe, expect, it } from 'vitest';
import accountsSql from '../sql/001_accounts.sql?raw';
import appSettingsSql from '../sql/039_multi_account_switch.sql?raw';
import consentSql from '../sql/008_consent.sql?raw';
import sessionsSql from '../sql/003_sessions_devices.sql?raw';
import apiThrottleSql from '../sql/019_api_throttle.sql?raw';
import prefsSql from '../sql/022_notification_prefs.sql?raw';
import { API_WINDOW_REQUESTS, enforceApiLimit, pruneApiThrottle } from '../src/api-throttle';
import { getMe } from '../src/handlers/auth';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';
import type { Sql } from '../src/db';

/**
 * Item 30: a ceiling on the whole API, not only on sign-in.
 *
 * The limit is 120 requests a minute per account. These checks pin three things:
 * the window counts and refuses at the right number, the counter is per account
 * (one customer's loop cannot throttle another), and a fresh window starts over
 * instead of blocking the account for good.
 */
const PGLITE = '@electric-sql/pglite';
type PGliteLike = {
  exec(sql: string): Promise<unknown>;
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};
const module_ = (await import(/* @vite-ignore */ PGLITE).catch(() => null)) as
  | { PGlite: new () => PGliteLike }
  | null;
const PGlite = module_?.PGlite ?? null;
const live = PGlite ? describe : describe.skip;
if (!PGlite) console.log('pglite not installed: skipping the API rate-limit checks');

type Queryable = { query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> };

function makeShim(q: Queryable): Sql {
  const tag = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    let text = strings[0] ?? '';
    values.forEach((value, index) => {
      text += `$${index + 1}${strings[index + 1] ?? ''}`;
    });
    return q.query(text, values).then((result) => result.rows as unknown[]);
  }) as unknown as Sql;
  (tag as unknown as { unsafe: unknown }).unsafe = (text: string, values: unknown[] = []) =>
    q.query(text, values).then((result) => result.rows as unknown[]);
  return tag;
}

function shim(db: PGliteLike): Sql {
  const tag = makeShim(db);
  (tag as unknown as Record<string, unknown>).begin = (fn: (tx: Sql) => Promise<unknown>) =>
    db.transaction((tx: unknown) => fn(makeShim(tx as Queryable)));
  return tag;
}

const SECRET = 'test-secret-not-the-real-one-0123456789';
const ACCOUNT = '22222222-2222-2222-2222-222222222222';
const OTHER = '33333333-3333-3333-3333-333333333333';
const SESSION = '88888888-8888-8888-8888-888888888888';
const env = { SESSION_SECRET: SECRET, SECRET_CODE: 'separate-code-key-for-testing-only-012345' } as unknown as Env;

live('the per-account window', () => {
  async function seeded() {
    const db = new PGlite!();
    await db.exec(accountsSql);
    await db.exec(consentSql);
    await db.exec(sessionsSql);
    await db.exec(apiThrottleSql);
  await db.exec(prefsSql);
  await db.exec(appSettingsSql);
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
    for (const [id, sub, email] of [
      [ACCOUNT, 'sub-user', 'u@example.com'],
      [OTHER, 'sub-other', 'o@example.com'],
    ] as const) {
      await db.query(
        `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
         values ($1::uuid, $2, $3, 'مستخدم', 'active', false, 1)`,
        [id, sub, email],
      );
    }
    await db.query(
      `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
      [SESSION, ACCOUNT],
    );
    return { db, ctx: { db: () => shim(db) } as unknown as RequestContext };
  }

  it('allows the whole window and refuses the request after it', async () => {
    const t = await seeded();
    const sql = shim(t.db);
    for (let i = 1; i <= API_WINDOW_REQUESTS; i += 1) {
      const state = await enforceApiLimit(sql, ACCOUNT);
      expect(state.used).toBe(i);
    }
    await expect(enforceApiLimit(sql, ACCOUNT)).rejects.toMatchObject({
      status: 429,
      code: 'rate_limited',
      extra: { retryAfter: expect.any(Number) },
    });
    await t.db.close();
  });

  it('counts each account on its own', async () => {
    const t = await seeded();
    const sql = shim(t.db);
    for (let i = 0; i < API_WINDOW_REQUESTS; i += 1) await enforceApiLimit(sql, ACCOUNT);
    await expect(enforceApiLimit(sql, ACCOUNT)).rejects.toMatchObject({ status: 429 });
    // The other customer's window is untouched by the first one's loop.
    expect((await enforceApiLimit(sql, OTHER)).used).toBe(1);
    await t.db.close();
  });

  it('starts a fresh window once the minute has passed', async () => {
    const t = await seeded();
    const sql = shim(t.db);
    for (let i = 0; i < API_WINDOW_REQUESTS; i += 1) await enforceApiLimit(sql, ACCOUNT);
    await expect(enforceApiLimit(sql, ACCOUNT)).rejects.toMatchObject({ status: 429 });
    // Two minutes later the old window is spent history, not a permanent block.
    await t.db.query(
      `update api_throttle set window_started_at = now() - interval '2 minutes' where subject = $1`,
      [`acct:${ACCOUNT}`],
    );
    expect((await enforceApiLimit(sql, ACCOUNT)).used).toBe(1);
    await t.db.close();
  });

  it('refuses the route itself with a Retry-After, before the handler reads anything', async () => {
    const t = await seeded();
    const sql = shim(t.db);
    for (let i = 0; i < API_WINDOW_REQUESTS; i += 1) await enforceApiLimit(sql, ACCOUNT);
    const { token } = await signSession({ sub: ACCOUNT, sid: SESSION, sv: 1 }, SECRET);
    const request = new Request('https://api.example.com/v1/me', {
      headers: { authorization: `Bearer ${token}` },
    });
    await expect(getMe(request, env, t.ctx)).rejects.toMatchObject({ status: 429, code: 'rate_limited' });
    await t.db.close();
  });

  it('prunes windows that are a day old and keeps the live one', async () => {
    const t = await seeded();
    const sql = shim(t.db);
    await enforceApiLimit(sql, ACCOUNT);
    await enforceApiLimit(sql, OTHER);
    await t.db.query(
      `update api_throttle set window_started_at = now() - interval '2 days' where subject = $1`,
      [`acct:${OTHER}`],
    );
    expect(await pruneApiThrottle(sql)).toBe(1);
    const left = await t.db.query<{ subject: string }>('select subject from api_throttle');
    expect(left.rows.map((row) => row.subject)).toEqual([`acct:${ACCOUNT}`]);
    await t.db.close();
  });
});
