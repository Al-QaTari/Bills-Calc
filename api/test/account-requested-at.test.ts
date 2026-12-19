import { describe, expect, it } from 'vitest';
import { apiRequest, cairoDayPlus, migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import { getMe } from '../src/handlers/auth';
import { getSnapshot } from '../src/handlers/snapshot';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * The waiting screen has a date to show.
 *
 * The account object carried no request date, so «في انتظار الموافقة» had nothing
 * truthful to print and the line vanished. `requestedAt` is the account row's
 * `created_at` as an ISO-8601 UTC string, the same shape as `consentAt`, and it
 * appears in `/me`, in the sign-in answer and in the snapshot, because all three
 * build the object through `accountSummary`.
 *
 * Additive on purpose: a build that does not know the field ignores it, and an
 * account row with no value reads as null rather than breaking the payload.
 */
const live = PGlite ? describe : describe.skip;

const PENDING = 'abcdef31-1111-4111-8111-abcdef012345';
const ACTIVE = 'abcdef32-2222-4222-8222-abcdef012345';
const PENDING_SESSION = 'abcdef33-9999-4999-8999-abcdef012345';
const ACTIVE_SESSION = 'abcdef34-9999-4999-8999-abcdef012345';
const SECRET = 'test-secret-not-the-real-one-0123456789';
const env = { SESSION_SECRET: SECRET } as unknown as Env;

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

async function seeded(): Promise<{ db: PGliteLike; ctx: RequestContext; pending: string; active: string }> {
  const db = await migrated();
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version, created_at)
     values ($1::uuid, 'sub-pending', 'p@example.com', 'طالب', 'pendingApproval', false, 1,
             timestamptz '2026-12-14 09:30:00+02'),
            ($2::uuid, 'sub-active', 'a@example.com', 'عامل', 'active', true, 1, now())`,
    [PENDING, ACTIVE],
  );
  await db.query(
    `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24'),
                                                                 ($3::uuid, $4::uuid, 'Flutter/3.24')`,
    [PENDING_SESSION, PENDING, ACTIVE_SESSION, ACTIVE],
  );
  const pending = (await signSession({ sub: PENDING, sid: PENDING_SESSION, sv: 1 }, SECRET)).token;
  const active = (await signSession({ sub: ACTIVE, sid: ACTIVE_SESSION, sv: 1 }, SECRET)).token;
  return { db, ctx: { db: () => pgliteSql(db) } as unknown as RequestContext, pending, active };
}

interface AccountPayload {
  account: { requestedAt?: string | null; state?: string; email?: string; consentAt?: string | null };
}

live('the account object says when it was requested', () => {
  it('carries requestedAt for a pending account, in /me and in the snapshot', async () => {
    const { db, ctx, pending } = await seeded();
    const me = await getMe(apiRequest('/v1/me', { method: 'GET', token: pending }), env, ctx);
    const meBody = (await me.json()) as AccountPayload;
    // 09:30 Cairo is 07:30 UTC, and the API speaks UTC everywhere else too.
    expect(meBody.account.requestedAt).toBe('2026-12-14T07:30:00Z');
    expect(meBody.account.requestedAt).toMatch(ISO_UTC);
    expect(meBody.account.state).toBe('pendingApproval');

    // A pending account has no snapshot to take: the guard refuses it. So the
    // waiting screen reads /me (and the sign-in answer), which is why the field
    // had to be there and not only in the snapshot.
    await expect(
      getSnapshot(apiRequest('/v1/snapshot', { method: 'GET', token: pending }), env, ctx),
    ).rejects.toMatchObject({ status: 403, code: 'account_pending' });
    await db.close();
  });

  it('carries it for an active account too, without disturbing the rest', async () => {
    const { db, ctx, active } = await seeded();
    const me = await getMe(apiRequest('/v1/me', { method: 'GET', token: active }), env, ctx);
    const body = (await me.json()) as AccountPayload;
    expect(body.account.requestedAt).toMatch(ISO_UTC);
    expect(body.account.state).toBe('active');
    expect(body.account.email).toBe('a@example.com');
    expect(body.account.consentAt).toBeNull();

    const snapshot = await getSnapshot(apiRequest('/v1/snapshot', { method: 'GET', token: active }), env, ctx);
    const snapshotBody = (await snapshot.json()) as AccountPayload;
    expect(snapshotBody.account.requestedAt).toMatch(ISO_UTC);
    await db.close();
  });

  it('keeps the payload additive: nothing else in the account block changed', async () => {
    const { db, ctx, pending } = await seeded();
    const me = await getMe(apiRequest('/v1/me', { method: 'GET', token: pending }), env, ctx);
    const body = (await me.json()) as Record<string, unknown> & AccountPayload;
    expect(Object.keys(body.account).sort()).toEqual([
      'access', 'consentAt', 'email', 'isAdmin', 'name', 'paidDaysLeft', 'paidUntil', 'requestedAt', 'state',
    ]);
    expect((body.permissions as { canWriteLedger: boolean }).canWriteLedger).toBe(false);
    await db.close();
  });
});
