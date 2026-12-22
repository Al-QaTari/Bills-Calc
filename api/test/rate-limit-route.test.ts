import { describe, expect, it } from 'vitest';
import accountsSql from '../sql/001_accounts.sql?raw';
import appSettingsSql from '../sql/039_multi_account_switch.sql?raw';
import consentSql from '../sql/008_consent.sql?raw';
import sessionsSql from '../sql/003_sessions_devices.sql?raw';
import throttleSql from '../sql/006_auth_throttle.sql?raw';
import apiThrottleSql from '../sql/019_api_throttle.sql?raw';
import prefsSql from '../sql/022_notification_prefs.sql?raw';
import { postClaimCode } from '../src/handlers/auth';
import { accountSubject, recordFailure } from '../src/throttle';
import { jsonError } from '../src/errors';
import { ApiError } from '../src/errors';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';
import type { Sql } from '../src/db';

/**
 * أ٠٤ on the route: once six attempts are used, the code route answers 429 with
 * Retry-After before it touches the code table, and the key is the address and
 * the account together.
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
if (!PGlite) console.log('pglite not installed: skipping the rate-limit route check');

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
const SESSION = '88888888-8888-8888-8888-888888888888';
const env = { SESSION_SECRET: SECRET, SECRET_CODE: 'separate-code-key-for-testing-only-012345' } as unknown as Env;

describe('the refusal a client reads', () => {
  it('puts Retry-After on a 429 and leaves other errors alone', async () => {
    const limited = jsonError(new ApiError(429, 'rate_limited', 'محاولات كثيرة.', { retryAfter: 412.4 }));
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('413');
    const plain = jsonError(new ApiError(400, 'invalid_input', 'قيمة غير صالحة.'));
    expect(plain.headers.get('Retry-After')).toBeNull();
  });
});

live('the code route', () => {
  it('answers 429 with Retry-After once the window is spent', async () => {
    const db = new PGlite!();
    await db.exec('create role bills_api;');
    await db.exec(accountsSql);
  await db.exec(apiThrottleSql);
  await db.exec(prefsSql);
    await db.exec(consentSql);
    await db.exec(sessionsSql);
    await db.exec(throttleSql);
  await db.exec(appSettingsSql);
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
       values ($1::uuid, 'sub-2', 'b@example.com', 'مستخدم', 'pendingApproval', false, 1)`,
      [ACCOUNT],
    );
    await db.query(
      `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
      [SESSION, ACCOUNT],
    );
    const ctx = { db: () => shim(db) } as unknown as RequestContext;
    const { token } = await signSession({ sub: ACCOUNT, sid: SESSION, sv: 1 }, SECRET);
    const request = new Request('https://api.example.com/v1/auth/code', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'cf-connecting-ip': '203.0.113.7',
      },
      body: '{"code":"123456"}',
    });

    // Six failures spend the window.
    const subject = accountSubject(request, ACCOUNT, env);
    for (let i = 0; i < 6; i += 1) await recordFailure(shim(db), subject);

    const response = await postClaimCode(request, env, ctx).catch((error: unknown) => {
      // The route throws; the Worker turns it into a response.
      return jsonError(error as ApiError);
    });
    expect(response.status).toBe(429);
    expect(Number(response.headers.get('Retry-After'))).toBeGreaterThan(0);
    const body = (await response.json()) as { error: { details: { retryAfter?: number } } };
    expect(body.error.details.retryAfter).toBeGreaterThan(0);
    await db.close();
  });
});
