import { describe, expect, it } from 'vitest';
import { apiRequest, cairoDayPlus, migrated, PGlite, pgliteSql, type PGliteLike, type TxLike } from './harness';
import { postIssueCode, postSuspend } from '../src/handlers/admin';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * Report item 8, second step: `sessions` and `access_codes`.
 *
 * These two cannot lose the admin clause on their own - the suspend route voids
 * another account's sessions and the reissue route retires and inserts another
 * account's code - so sql/027 replaces the clause with one narrow security-definer
 * function per route. This file checks both sides of that: the admin can no longer
 * read a target's rows directly, and both routes still do their job through the
 * functions.
 */
const live = PGlite ? describe : describe.skip;

const ADMIN = 'abcdef61-1111-4111-8111-abcdef012345';
const CLIENT = 'abcdef62-2222-4222-8222-abcdef012345';
const ADMIN_SESSION = 'abcdef63-9999-4999-8999-abcdef012345';
const CLIENT_SESSION = 'abcdef64-9999-4999-8999-abcdef012345';
const SECRET = 'test-secret-not-the-real-one-0123456789';
const CODE_SECRET = 'separate-code-key-for-testing-only-012345';
const env = {
  SESSION_SECRET: SECRET,
  SECRET_CODE: CODE_SECRET,
  MULTI_ACCOUNT_ENABLED: '1',
} as unknown as Env;

async function seeded(): Promise<{ db: PGliteLike; ctx: RequestContext; token: string }> {
  const db = await migrated();
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version, paid_until)
     values ($1::uuid, 'sub-admin', 'a@example.com', 'محمد', 'active', true, 1, null),
            ($2::uuid, 'sub-client', 'c@example.com', 'عميل', 'active', false, 1, $3::date)`,
    [ADMIN, CLIENT, cairoDayPlus(20)],
  );
  await db.query(
    `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24'),
                                                                 ($3::uuid, $4::uuid, 'Flutter/3.24')`,
    [ADMIN_SESSION, ADMIN, CLIENT_SESSION, CLIENT],
  );
  await db.query(
    `insert into access_codes (account_id, code_hash, expires_at)
     values ($1::uuid, 'old-client-code', now() + interval '1 day')`,
    [CLIENT],
  );
  const { token } = await signSession({ sub: ADMIN, sid: ADMIN_SESSION, sv: 1 }, SECRET);
  return { db, ctx: { db: () => pgliteSql(db) } as unknown as RequestContext, token };
}

/** A statement as the Worker runs it: `bills_api`, scoped to one account. */
async function asAccount<T>(db: PGliteLike, as: string, run: (tx: TxLike) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.exec('set local role bills_api');
    await tx.exec(`select set_config('app.account_id', '${as}', true)`);
    return run(tx);
  });
}

async function liveSessions(db: PGliteLike, accountId: string): Promise<number> {
  const rows = await db.query<{ n: number }>(
    'select count(*)::int as n from sessions where account_id = $1::uuid and revoked_at is null',
    [accountId],
  );
  return Number(rows.rows[0]?.n ?? -1);
}

live('the admin reaches sessions and codes through a function, not a policy', () => {
  it('no longer reads another account\u2019s sessions directly', async () => {
    const { db } = await seeded();
    const seen = await asAccount(db, ADMIN, async (tx) =>
      Number((await tx.query<{ n: number }>('select count(*)::int as n from sessions')).rows[0]?.n ?? -1),
    );
    // His own session only. Before 027 this was 2.
    expect(seen).toBe(1);
    await db.close();
  });

  it('no longer reads another account\u2019s access codes directly', async () => {
    const { db } = await seeded();
    const seen = await asAccount(db, ADMIN, async (tx) =>
      Number((await tx.query<{ n: number }>('select count(*)::int as n from access_codes')).rows[0]?.n ?? -1),
    );
    expect(seen).toBe(0);
    await db.close();
  });

  it('still ends the target\u2019s sessions when the admin suspends them', async () => {
    const { db, ctx, token } = await seeded();
    expect(await liveSessions(db, CLIENT)).toBe(1);
    const response = await postSuspend(
      apiRequest(`/v1/admin/accounts/${CLIENT}/suspend`, { token, body: {} }),
      env,
      CLIENT,
      ctx,
    );
    expect(response.status).toBe(200);
    expect(await liveSessions(db, CLIENT)).toBe(0);
    const state = await db.query<{ state: string }>('select state from accounts where id = $1::uuid', [CLIENT]);
    expect(state.rows[0]?.state).toBe('suspended');
    await db.close();
  });

  it('still issues a code for the target and retires the old one', async () => {
    const { db, ctx, token } = await seeded();
    const response = await postIssueCode(
      apiRequest(`/v1/admin/accounts/${CLIENT}/code`, { token, body: { ttlHours: 24, grantDays: 90 } }),
      env,
      CLIENT,
      ctx,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { code: string; expiresAt: string };
    expect(body.code).toMatch(/^\d{6}$/);
    expect(body.expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

    const rows = await db.query<{ code_hash: string; revoked_at: string | null }>(
      'select code_hash, revoked_at::text as revoked_at from access_codes where account_id = $1::uuid order by issued_at',
      [CLIENT],
    );
    expect(rows.rows).toHaveLength(2);
    // The old one is retired, the new one is live: one live code, never two.
    expect(rows.rows[0]?.revoked_at).not.toBeNull();
    expect(rows.rows[1]?.revoked_at).toBeNull();
    await db.close();
  });

  it('still lets a customer read their own sessions and code', async () => {
    const { db } = await seeded();
    const sessions = await asAccount(db, CLIENT, async (tx) =>
      Number((await tx.query<{ n: number }>('select count(*)::int as n from sessions')).rows[0]?.n ?? -1),
    );
    const codes = await asAccount(db, CLIENT, async (tx) =>
      Number((await tx.query<{ n: number }>('select count(*)::int as n from access_codes')).rows[0]?.n ?? -1),
    );
    expect(sessions).toBe(1);
    expect(codes).toBe(1);
    await db.close();
  });
});
