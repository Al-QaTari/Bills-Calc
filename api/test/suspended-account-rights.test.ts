import { describe, expect, it } from 'vitest';
import { apiRequest, migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import { getAccountExport, postDeleteAccount } from '../src/handlers/account';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * Item B-33 / B-54: what a suspended account may still do.
 *
 * The decision, and the reasoning behind it: a suspension is a billing or conduct
 * hold, not a reason to keep a customer away from his own records, so the export
 * stays open. It is also not the moment to let him destroy the ledger he may be
 * disputing, so the delete is refused. Both halves are asserted here so the next
 * person to touch this cannot flip one without the other failing.
 */
const live = PGlite ? describe : describe.skip;

const ACCOUNT = '99999999-9999-4999-8999-999999999999';
const SESSION = '88888888-8888-4888-8888-888888888888';
const SECRET = 'test-secret-not-the-real-one-0123456789';
const env = { SESSION_SECRET: SECRET, GOOGLE_CLIENT_ID: 'client' } as unknown as Env;

async function seeded(state: string): Promise<{ db: PGliteLike; ctx: RequestContext; token: string }> {
  const db = await migrated();
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
     values ($1::uuid, 'sub-9', 'c@example.com', 'عميل', $2, false, 1)`,
    [ACCOUNT, state],
  );
  await db.query(
    `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
    [SESSION, ACCOUNT],
  );
  const { token } = await signSession({ sub: ACCOUNT, sid: SESSION, sv: 1 }, SECRET);
  return { db, ctx: { db: () => pgliteSql(db) } as unknown as RequestContext, token };
}

live('a suspended account', () => {
  it('may still export its own records', async () => {
    const { db, ctx, token } = await seeded('suspended');
    const response = await getAccountExport(apiRequest('/v1/account/export', { token }), env, ctx);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { account?: unknown };
    expect(body.account).toBeTruthy();
    await db.close();
  });

  it('may not delete itself', async () => {
    const { db, ctx, token } = await seeded('suspended');
    await expect(
      postDeleteAccount(apiRequest('/v1/account/delete', { token, body: { confirm: 'DELETE' } }), env, ctx),
    ).rejects.toMatchObject({ status: 403 });
    const still = await db.query<{ n: number }>('select count(*)::int as n from accounts where id = $1::uuid', [
      ACCOUNT,
    ]);
    expect(Number(still.rows[0]!.n)).toBe(1);
    await db.close();
  });

  it('a blocked account may export too, and still may not delete', async () => {
    const { db, ctx, token } = await seeded('blocked');
    const response = await getAccountExport(apiRequest('/v1/account/export', { token }), env, ctx);
    expect(response.status).toBe(200);
    await expect(
      postDeleteAccount(apiRequest('/v1/account/delete', { token, body: { confirm: 'DELETE' } }), env, ctx),
    ).rejects.toMatchObject({ status: 403 });
    await db.close();
  });
});
