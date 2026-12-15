import { describe, expect, it } from 'vitest';
import accountsSql from '../sql/001_accounts.sql?raw';
import auditSql from '../sql/012_admin_audit.sql?raw';
import consentSql from '../sql/008_consent.sql?raw';
import sessionsSql from '../sql/003_sessions_devices.sql?raw';
import apiThrottleSql from '../sql/019_api_throttle.sql?raw';
import prefsSql from '../sql/022_notification_prefs.sql?raw';
import { postLogout, requireSession } from '../src/handlers/auth';
import { postIssueCode } from '../src/handlers/admin';
import { readJsonOptional } from '../src/http';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';
import type { Sql } from '../src/db';

/**
 * أ٠٦: a Worker never sees Content-Length on a Request that carries a body. The
 * routes used to gate on that header, so `{"allDevices":true}` and
 * `{"ttlHours":168}` were silently ignored. Every request built here has a body
 * and no Content-Length, which is exactly the shape the Worker receives.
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
if (!PGlite) console.log('pglite not installed: skipping the body-reading checks');

type Queryable = { query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> };

function makeShim(q: Queryable): Sql {
  const build = (strings: TemplateStringsArray, values: unknown[]) => {
    let text = strings[0] ?? '';
    values.forEach((value, index) => {
      text += `$${index + 1}${strings[index + 1] ?? ''}`;
    });
    return q.query(text, values).then((result) => result.rows as unknown[]);
  };
  const tag = ((strings: TemplateStringsArray, ...values: unknown[]) => build(strings, values)) as unknown as Sql;
  (tag as unknown as { unsafe: unknown }).unsafe = (text: string, values: unknown[] = []) =>
    q.query(text, values).then((result) => result.rows as unknown[]);
  return tag;
}

/** The transaction the account-scoped helpers need, on PGlite's own. */
function shim(db: PGliteLike): Sql {
  const tag = makeShim(db);
  (tag as unknown as Record<string, unknown>).begin = (fn: (tx: Sql) => Promise<unknown>) =>
    db.transaction((tx: unknown) => fn(makeShim(tx as Queryable)));
  return tag;
}

const SECRET = 'test-secret-not-the-real-one-0123456789';
const ADMIN = '11111111-1111-1111-1111-111111111111';
const SESSION = '99999999-9999-9999-9999-999999999999';
const env = { SESSION_SECRET: SECRET, SECRET_CODE: 'separate-code-key-for-testing-only-012345', MULTI_ACCOUNT_ENABLED: '1' } as unknown as Env;

async function seeded() {
  const db = new PGlite!();
  await db.exec(accountsSql);
  await db.exec(apiThrottleSql);
  await db.exec(prefsSql);
    await db.exec(consentSql);
  await db.exec(auditSql);
  await db.exec(sessionsSql);
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
     values ($1::uuid, 'sub-admin', 'a@example.com', 'مستخدم', 'active', true, 1)`,
    [ADMIN],
  );
  await db.query(
    `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
    [SESSION, ADMIN],
  );
  return db;
}

describe('the shared body reader', () => {
  it('treats an empty body as no options', async () => {
    const request = new Request('https://api.example.com/x', { method: 'POST', body: '' });
    await expect(readJsonOptional<{ allDevices?: boolean }>(request)).resolves.toEqual({});
  });

  it('reads a body that carries no Content-Length', async () => {
    const request = new Request('https://api.example.com/x', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"force":true}',
    });
    expect(request.headers.get('content-length')).toBeNull();
    await expect(readJsonOptional<{ force?: boolean }>(request)).resolves.toEqual({ force: true });
  });

  it('refuses a body that is not JSON', async () => {
    const request = new Request('https://api.example.com/x', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'not json',
    });
    await expect(readJsonOptional(request)).rejects.toMatchObject({ status: 400, code: 'bad_json' });
  });
});

live('the options actually take effect', () => {
  it('logout with allDevices bumps the account version and kills the token', async () => {
    const db = await seeded();
    const ctx = { db: () => shim(db) } as unknown as RequestContext;
    const { token } = await signSession({ sub: ADMIN, sid: SESSION, sv: 1 }, SECRET);
    const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const request = new Request('https://api.example.com/v1/auth/logout', {
      method: 'POST',
      headers: auth,
      body: '{"allDevices":true}',
    });
    expect(request.headers.get('content-length')).toBeNull();
    const response = await postLogout(request, env, ctx);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { sessionVersion: number };
    expect(body.sessionVersion).toBe(2);
    await expect(
      requireSession(
        new Request('https://api.example.com/v1/me', { headers: { authorization: `Bearer ${token}` } }),
        env,
        ctx,
      ),
    ).rejects.toMatchObject({ status: 401, code: 'session_revoked' });
    await db.close();
  });

  it('issuing a code honours the ttlHours in the body', async () => {
    const db = await seeded();
    const ctx = { db: () => shim(db) } as unknown as RequestContext;
    const { token } = await signSession({ sub: ADMIN, sid: SESSION, sv: 1 }, SECRET);
    const request = new Request(`https://api.example.com/v1/admin/accounts/${ADMIN}/code`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{"ttlHours":168}',
    });
    expect(request.headers.get('content-length')).toBeNull();
    const response = await postIssueCode(request, env, ADMIN, ctx);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ttlHours: number; code: string };
    expect(body.ttlHours).toBe(168);
    expect(body.code).toMatch(/^\d{6}$/);
    const audit = await db.query<{ actor_id: string; action: string; target_id: string }>(
      'select actor_id, action, target_id from admin_audit');
    expect(audit.rows).toEqual([{ actor_id: ADMIN, action: 'code_reissued', target_id: ADMIN }]);
    await db.close();
  });
});

live('optional bodies on the notification and telegram routes', () => {
  it('reads a body that arrives with no content-length', async () => {
    const { postMarkRead } = await import('../src/handlers/notifications');
    const db = await seeded();
    try {
      const ctx = { db: () => shim(db) } as unknown as RequestContext;
      const { token } = await signSession({ sub: ADMIN, sid: SESSION, sv: 1 }, SECRET);
      const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
      const one = new Request('https://api.example.invalid/v1/notifications/read', {
        method: 'POST', headers, body: JSON.stringify({ ids: ['00000000-0000-0000-0000-000000000001'] }),
      });
      expect(one.headers.get('content-length')).toBeNull();
      expect((await postMarkRead(one, env, ctx)).status).toBe(200);
      const all = new Request('https://api.example.invalid/v1/notifications/read', { method: 'POST', headers });
      expect((await postMarkRead(all, env, ctx)).status).toBe(200);
    } finally { await db.close(); }
  });
});
