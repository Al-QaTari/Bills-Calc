import { describe, expect, it } from 'vitest';
import { apiRequest, migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import { postLogout } from '../src/handlers/auth';
import { signSession } from '../src/session';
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
