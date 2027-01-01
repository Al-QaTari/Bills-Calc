import { describe, expect, it } from 'vitest';
import { PGlite, isolated, pgliteSql } from './harness';
import { postPurgeAccount } from '../src/handlers/admin';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * The purge's counts, on a database built from api/sql with the real policies in
 * place and the request running as the API's own role.
 *
 * This is the check the earlier purge test could not make: it built plain tables
 * with no row-level security, so every count was true there and the production
 * answer was zero. 002, 011, 015, 026 and 027 took the admin exemption off seven of
 * these nine tables, and a count taken inside the admin's transaction sees nothing
 * in them. The purge still deletes: the cascade runs as the table owner and bypasses
 * the policies. So the panel reported "removed nothing" for a purge that removed
 * everything, and the test agreed with it.
 */
const live = PGlite ? describe : describe.skip;

const SECRET = 'test-secret-not-the-real-one-0123456789';
const ADMIN = '11111111-1111-1111-1111-111111111111';
const USER = '22222222-2222-2222-2222-222222222222';
const SESSION = '99999999-9999-9999-9999-999999999999';
const env = { SESSION_SECRET: SECRET } as unknown as Env;

/** Every label the answer carries, the way the handler names them. */
const LABELS = [
  'bills',
  'sessions',
  'accessCodes',
  'notifications',
  'subscriptionLog',
  'telegramLinkCodes',
  'deletedBillExports',
  'calcLastRun',
  'snapshotGeneration',
] as const;

live('the purge counts, under the real policies', () => {
  it('reports the rows it deleted even where the admin cannot read the table', async () => {
    const db = await isolated();

    // As the owner, so the rows exist whatever the policies say. This is the state
    // a customer's account is in before anything is deleted.
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
       values ($1::uuid, 'sub-admin', 'a@example.com', 'مدير', 'active', true, 1)`,
      [ADMIN],
    );
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
       values ($1::uuid, 'sub-user', 'u@example.com', 'محمد القطري', 'active', false, 1)`,
      [USER],
    );
    await db.query(`insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`, [SESSION, ADMIN]);
    await db.query(`insert into tbill_purchases (id, created_on, face_value, yield_rate, tenor_days, tax_rate,
        purchase_price, gross_return, tax_amount, issue_date, maturity_date, account_id)
      values (1, '2026-11-01', 500000, 22.5, 364, 20, 470384.12, 29615.88, 5923.18, '2026-03-12', '2027-03-11', $1::uuid)`, [USER]);
    await db.query(`insert into sessions (id, account_id, user_agent) values (gen_random_uuid(), $1::uuid, 'Flutter/3.24')`, [USER]);
    await db.query(`insert into access_codes (account_id, code_hash, expires_at) values ($1::uuid, 'h', now() + interval '1 day')`, [USER]);
    await db.query(`insert into notifications (account_id, category, title, subtitle) values ($1::uuid, 'security', 'x', 'y')`, [USER]);
    await db.query(`insert into subscription_log (account_id, reason) values ($1::uuid, 'test')`, [USER]);
    await db.query(`insert into telegram_link_codes (code, account_id) values ('abc', $1::uuid)`, [USER]);
    await db.query(`insert into deleted_bill_exports (account_id, bill_id, row_data) values ($1::uuid, 2, '{}'::jsonb)`, [USER]);
    await db.query(`insert into calc_last_run (account_id, kind, inputs, result) values ($1::uuid, 'primary', '{}'::jsonb, '{}'::jsonb)`, [USER]);
    await db.query(`insert into snapshot_generation (account_id) values ($1::uuid)`, [USER]);

    // The request runs as the role the Worker connects with, which is the only way
    // the policies apply at all: the owner bypasses them.
    await db.exec('set role bills_api');

    const ctx = { db: () => pgliteSql(db) } as unknown as RequestContext;
    const { token } = await signSession({ sub: ADMIN, sid: SESSION, sv: 1 }, SECRET);
    const request = new Request(`https://api.example.com/v1/admin/accounts/${USER}/purge`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: 'محمد القطري' }),
    });

    const response = await postPurgeAccount(request, env, USER, ctx);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; removed: Record<string, number> };
    expect(body.ok).toBe(true);
    for (const label of LABELS) {
      expect(body.removed[label], `${label} was deleted and reported as ${body.removed[label]}`).toBe(1);
    }

    await db.exec('reset role');
    const left = await db.query<{ n: number }>(
      'select count(*)::int as n from accounts where id = $1::uuid',
      [USER],
    );
    expect(Number(left.rows[0]!.n)).toBe(0);
    await db.close();
  });

  it('still deletes on a database that has not run 067, and answers without counts', async () => {
    const db = await isolated({ except: ['067_purge_account_counts.sql'] });
    const fn = await db.query<{ n: number }>(
      `select count(*)::int as n from pg_proc where proname = 'purge_account_counts'`,
    );
    expect(Number(fn.rows[0]!.n)).toBe(0);
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
       values ($1::uuid, 'sub-admin', 'a@example.com', 'مدير', 'active', true, 1)`,
      [ADMIN],
    );
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
       values ($1::uuid, 'sub-user', 'u@example.com', 'عميل', 'active', false, 1)`,
      [USER],
    );
    await db.query(`insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'x')`, [SESSION, ADMIN]);
    await db.exec('set role bills_api');
    const ctx = { db: () => pgliteSql(db) } as unknown as RequestContext;
    const { token } = await signSession({ sub: ADMIN, sid: SESSION, sv: 1 }, SECRET);
    const request = new Request(`https://api.example.com/v1/admin/accounts/${USER}/purge`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: 'عميل' }),
    });
    // The whole point: this must not throw, and the row must be gone. It threw
    // "function purge_account_counts(uuid) does not exist" before the fix.
    const response = await postPurgeAccount(request, env, USER, ctx);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; removed: Record<string, number> };
    expect(body.ok).toBe(true);
    expect(body.removed).toEqual({});
    await db.exec('reset role');
    const left = await db.query<{ n: number }>('select count(*)::int as n from accounts where id = $1::uuid', [USER]);
    expect(Number(left.rows[0]!.n)).toBe(0);
    await db.close();
  });
});
