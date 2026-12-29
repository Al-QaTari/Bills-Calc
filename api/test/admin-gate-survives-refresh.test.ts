import { describe, expect, it } from 'vitest';
import { apiRequest, migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import { withAccount } from '../src/db';
import { postRefresh, snapshotAfter } from '../src/handlers/snapshot';
import { signSession } from '../src/session';
import type { Account } from '../src/accounts';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * The admin switch lives on the snapshot's admin block, and only one of the three
 * ways to build a snapshot used to put it there.
 *
 * `getSnapshot` set `admin.gate`; `postRefresh` («تحديث سريع») and `snapshotAfter`
 * (every mutation) assembled the same block without it, so the switch went blank
 * after a refresh or an edit and only came back with the next full read. The server
 * still enforced the gate - this was the screen lying about it.
 */
const ADMIN = 'abcdef01-1111-4111-8111-abcdef012345';
const CUSTOMER = 'abcdef02-2222-4222-8222-abcdef012345';
const SESSION = 'abcdef05-9999-4999-8999-abcdef012345';
const SECRET = 'test-secret-not-the-real-one-0123456789';

const env = { SESSION_SECRET: SECRET, MULTI_ACCOUNT_ENABLED: '1' } as unknown as Env;
const live = PGlite ? describe : describe.skip;

async function seeded(): Promise<{ db: PGliteLike; ctx: RequestContext; token: string }> {
  const db = await migrated();
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version, paid_until, created_at) values
      ($1::uuid, 'sub-admin', 'me@example.com', 'محمد', 'active', true, 1, null, now() - interval '30 days'),
      ($2::uuid, 'sub-customer', 'c@example.com', 'عميل', 'active', false, 1, current_date + 30, now() - interval '2 days')`,
    [ADMIN, CUSTOMER],
  );
  await db.query(`insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`, [
    SESSION,
    ADMIN,
  ]);
  const { token } = await signSession({ sub: ADMIN, sid: SESSION, sv: 1 }, SECRET);
  return { db, ctx: { db: () => pgliteSql(db) } as unknown as RequestContext, token };
}

function adminAccount(): Account {
  return {
    id: ADMIN,
    googleSub: 'sub-admin',
    email: 'me@example.com',
    name: 'محمد',
    state: 'active',
    paidUntil: null,
    isAdmin: true,
    sessionVersion: 1,
    telegramChatId: null,
  } as Account;
}

type Gate = { open: boolean };

live('the gate survives a refresh and a mutation', () => {
  it('postRefresh answers with admin.gate, open and closed', async () => {
    const { db, ctx, token } = await seeded();
    const open = await postRefresh(apiRequest('/v1/admin/refresh', { token, body: {} }), env, ctx);
    const openBody = (await open.json()) as { admin: { gate: Gate } | null };
    expect(openBody.admin?.gate).toMatchObject({ open: true });

    await db.query(`update app_settings set value = '0' where key = 'multi_account_enabled'`);
    const closed = await postRefresh(apiRequest('/v1/admin/refresh', { token, body: {} }), env, ctx);
    const closedBody = (await closed.json()) as { admin: { gate: Gate } | null };
    // The switch has to say closed, not nothing: an absent field is what the screen
    // read as "unknown" and drew as empty.
    expect(closedBody.admin?.gate).toMatchObject({ open: false });
    await db.close();
  });

  it('snapshotAfter, which every mutation answers with, carries it too', async () => {
    const { db } = await seeded();
    // The same wrapper the handlers use: withAccount opens the transaction and the
    // account id is the session variable the policies read.
    const body = (await withAccount(pgliteSql(db), ADMIN, async (tx) =>
      snapshotAfter(tx, adminAccount(), SESSION, env),
    )) as unknown as { admin: { gate: Gate } | null };
    expect(body.admin?.gate).toMatchObject({ open: true });
    await db.close();
  });

  it('a customer still gets no admin block at all', async () => {
    const { db } = await seeded();
    const customer = { ...adminAccount(), id: CUSTOMER, isAdmin: false } as Account;
    const body = await withAccount(pgliteSql(db), CUSTOMER, async (tx) =>
      snapshotAfter(tx, customer, null, env),
    );
    expect(body.admin).toBeNull();
    await db.close();
  });
});
