import { describe, expect, it } from 'vitest';
import { apiRequest, migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import { postLogout } from '../src/handlers/auth';
import { assemble } from '../src/handlers/snapshot';
import { postgresAccounts } from '../src/accounts';
import { signSession, verifySession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * "End all sessions" left a session behind.
 *
 * The route bumped the version - which voids every token, this device's included -
 * then created a *new* session row and returned a token for it. The app kept using
 * the response only to confirm, so the row stayed live for seven days with nobody
 * holding its token: a device in the list that is not a device.
 *
 * Now the route re-stamps the row this device already had (same id, fresh clock)
 * and signs the new token against it. One row per device, still a blanket void for
 * everyone else.
 */
const live = PGlite ? describe : describe.skip;

const ACCOUNT = 'abcdef91-1111-4111-8111-abcdef012345';
const THIS_DEVICE = 'abcdef92-9999-4999-8999-abcdef012345';
const OTHER_DEVICE = 'abcdef93-9999-4999-8999-abcdef012345';
const SECRET = 'test-secret-not-the-real-one-0123456789';
const env = { SESSION_SECRET: SECRET } as unknown as Env;

async function seeded(admin = true): Promise<{ db: PGliteLike; ctx: RequestContext; token: string }> {
  const db = await migrated();
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
     values ($1::uuid, 'sub-l', 'l@example.com', 'محمد', 'active', $2, 1)`,
    [ACCOUNT, admin],
  );
  await db.query(
    `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24'),
                                                               ($3::uuid, $2::uuid, 'Chrome')`,
    [THIS_DEVICE, ACCOUNT, OTHER_DEVICE],
  );
  const { token } = await signSession({ sub: ACCOUNT, sid: THIS_DEVICE, sv: 1 }, SECRET);
  return { db, ctx: { db: () => pgliteSql(db) } as unknown as RequestContext, token };
}

async function sessions(db: PGliteLike): Promise<{ id: string; revoked: boolean }[]> {
  const rows = await db.query<{ id: string; revoked_at: string | null }>(
    'select id::text as id, revoked_at::text as revoked_at from sessions order by id',
  );
  return rows.rows.map((row) => ({ id: row.id, revoked: row.revoked_at !== null }));
}

live('ending every session keeps one row, not two', () => {
  it('leaves the asking device signed in on its own row, and ends the other', async () => {
    const { db, ctx, token } = await seeded();
    const response = await postLogout(
      apiRequest('/v1/auth/logout', { token, body: { allDevices: true } }),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { sessionToken: string; sessionVersion: number };
    expect(body.sessionVersion).toBe(2);
    expect(typeof body.sessionToken).toBe('string');

    const rows = await sessions(db);
    // Before the fix this was three rows: the two originals plus a fresh one.
    expect(rows).toHaveLength(2);
    const mine = rows.find((row) => row.id === THIS_DEVICE);
    const other = rows.find((row) => row.id === OTHER_DEVICE);
    expect(mine?.revoked).toBe(false);
    expect(other?.revoked).toBe(true);
    await db.close();
  });

  it('works for a customer too, not only for the admin', async () => {
    // 033's trigger refused every privileged column to a customer's own transaction,
    // session_version among them - so this route answered 500 for every customer,
    // and the tests above never saw it because they seeded the admin, for whom
    // app_is_admin() returns before the guard runs. 039 allows exactly one bump.
    const { db, ctx, token } = await seeded(false);
    const response = await postLogout(
      apiRequest('/v1/auth/logout', { token, body: { allDevices: true } }),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { sessionToken: string; sessionVersion: number };
    expect(body.sessionVersion).toBe(2);

    // The version really moved in the row, and the new token works.
    const row = await db.query<{ session_version: number }>(
      'select session_version from accounts where id = $1::uuid',
      [ACCOUNT],
    );
    expect(Number(row.rows[0]!.session_version)).toBe(2);
    const me = await postLogout(apiRequest('/v1/auth/logout', { token: body.sessionToken }), env, ctx);
    expect(me.status).toBe(200);
    await db.close();
  });

  it('the token it hands back works, and the old one does not', async () => {
    const { db, ctx, token } = await seeded();
    const response = await postLogout(
      apiRequest('/v1/auth/logout', { token, body: { allDevices: true } }),
      env,
      ctx,
    );
    const body = (await response.json()) as { sessionToken: string };

    // The new token carries the new version and the same sid, and its row is live.
    const me = await postLogout(apiRequest('/v1/auth/logout', { token: body.sessionToken }), env, ctx);
    expect(me.status).toBe(200);
    // The old token is refused: its version is gone.
    await expect(
      postLogout(apiRequest('/v1/auth/logout', { token }), env, ctx),
    ).rejects.toMatchObject({ status: 401, code: 'session_revoked' });
    await db.close();
  });
});

/**
 * «الخروج من كل الأجهزة» is not the same call as «إنهاء كل الأجهزة الأخرى» any
 * more. The first ends everything, this device included; the second keeps this
 * device signed in. Both used to bump the version and then revive this device's
 * row, so the "sign out everywhere" screen left a live session behind that the
 * app abandoned - the second row that showed up on one phone.
 */
live('signing out everywhere ends this device too', () => {
  it('leaves no live row, hands back no token, and the snapshot counts zero sessions', async () => {
    const { db, ctx, token } = await seeded();
    const response = await postLogout(
      apiRequest('/v1/auth/logout', { token, body: { allDevices: true, keepCurrent: false } }),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; sessionVersion: number; sessionToken?: string };
    expect(body.sessionVersion).toBe(2);
    // Nothing comes back to keep this device signed in.
    expect(body.sessionToken).toBeUndefined();

    const rows = await sessions(db);
    expect(rows.every((row) => row.revoked)).toBe(true);
    const live = await db.query<{ n: number }>(
      `select count(*)::int as n from sessions where account_id = $1::uuid and revoked_at is null`,
      [ACCOUNT],
    );
    expect(live.rows[0]!.n).toBe(0);

    // The snapshot counts live sessions, so it now says zero.
    const account = await postgresAccounts(pgliteSql(db)).getById(ACCOUNT);
    const snapshot = (await assemble(pgliteSql(db), account!, { currentSessionId: THIS_DEVICE })) as {
      notifications: Record<string, unknown>;
    };
    expect(snapshot.notifications.sessionsCount).toBe(0);
    await db.close();
  });

  it('a fresh sign-in after that leaves exactly one live row', async () => {
    const { db, ctx, token } = await seeded();
    await postLogout(
      apiRequest('/v1/auth/logout', { token, body: { allDevices: true, keepCurrent: false } }),
      env,
      ctx,
    );
    const store = postgresAccounts(pgliteSql(db));
    const fresh = 'abcdef94-9999-4999-8999-abcdef012345';
    // What postGoogle does on a sign-in: one row, and the account's own stamp.
    await store.recordSession(ACCOUNT, fresh, 'Chrome');
    const live = await db.query<{ id: string }>(
      `select id::text as id from sessions where account_id = $1::uuid and revoked_at is null`,
      [ACCOUNT],
    );
    expect(live.rows.map((row) => row.id)).toEqual([fresh]);
    const stamp = await db.query<{ at: string | null }>(
      `select to_char(last_login_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at
         from accounts where id = $1::uuid`,
      [ACCOUNT],
    );
    expect(stamp.rows[0]?.at).toBeTruthy();
    await db.close();
  });

  it('ending other sessions keeps this device working on exactly one row', async () => {
    const { db, ctx, token } = await seeded();
    const response = await postLogout(
      apiRequest('/v1/auth/logout', { token, body: { allDevices: true } }),
      env,
      ctx,
    );
    const body = (await response.json()) as { sessionToken: string };
    const claims = await verifySession(body.sessionToken, SECRET);
    const store = postgresAccounts(pgliteSql(db));
    // The token it handed back is live on the row this device already had.
    expect(await store.isSessionLive(ACCOUNT, claims.sid)).toBe(true);
    const live = await db.query<{ id: string }>(
      `select id::text as id from sessions where account_id = $1::uuid and revoked_at is null`,
      [ACCOUNT],
    );
    expect(live.rows).toHaveLength(1);
    expect(live.rows[0]!.id).toBe(THIS_DEVICE);
    await db.close();
  });
});
