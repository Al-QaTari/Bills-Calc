import { describe, expect, it } from 'vitest';
import { apiRequest, migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import { postClaimCode } from '../src/handlers/auth';
import { assertGrantDays, hashCode } from '../src/codes';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * Item 11: a code grants the length he chose, and a lapsed customer can renew.
 *
 * Two defects, one cause. `postClaimCode` only accepted `pendingApproval` and the
 * literal state `expired`, so a customer whose grace month had ended - `readOnly`
 * since 023 - was told "already active" and could never renew. And the claim that
 * did go through set `state = 'active'` with `paid_until` untouched, so an account
 * could be active with no end date at all.
 *
 * Now the grant lives on the code: he issues one of eight lengths, from 30 days to
 * a year, and claiming that code extends the subscription by exactly that. A code
 * issued before the grant existed carries none, and claiming it is refused rather
 * than given a length nobody chose.
 */
const live = PGlite ? describe : describe.skip;

const ACCOUNT = '88888888-8888-4888-8888-888888888888';
const SESSION = '99999999-9999-4999-8999-999999999999';
const SESSION_SECRET = 'test-secret-not-the-real-one-0123456789';
const CODE_SECRET = 'separate-code-key-for-testing-only-012345';
const CODE = '123456';
const env = { SESSION_SECRET, SECRET_CODE: CODE_SECRET } as unknown as Env;

async function seeded(options: {
  state: string;
  paidUntil: string | null;
  grantDays: number | null;
}): Promise<{ db: PGliteLike; ctx: RequestContext; token: string; codeId: string }> {
  const db = await migrated();
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, paid_until, is_admin, session_version)
     values ($1::uuid, 'sub-8', 'c@example.com', 'عميل', $2, $3::date, false, 1)`,
    [ACCOUNT, options.state, options.paidUntil],
  );
  await db.query(
    `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
    [SESSION, ACCOUNT],
  );
  const hash = await hashCode(CODE, ACCOUNT, CODE_SECRET);
  const inserted = await db.query<{ id: string }>(
    `insert into access_codes (account_id, code_hash, expires_at, grant_days)
     values ($1::uuid, $2, now() + interval '1 day', $3::int) returning id::text as id`,
    [ACCOUNT, hash, options.grantDays],
  );
  const { token } = await signSession({ sub: ACCOUNT, sid: SESSION, sv: 1 }, SESSION_SECRET);
  return { db, ctx: { db: () => pgliteSql(db) } as unknown as RequestContext, token, codeId: inserted.rows[0]!.id };
}

async function accountRow(db: PGliteLike): Promise<{ state: string; paid_until: string | null }> {
  const rows = await db.query<{ state: string; paid_until: string | null }>(
    `select state, paid_until::text as paid_until from accounts where id = $1::uuid`,
    [ACCOUNT],
  );
  return rows.rows[0]!;
}

function daysFromToday(db: PGliteLike, days: number): Promise<string> {
  return db
    .query<{ d: string }>(`select (current_date + $1::int)::text as d`, [days])
    .then((r) => r.rows[0]!.d);
}

