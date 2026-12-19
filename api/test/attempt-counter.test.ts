import { describe, expect, it } from 'vitest';
import accountsSql from '../sql/001_accounts.sql?raw';
import appSettingsSql from '../sql/039_multi_account_switch.sql?raw';
import consentSql from '../sql/008_consent.sql?raw';
import sessionsSql from '../sql/003_sessions_devices.sql?raw';
import throttleSql from '../sql/006_auth_throttle.sql?raw';
import apiThrottleSql from '../sql/019_api_throttle.sql?raw';
import prefsSql from '../sql/022_notification_prefs.sql?raw';
import codeGrantDaysSql from '../sql/030_code_grant_days.sql?raw';
import { postClaimCode } from '../src/handlers/auth';
import { hashCode } from '../src/codes';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';
import type { Sql } from '../src/db';

/**
 * أ٠٥: the failed-attempt counter is written on its own connection, outside the
 * transaction the refusal rolls back. Inside it, a wrong code incremented the
 * counter and then threw the increment away, so a six-digit code could be
 * guessed without limit.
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
if (!PGlite) console.log('pglite not installed: skipping the attempt-counter check');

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
const ACCOUNT = '33333333-3333-3333-3333-333333333333';
const SESSION = '77777777-7777-7777-7777-777777777777';
const env = { SESSION_SECRET: SECRET, SECRET_CODE: 'separate-code-key-for-testing-only-012345' } as unknown as Env;

live('a wrong code is counted even though the claim is rolled back', () => {
  it('leaves attempts at one after the refusal', async () => {
    const db = new PGlite!();
    await db.exec('create role bills_api;');
    await db.exec(accountsSql);
  await db.exec(apiThrottleSql);
  await db.exec(prefsSql);
    await db.exec(consentSql);
    await db.exec(codeGrantDaysSql);
    await db.exec(sessionsSql);
    await db.exec(throttleSql);
  await db.exec(appSettingsSql);
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
       values ($1::uuid, 'sub-3', 'c@example.com', 'مستخدم', 'pendingApproval', false, 1)`,
      [ACCOUNT],
    );
    await db.query(
      `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
      [SESSION, ACCOUNT],
    );
    const hash = await hashCode('123456', ACCOUNT, 'separate-code-key-for-testing-only-012345');
    await db.query(
      `insert into access_codes (account_id, code_hash, expires_at, grant_days) values ($1::uuid, $2, now() + interval '1 day', 30)`,
      [ACCOUNT, hash],
    );

    const ctx = { db: () => shim(db) } as unknown as RequestContext;
    const { token } = await signSession({ sub: ACCOUNT, sid: SESSION, sv: 1 }, SECRET);
    const request = new Request('https://api.example.com/v1/auth/code', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'cf-connecting-ip': '198.51.100.4',
      },
      body: '{"code":"999999"}',
    });

    await expect(postClaimCode(request, env, ctx)).rejects.toMatchObject({ status: 400 });

    const rows = await db.query<{ attempts: number; used_at: string | null }>(
      `select attempts, used_at::text as used_at from access_codes where account_id = $1::uuid`,
      [ACCOUNT],
    );
    expect(rows.rows[0]?.attempts).toBe(1);
    expect(rows.rows[0]?.used_at).toBeNull();
    await db.close();
  });
});
