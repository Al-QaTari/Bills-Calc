import { describe, expect, it } from 'vitest';
import { migrated, PGlite, apiRequest, pgliteSql } from './harness';
import { postMarkRead } from '../src/handlers/notifications';
import { signSession, sessionKeys } from '../src/session';
import type { RequestContext } from '../src/request-context';
import type { Env } from '../src/env';

/**
 * Row 57: `ids` was filtered to strings and then cast to uuid[] in SQL, so one
 * malformed id turned the whole request into a 500 from the cast.
 */
const live = PGlite ? describe : describe.skip;
const ADMIN = '11111111-1111-4111-8111-111111111111';
const env = {
  SESSION_SECRET: 'test-secret-test-secret-test-secret',
  ADMIN_GOOGLE_SUB: 'sub',
} as unknown as Env;

async function session(db: Awaited<ReturnType<typeof migrated>>) {
  const { token } = await signSession(
    { sub: ADMIN, sid: '33333333-3333-4333-8333-333333333333', sv: 1 },
    sessionKeys(env),
  );
  return token;
}

live('row 57', () => {
  it('refuses every shape that used to mark everything read', async () => {
    const db = await migrated();
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
       values ($1, 'sub', 'a@example.com', 'a', 'active', true, 1)`,
      [ADMIN],
    );
    await db.query(
      `insert into sessions (id, account_id, user_agent)
       values ('33333333-3333-4333-8333-333333333333', $1, 'test')`,
      [ADMIN],
    );
    await db.query(
      `insert into notifications (account_id, category, title, subtitle)
       values ($1, 'security', 'عنوان', 'تفصيل')`,
      [ADMIN],
    );
    const token = await session(db);
    const ctx = { db: () => pgliteSql(db) } as unknown as RequestContext;
    // A bare string, an empty array and a number inside the array all fell through
    // to "mark every unread notification". Each is a 400 now.
    for (const ids of ['x', [], [123], ['not-a-uuid'], [null]]) {
      await expect(
        postMarkRead(
          apiRequest('/v1/notifications/read', { method: 'POST', token, body: { ids } }),
          env,
          ctx,
        ),
      ).rejects.toMatchObject({ status: 400, code: 'invalid_input' });
    }
    const unread = await db.query<{ n: number }>(
      'select count(*)::int as n from notifications where read_at is null',
    );
    expect(Number(unread.rows[0]!.n)).toBe(1);
    // With no ids at all, "mark everything" is still what it says.
    const ok = await postMarkRead(apiRequest('/v1/notifications/read', { method: 'POST', token }), env, ctx);
    expect((await ok.json()) as { marked: number }).toMatchObject({ marked: 1 });
    await db.close();
  });

  it('refuses a malformed id with a 400, not a 500 from the cast', async () => {
    const db = await migrated();
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
       values ($1, 'sub', 'a@example.com', 'a', 'active', true, 1)`,
      [ADMIN],
    );
    await db.query(
      `insert into sessions (id, account_id, user_agent)
       values ('33333333-3333-4333-8333-333333333333', $1, 'test')`,
      [ADMIN],
    );
    const token = await session(db);
    const ctx = { db: () => pgliteSql(db) } as unknown as RequestContext;
    await expect(
      postMarkRead(
        apiRequest('/v1/notifications/read', { method: 'POST', token, body: { ids: ['not-a-uuid'] } }),
        env,
        ctx,
      ),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_input' });
    await db.close();
  });
});
