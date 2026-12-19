import { describe, expect, it, vi } from 'vitest';
import { apiRequest, cairoDayPlus, migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import { getAccountExport, postDeleteAccount } from '../src/handlers/account';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * Item 3: a suspended account could still take a full copy of its data and delete
 * itself.
 *
 * `/v1/account/export` and `/v1/account/delete` asked only for a valid session
 * (`requireSession`), and a suspension does not necessarily end a session that is
 * already open. So the one account state that exists to stop a customer using the
 * service still exported every bill, session and access-code record it had, and
 * could delete the account outright.
 *
 * The rule now: blocked, suspended and pending accounts are refused both actions;
 * a lapsed (read-only) customer keeps both, because the data is theirs and the
 * subscription has nothing to do with that right.
 */
vi.mock('../src/google', () => ({
  verifyGoogleIdToken: async () => ({
    sub: 'sub-suspended', email: 's@example.com', emailVerified: true, name: 'موقوف',
  }),
}));

const live = PGlite ? describe : describe.skip;

const SUSPENDED = '33333333-3333-4333-8333-333333333333';
const READONLY = '44444444-4444-4444-8444-444444444444';
const ACTIVE = '55555555-5555-4555-8555-555555555555';
const SECRET = 'test-secret-not-the-real-one-0123456789';
const env = { SESSION_SECRET: SECRET, GOOGLE_CLIENT_ID: 'test-client' } as unknown as Env;

async function seeded(): Promise<{
  db: PGliteLike;
  ctx: RequestContext;
  tokens: { suspended: string; readonly: string; active: string };
}> {
  const db = await migrated();
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version, paid_until)
     values ($1::uuid, 'sub-suspended', 's@example.com', 'موقوف', 'suspended', false, 1, null),
            ($2::uuid, 'sub-readonly', 'r@example.com', 'منتهي', 'readOnly', false, 1, $4::date),
            ($3::uuid, 'sub-active', 'a@example.com', 'عامل', 'active', false, 1, $5::date)`,
    [SUSPENDED, READONLY, ACTIVE, cairoDayPlus(-60), cairoDayPlus(20)],
  );
  const tokens = { suspended: '', readonly: '', active: '' };
  for (const [name, id] of [['suspended', SUSPENDED], ['readonly', READONLY], ['active', ACTIVE]] as const) {
    const sessionId = `8888888${name === 'suspended' ? '1' : name === 'readonly' ? '2' : '3'}-8888-4888-8888-888888888888`;
    await db.query(
      `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
      [sessionId, id],
    );
    const signed = await signSession({ sub: id, sid: sessionId, sv: 1 }, SECRET);
    tokens[name] = signed.token;
  }
  return { db, ctx: { db: () => pgliteSql(db) } as unknown as RequestContext, tokens };
}

async function stillThere(db: PGliteLike, id: string): Promise<boolean> {
  const rows = await db.query<{ id: string }>('select id from accounts where id = $1::uuid', [id]);
  return rows.rows.length === 1;
}

live('a suspended account may export, and may not delete', () => {
  it('allows the export', async () => {
    // The decision changed on 17 Dec: a suspension is a billing or conduct hold, not
    // a reason to keep a customer from his own records, so the export is open and
    // the delete stays refused. This test used to assert the opposite.
    const { db, ctx, tokens } = await seeded();
    const response = await getAccountExport(
      apiRequest('/v1/account/export', { method: 'GET', token: tokens.suspended }),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    await db.close();
  });

  it('refuses the delete and leaves the row in place', async () => {
    const { db, ctx, tokens } = await seeded();
    await expect(
      postDeleteAccount(
        apiRequest('/v1/account/delete', {
          token: tokens.suspended,
          body: { confirm: 'DELETE', idToken: 'stub' },
        }),
        env,
        ctx,
      ),
    ).rejects.toMatchObject({ status: 403, code: 'account_suspended' });
    expect(await stillThere(db, SUSPENDED)).toBe(true);
    await db.close();
  });

  it('still lets an active account export, and a lapsed one too', async () => {
    const { db, ctx, tokens } = await seeded();
    const active = await getAccountExport(
      apiRequest('/v1/account/export', { method: 'GET', token: tokens.active }),
      env,
      ctx,
    );
    expect(active.status).toBe(200);
    const lapsed = await getAccountExport(
      apiRequest('/v1/account/export', { method: 'GET', token: tokens.readonly }),
      env,
      ctx,
    );
    expect(lapsed.status).toBe(200);
    await db.close();
  });
});