live('the grant on the code', () => {
  it('renews a readOnly account: active, with the granted date, not already_active', async () => {
    // The defect he reported: grace month over, account readOnly, code in hand.
    const { db, ctx, token } = await seeded({ state: 'readOnly', paidUntil: '2026-11-01', grantDays: 90 });

    const response = await postClaimCode(apiRequest('/v1/auth/code', { token, body: { code: CODE } }), env, ctx);
    expect(response.status).toBe(200);

    const after = await accountRow(db);
    expect(after.state).toBe('active');
    expect(after.paid_until).toBe(await daysFromToday(db, 90));
    await db.close();
  });

  it('a code issued for 180 days is redeemable and lands 180 days out', async () => {
    // The app offers six months; before the database knew the eight lengths the
    // server refused the value, so the chip could only ever fail.
    expect(assertGrantDays(180)).toBe(180);
    const { db, ctx, token } = await seeded({
      state: 'pendingApproval',
      paidUntil: null,
      grantDays: 180,
    });

    const response = await postClaimCode(
      apiRequest('/v1/auth/code', { token, body: { code: CODE } }),
      env,
      ctx,
    );
    expect(response.status).toBe(200);

    const after = await accountRow(db);
    expect(after.state).toBe('active');
    expect(after.paid_until).toBe(await daysFromToday(db, 180));
    await db.close();
  });

  it('gives a pending account the same grant on its first activation', async () => {
    const { db, ctx, token } = await seeded({ state: 'pendingApproval', paidUntil: null, grantDays: 30 });

    const response = await postClaimCode(apiRequest('/v1/auth/code', { token, body: { code: CODE } }), env, ctx);
    expect(response.status).toBe(200);

    const after = await accountRow(db);
    expect(after.state).toBe('active');
    expect(after.paid_until).toBe(await daysFromToday(db, 30));
    await db.close();
  });

  it('extends a subscription that still has time left instead of shortening it', async () => {
    const { db, ctx, token } = await seeded({ state: 'readOnly', paidUntil: '2026-12-20', grantDays: 365 });
    const before = await accountRow(db);

    await postClaimCode(apiRequest('/v1/auth/code', { token, body: { code: CODE } }), env, ctx);

    const after = await accountRow(db);
    expect(after.state).toBe('active');
    // 365 days from the later of today and the stored date, so the four days he
    // still had are not thrown away.
    const expected = await db
      .query<{ d: string }>(`select (greatest(current_date, date '2026-12-20') + 365)::text as d`)
      .then((r) => r.rows[0]!.d);
    expect(after.paid_until).toBe(expected);
    expect(after.paid_until! > before.paid_until!).toBe(true);
    await db.close();
  });

  it('refuses a code that carries no grant, loudly, and does not burn it', async () => {
    const { db, ctx, token, codeId } = await seeded({ state: 'readOnly', paidUntil: '2026-11-01', grantDays: null });

    await expect(
      postClaimCode(apiRequest('/v1/auth/code', { token, body: { code: CODE } }), env, ctx),
    ).rejects.toMatchObject({ status: 409, code: 'code_has_no_grant' });

    const after = await accountRow(db);
    expect(after.state).toBe('readOnly');
    const code = await db.query<{ used_at: string | null; attempts: number }>(
      `select used_at::text as used_at, attempts from access_codes where id = $1::uuid`,
      [codeId],
    );
    expect(code.rows[0]!.used_at).toBeNull();
    expect(Number(code.rows[0]!.attempts)).toBe(0);
    await db.close();
  });

  it('refuses an account that is active with time left', async () => {
    const { db, ctx, token } = await seeded({ state: 'active', paidUntil: '2027-06-01', grantDays: 30 });

    await expect(
      postClaimCode(apiRequest('/v1/auth/code', { token, body: { code: CODE } }), env, ctx),
    ).rejects.toMatchObject({ status: 400, code: 'already_active' });
    await db.close();
  });
});

describe('the grant he chooses', () => {
  it('accepts his eight lengths: 1, 2, 4, 6, 8 and 10 months, 90 and 365 days', () => {
    for (const days of [30, 60, 90, 120, 180, 240, 300, 365]) {
      expect(assertGrantDays(days)).toBe(days);
    }
    // A string off a form is the same value, not a second rule.
    expect(assertGrantDays('180')).toBe(180);
    expect(assertGrantDays('365')).toBe(365);
  });

  it('refuses anything else instead of rounding to a choice', () => {
    for (const bad of [45, 1, 0, -30, 366, 'abc', 30.5]) {
      expect(() => assertGrantDays(bad)).toThrow(/مدة التجديد/);
    }
  });

  it('refuses a missing grant rather than defaulting one', () => {
    expect(() => assertGrantDays(undefined)).toThrow(/اختر مدة التجديد/);
    expect(() => assertGrantDays(null)).toThrow(/اختر مدة التجديد/);
  });
});
