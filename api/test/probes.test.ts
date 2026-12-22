import { describe, expect, it } from 'vitest';
import { apiRequest, migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import { requireAdmin, requireSession, postClaimCode } from '../src/handlers/auth';
import { postInvestmentPreview } from '../src/handlers/investment';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * Item 10: the four items nobody could confirm or deny, settled by a probe each.
 *
 * Each probe asserts what the code does today, so the answer is a fact rather than a
 * reading. Where the probe finds a defect, the fix is in the same patch and the
 * probe asserts the fixed behaviour instead, with the old behaviour named in the
 * comment.
 */
const live = PGlite ? describe : describe.skip;

const HIS = '11111111-1111-4111-8111-111111111111';
const CUSTOMER = '33333333-3333-4333-8333-333333333333';
const SESSION = '77777777-7777-4777-8777-777777777777';
const SECRET = 'test-secret-not-the-real-one-0123456789';
const env = { SESSION_SECRET: SECRET, SECRET_CODE: 'separate-code-key-for-testing-only-012345' } as unknown as Env;

async function seeded(state = 'active', isAdmin = false): Promise<{ db: PGliteLike; ctx: RequestContext; token: string }> {
  const db = await migrated();
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version) values
      ($1::uuid, 'sub-his', 'h@example.com', 'صاحب', 'active', true, 1),
      ($2::uuid, 'sub-c', 'c@example.com', 'عميل', $3, $4, 1)`,
    [HIS, CUSTOMER, state, isAdmin],
  );
  await db.query(
    `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
    [SESSION, CUSTOMER],
  );
  const { token } = await signSession({ sub: CUSTOMER, sid: SESSION, sv: 1 }, SECRET);
  return { db, ctx: { db: () => pgliteSql(db) } as unknown as RequestContext, token };
}

live('A-21: an empty sid', () => {
  it('is refused at the session, not carried into every later query', async () => {
    const { db, ctx } = await seeded();
    // A token whose sid is the empty string. The question was whether the API
    // accepted it and then queried with an empty id.
    const { token } = await signSession({ sub: CUSTOMER, sid: '', sv: 1 }, SECRET);
    await expect(
      requireSession(apiRequest('/v1/me', { token }), env, ctx),
    ).rejects.toMatchObject({ status: 401 });
    await db.close();
  });
});

live('A-36: a stale badge in consent or code', () => {
  it('a pending account cannot claim a code that belongs to another account', async () => {
    const { db, ctx, token } = await seeded('pendingApproval');
    // The badge item is about what the app shows; on the server the question is
    // whether a state the app calls "stale" can still act. A pending account with a
    // code for someone else must not claim anything.
    const hash = 'a'.repeat(64);
    await db.query(
      `insert into access_codes (account_id, code_hash, expires_at) values ($1::uuid, $2, now() + interval '1 day')`,
      [HIS, hash],
    );
    await expect(
      postClaimCode(apiRequest('/v1/auth/code', { token, body: { code: '123456' } }), env, ctx),
    ).rejects.toMatchObject({ status: 400 });
    await db.close();
  });
});

live('A-26: the investment-preview limit', () => {
  it('says what the limit is, instead of calling a large amount invalid', async () => {
    const { db, ctx, token } = await seeded();

    // Before: any amount over the cap fell into the same error as a negative one -
    // "enter a valid amount greater than zero" - which is misleading: the amount is
    // valid, it is simply above what the preview will price.
    // His decision, 22 December: no artificial ceiling, so the "above the limit"
    // answer belongs to the sanity bound, and an amount off the 25,000 step has its
    // own code and message. Both name the rule instead of "enter a valid amount".
    await expect(
      postInvestmentPreview(
        apiRequest('/v1/investment/preview', { token, body: { amount: 1_000_000_025, taxRate: 20 } }),
        env,
        ctx,
      ),
    ).rejects.toMatchObject({ status: 400, code: 'amount_above_limit' });
    await expect(
      postInvestmentPreview(
        apiRequest('/v1/investment/preview', { token, body: { amount: 100_000_001, taxRate: 20 } }),
        env,
        ctx,
      ),
    ).rejects.toMatchObject({ status: 400, code: 'amount_step' });
    await db.close();
  });
});

live('A-35: a suspended admin', () => {
  it('cannot administer anything', async () => {
    const { db, ctx, token } = await seeded('suspended', true);
    const session = await requireSession(apiRequest('/v1/me', { token }), env, ctx);
    // Before: requireAdmin asked only "is this account the admin", never "is it
    // suspended", so a suspended admin kept every admin route.
    expect(() => requireAdmin(session)).toThrow(
      expect.objectContaining({ status: 403 }),
    );
    await db.close();
  });
});
