import { describe, expect, it } from 'vitest';
import { apiRequest, migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import { patchSubscription, postSuspend } from '../src/handlers/admin';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * Items 2 and 4: the two admin paths that let a second account through.
 *
 * 2. `PATCH /v1/admin/accounts/{id}/subscription` re-dated any account, and its
 *    state case turned `pendingApproval` into `active` on a date alone. A pending
 *    request - someone who asked for an account and was never approved - became a
 *    live customer with one edit, and the multi-account guard that every other
 *    activation path calls was never asked.
 *
 * 4. The suspend route refused to suspend the caller by comparing the path id to
 *    the session's account id as text. `uuidParam` accepted upper case, the stored
 *    id is lower case, so `.../accounts/AAAAAAAA-.../suspend` walked past the
 *    check and the admin suspended himself.
 */
const live = PGlite ? describe : describe.skip;

// The hex letters matter: the bug was a case-sensitive comparison, and a uuid
// made only of digits is the same string in both cases.
const ADMIN = 'abcdef01-1111-4111-8111-abcdef012345';
const TARGET = 'abcdef02-2222-4222-8222-abcdef012345';
const SESSION = 'abcdef03-9999-4999-8999-abcdef012345';
const SECRET = 'test-secret-not-the-real-one-0123456789';

function envWith(multiAccount: '0' | '1'): Env {
  return { SESSION_SECRET: SECRET, MULTI_ACCOUNT_ENABLED: multiAccount } as unknown as Env;
}

async function seeded(): Promise<{ db: PGliteLike; ctx: RequestContext; token: string }> {
  const db = await migrated();
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
     values ($1::uuid, 'sub-admin', 'a@example.com', 'محمد', 'active', true, 1),
            ($2::uuid, 'sub-target', 't@example.com', 'طالب', 'pendingApproval', false, 1)`,
    [ADMIN, TARGET],
  );
  await db.query(
    `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
    [SESSION, ADMIN],
  );
  const { token } = await signSession({ sub: ADMIN, sid: SESSION, sv: 1 }, SECRET);
  return { db, ctx: { db: () => pgliteSql(db) } as unknown as RequestContext, token };
}

async function account(db: PGliteLike, id: string): Promise<{ state: string; paid_until: string | null }> {
  const rows = await db.query<{ state: string; paid_until: string | null }>(
    'select state, paid_until::text as paid_until from accounts where id = $1::uuid',
    [id],
  );
  return rows.rows[0] ?? { state: 'missing', paid_until: null };
}

live('the admin paths cannot open a second account', () => {
  it('refuses to suspend the caller even when the id is sent in upper case', async () => {
    const { db, ctx, token } = await seeded();
    await expect(
      postSuspend(
        apiRequest(`/v1/admin/accounts/${ADMIN.toUpperCase()}/suspend`, { token, body: {} }),
        envWith('1'),
        ADMIN.toUpperCase(),
        ctx,
      ),
    ).rejects.toMatchObject({ status: 400, code: 'cannot_suspend_self' });
    // Before the fix this call suspended the admin's own account.
    expect((await account(db, ADMIN)).state).toBe('active');
    await db.close();
  });

  it('will not activate a pending account by re-dating it', async () => {
    const { db, ctx, token } = await seeded();
    const response = await patchSubscription(
      apiRequest(`/v1/admin/accounts/${TARGET}/subscription`, {
        method: 'PATCH',
        token,
        body: { paidUntil: '2099-01-01' },
      }),
      envWith('1'),
      TARGET,
      ctx,
    );
    expect(response.status).toBe(200);
    const after = await account(db, TARGET);
    // The date is recorded; the account still waits for its code.
    expect(after.paid_until).toBe('2099-01-01');
    expect(after.state).toBe('pendingApproval');
    await db.close();
  });

  it('asks the multi-account guard before re-dating somebody else', async () => {
    const { db, ctx, token } = await seeded();
    await expect(
      patchSubscription(
        apiRequest(`/v1/admin/accounts/${TARGET}/subscription`, {
          method: 'PATCH',
          token,
          body: { paidUntil: '2099-01-01' },
        }),
        envWith('0'),
        TARGET,
        ctx,
      ),
    ).rejects.toMatchObject({ status: 403, code: 'multi_account_disabled' });
    // Nothing was written on the way to the refusal.
    expect((await account(db, TARGET)).paid_until).toBeNull();
    await db.close();
  });

  it('still lets the admin set his own subscription date with the guard off', async () => {
    const { db, ctx, token } = await seeded();
    const response = await patchSubscription(
      apiRequest(`/v1/admin/accounts/${ADMIN}/subscription`, {
        method: 'PATCH',
        token,
        body: { paidUntil: '2099-01-01' },
      }),
      envWith('0'),
      ADMIN,
      ctx,
    );
    expect(response.status).toBe(200);
    expect((await account(db, ADMIN)).paid_until).toBe('2099-01-01');
    await db.close();
  });
});
