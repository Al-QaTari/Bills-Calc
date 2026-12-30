import { afterEach, describe, expect, it, vi } from 'vitest';
import accountsSql from '../sql/001_accounts.sql?raw';
import stateBeforeBlockSql from '../sql/062_account_state_before_block.sql?raw';
import stateBeforeSuspendSql from '../sql/066_account_state_before_suspend.sql?raw';
import auditSql from '../sql/012_admin_audit.sql?raw';
import auditReadSql from '../sql/020_admin_audit_read.sql?raw';
import isolationSql from '../sql/004_isolation_policies.sql?raw';
import narrowSessionCodeSql from '../sql/027_narrow_session_code_policies.sql?raw';
import codeGrantDaysSql from '../sql/030_code_grant_days.sql?raw';
import appSettingsSql from '../sql/039_multi_account_switch.sql?raw';
import consentSql from '../sql/008_consent.sql?raw';
import sessionsSql from '../sql/003_sessions_devices.sql?raw';
import { postLogout, requireSession } from '../src/handlers/auth';
import feeSql from '../sql/013_fee_settings.sql?raw';
import feeSaleSql from '../sql/046_fee_settings_sale.sql?raw';
import apiThrottleSql from '../sql/019_api_throttle.sql?raw';
import prefsSql from '../sql/022_notification_prefs.sql?raw';
import renewalNoticeSql from '../sql/037_renewal_notice.sql?raw';
import { patchSubscription, postApprove, postIssueCode, postReject, postResume, postSuspend } from '../src/handlers/admin';
import { getAuditLog } from '../src/handlers/admin';
import { postTelegramSelfTest } from '../src/handlers/telegram';
import { postRemind } from '../src/handlers/admin';
import { getFees, postFees, postFeesPreview } from '../src/handlers/fees';
import { signSession } from '../src/session';
import { effectiveState, type Account } from '../src/accounts';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';
import type { Sql } from '../src/db';

/**

 */
const PGLITE = '@electric-sql/pglite';
type PGliteLike = {
  exec(sql: string): Promise<unknown>;
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};
const module_ = (await import(/* @vite-ignore */ PGLITE).catch(() => null)) as
  | { PGlite: new () => PGliteLike }
  | null;
const PGlite = module_?.PGlite ?? null;
const live = PGlite ? describe : describe.skip;
if (!PGlite) console.log('pglite not installed: skipping the body-reading checks');

type Queryable = { query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> };

function makeShim(q: Queryable): Sql {
  const build = (strings: TemplateStringsArray, values: unknown[]) => {
    let text = strings[0] ?? '';
    values.forEach((value, index) => {
      text += `$${index + 1}${strings[index + 1] ?? ''}`;
    });
    return q.query(text, values).then((result) => result.rows as unknown[]);
  };
  const tag = ((strings: TemplateStringsArray, ...values: unknown[]) => build(strings, values)) as unknown as Sql;
  (tag as unknown as { unsafe: unknown }).unsafe = (text: string, values: unknown[] = []) =>
    q.query(text, values).then((result) => result.rows as unknown[]);
  return tag;
}

/** The transaction the account-scoped helpers need, on PGlite's own. */
function shim(db: PGliteLike): Sql {
  const tag = makeShim(db);
  (tag as unknown as Record<string, unknown>).begin = (fn: (tx: Sql) => Promise<unknown>) =>
    db.transaction((tx: unknown) => fn(makeShim(tx as Queryable)));
  return tag;
}


vi.mock('../src/google', () => ({ verifyGoogleIdToken: async () => ({ sub: 'sub-admin' }) }));

/** أ٣: one audit row per admin action, written in the same transaction as the change. */
const SECRET = 'test-secret-not-the-real-one-0123456789';
const ADMIN = '11111111-1111-1111-1111-111111111111';
const USER = '22222222-2222-2222-2222-222222222222';
const SESSION = '99999999-9999-9999-9999-999999999999';
const env = { SESSION_SECRET: SECRET, SECRET_CODE: 'separate-code-key-for-testing-only-012345', MULTI_ACCOUNT_ENABLED: '1', GOOGLE_CLIENT_ID: 'x' } as unknown as Env;

async function seeded(userState: string, paidUntil: string | null = null) {
  const db = new PGlite!();
  await db.exec(accountsSql);
  await db.exec(stateBeforeBlockSql);
  await db.exec(stateBeforeSuspendSql);
  await db.exec(renewalNoticeSql);
  await db.exec(apiThrottleSql);
  await db.exec(prefsSql);
  await db.exec(consentSql);
  await db.exec(auditSql);
  await db.exec(auditReadSql);
  await db.exec(sessionsSql);
  await db.exec('create table if not exists tbill_purchases (id bigint primary key)');
  await db.exec(feeSql);
  await db.exec(feeSaleSql);
  // 027 last: its policies name the API role, it calls app_account_id() from 004,
  // and its functions read sessions.revoked_at, which 003 adds.
  await db.exec('create role bills_api; grant usage on schema public to bills_api;');
  await db.exec(isolationSql);
  await db.exec(narrowSessionCodeSql);
  await db.exec(codeGrantDaysSql);
  // The customer surface switch: this file drives admin routes that create and
  // activate a second account, so the gate is open for the length of the test.
  await db.exec(appSettingsSql);
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
  await db.query(`insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
    values ($1::uuid, 'sub-admin', 'a@example.com', 'مدير', 'active', true, 1)`, [ADMIN]);
  await db.query(`insert into accounts (id, google_sub, email, name, state, is_admin, session_version, paid_until)
    values ($1::uuid, 'sub-user', 'u@example.com', 'مستخدم', $2, false, 1, $3::date)`, [USER, userState, paidUntil]);
  await db.query(`insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`, [SESSION, ADMIN]);
  const ctx = { db: () => shim(db) } as unknown as RequestContext;
  const { token } = await signSession({ sub: ADMIN, sid: SESSION, sv: 1 }, SECRET);
  const req = (path: string, method: string, body?: unknown) =>
    new Request(`https://api.example.com${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const rows = async () =>
    (await db.query<{ actor_id: string; action: string; target_id: string | null }>(
      'select actor_id, action, target_id from admin_audit order by id')).rows;
  return { db, ctx, req, rows };
}

/**
 * 066: a suspension remembers what it interrupted.
 *
 * `postSuspend` used to overwrite `state` and keep nothing, so `postResume` guessed
 * from `paid_until`: a signup that was never approved came back 'active', and a
 * customer inside the grace month came back 'expired' - which `effectiveState`
 * reads as read-only, so the rest of the grace month vanished. 062 fixed exactly
 * this for a block; these three are the same three answers for a suspension.
 */
live('a suspension remembers what it interrupted (066)', () => {
  const stateOf = async (db: { query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> }) =>
    (await db.query<{ state: string }>('select state from accounts where id = $1::uuid', [USER])).rows[0]!.state;

  const suspendThenResume = async (t: Awaited<ReturnType<typeof seeded>>) => {
    expect((await postSuspend(t.req(`/v1/admin/accounts/${USER}/suspend`, 'POST'), env, USER, t.ctx)).status).toBe(200);
    expect(await stateOf(t.db)).toBe('suspended');
    expect((await postResume(t.req(`/v1/admin/accounts/${USER}/resume`, 'POST'), env, USER, t.ctx)).status).toBe(200);
    return stateOf(t.db);
  };

  it('a signup that was never approved comes back pending, not active', async () => {
    const t = await seeded('pendingApproval');
    expect(await suspendThenResume(t)).toBe('pendingApproval');
    await t.db.close();
  });

  it('a customer inside the grace month keeps the rest of it', async () => {
    // Three days past the paid date, well inside the thirty-day grace.
    const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
    const t = await seeded('active', threeDaysAgo);
    expect(await suspendThenResume(t)).toBe('active');
    await t.db.close();
  });

  it('a customer past the grace month resumes active and reads read-only', async () => {
    // The state comes back as it was - the suspension did not lapse them - and the
    // date is what makes the account read-only, exactly as it would have been
    // without the suspension. Writing 'expired' here instead would have been the
    // same answer by luck, and the wrong one inside the grace month.
    const t = await seeded('active', '2020-01-01');
    expect(await suspendThenResume(t)).toBe('active');
    expect(
      effectiveState({ state: 'active', isAdmin: false, paidUntil: '2020-01-01' } as unknown as Account),
    ).toBe('readOnly');
    await t.db.close();
  });
});

live('every admin action leaves one audit row', () => {
  it('approve', async () => {
    const t = await seeded('pendingApproval');
    // Approval now carries the grant: an activated account is never left without
    // a paid_until, so the admin names the length when he approves.
    expect(
      (await postApprove(t.req(`/v1/admin/requests/${USER}/approve`, 'POST', { grantDays: 30 }), env, USER, t.ctx))
        .status,
    ).toBe(200);
    expect(await t.rows()).toEqual([{ actor_id: ADMIN, action: 'request_approved', target_id: USER }]);
    await t.db.close();
  });
  it('reject', async () => {
    const t = await seeded('pendingApproval');
    expect((await postReject(t.req(`/v1/admin/requests/${USER}/reject`, 'POST'), env, USER, t.ctx)).status).toBe(200);
    expect(await t.rows()).toEqual([{ actor_id: ADMIN, action: 'request_rejected', target_id: USER }]);
    await t.db.close();
  });
  it('suspend', async () => {
    const t = await seeded('active');
    expect((await postSuspend(t.req(`/v1/admin/accounts/${USER}/suspend`, 'POST'), env, USER, t.ctx)).status).toBe(200);
    expect(await t.rows()).toEqual([{ actor_id: ADMIN, action: 'account_suspended', target_id: USER }]);
    await t.db.close();
  });
  it('resume', async () => {
    const t = await seeded('suspended');
    expect((await postResume(t.req(`/v1/admin/accounts/${USER}/resume`, 'POST'), env, USER, t.ctx)).status).toBe(200);
    expect(await t.rows()).toEqual([{ actor_id: ADMIN, action: 'account_resumed', target_id: USER }]);
    await t.db.close();
  });
  it('subscription change', async () => {
    const t = await seeded('active');
    const res = await patchSubscription(t.req(`/v1/admin/accounts/${USER}/subscription`, 'PATCH', { paidUntil: '2099-01-01' }), env, USER, t.ctx);
    expect(res.status).toBe(200);
    expect(await t.rows()).toEqual([{ actor_id: ADMIN, action: 'subscription_updated', target_id: USER }]);
    await t.db.close();
  });
  it('fee change', async () => {
    const t = await seeded('active');
    const res = await postFees(t.req('/v1/admin/fees', 'POST', {
      effectiveOn: '2099-01-01', purchaseRate: 0.00003, redemptionRate: 0.001, custodyAnnualRate: 0.0002,
      purchaseCap: 1000, redemptionCap: 1000, saleRate: 0.0005, saleMin: 50, saleMax: 1000,
      idToken: 'x' }), env, t.ctx);
    expect(res.status).toBe(201);
    expect(await t.rows()).toEqual([{ actor_id: ADMIN, action: 'fee_settings_added', target_id: null }]);
    await t.db.close();
  });
  it('a mistyped rate is corrected, and the correction is audited', async () => {
    const t = await seeded('active');
    const body = {
      effectiveOn: '2099-02-01', purchaseRate: 0.00003, redemptionRate: 0.001, custodyAnnualRate: 0.0002,
      purchaseCap: 1000, redemptionCap: 1000, saleRate: 0.0005, saleMin: 50, saleMax: 1000, idToken: 'x',
    };
    expect((await postFees(t.req('/v1/admin/fees', 'POST', body), env, t.ctx)).status).toBe(201);
    // The same date again, with the rate he meant.
    const fixed = { ...body, saleRate: 0.000025, saleMin: 0, saleMax: 1000 };
    expect((await postFees(t.req('/v1/admin/fees', 'POST', fixed), env, t.ctx)).status).toBe(201);
    const row = await t.db.query<{ sale_rate: string }>(
      `select sale_rate::text as sale_rate from bill_fee_settings where effective_on = '2099-02-01'`,
    );
    expect(row.rows).toHaveLength(1);
    expect(Number(row.rows[0]!.sale_rate)).toBeCloseTo(0.000025, 9);
    expect(await t.rows()).toEqual([
      { actor_id: ADMIN, action: 'fee_settings_added', target_id: null },
      { actor_id: ADMIN, action: 'fee_settings_corrected', target_id: null },
    ]);
    await t.db.close();
  });

  it('a refused action leaves no row', async () => {
    const t = await seeded('active');
    await expect(postReject(t.req(`/v1/admin/requests/${USER}/reject`, 'POST'), env, USER, t.ctx)).rejects.toMatchObject({ status: 404 });
    expect(await t.rows()).toEqual([]);
    await t.db.close();
  });
});

live('fee history and impact preview', () => {
  it('lists past effective dates and previews the change without writing', async () => {
    const t = await seeded('active');
    await t.db.exec(`insert into bill_fee_settings values ('2026-01-01', .0001, .002, .0003, 500, 500, .0005, 50, 1000)`);
    const list = (await (await getFees(t.req('/v1/admin/fees', 'GET'), env, t.ctx)).json()) as { history: { effectiveOn: string }[] };
    expect(list.history.map((row) => row.effectiveOn)).toEqual(['2026-01-01', '1900-01-01']);
    const res = await postFeesPreview(t.req('/v1/admin/fees/preview', 'POST', {
      effectiveOn: '2099-01-01', purchaseRate: 0.0002, redemptionRate: 0.002, custodyAnnualRate: 0.0003,
      purchaseCap: 500, redemptionCap: 500, saleRate: 0.0005, saleMin: 50, saleMax: 1000,
      faceValue: 100000, tenorDays: 91 }), env, t.ctx);
    const body = (await res.json()) as { inForce: { fees: { purchase: number; sale: number } }; proposed: { fees: { purchase: number; sale: number } } };
    expect(body.inForce.fees.purchase).toBe(10);
    expect(body.proposed.fees.purchase).toBe(20);
    // The preview covers the secondary calculator's commission too: 0.05% of
    // 100,000 is 50, which is exactly the floor.
    expect(body.inForce.fees.sale).toBe(50);
    expect(body.proposed.fees.sale).toBe(50);
    const count = await t.db.query<{ n: number }>('select count(*)::int as n from bill_fee_settings');
    expect(count.rows[0]!.n).toBe(2);
    await t.db.close();
  });
});

afterEach(() => { vi.unstubAllGlobals(); });

live('Telegram from the app (ب٨)', () => {
  const tgEnv = { ...env, TELEGRAM_BOT_TOKEN: 'bot-token' } as unknown as Env;

  it('the admin reminder sends the subscription date of that account to its chat', async () => {
    const t = await seeded('active');
    await t.db.query(`update accounts set telegram_chat_id = '777', paid_until = '2027-01-31' where id = $1::uuid`, [USER]);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, result: { message_id: 9 } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const res = await postRemind(t.req(`/v1/admin/accounts/${USER}/remind`, 'POST'), tgEnv, USER, t.ctx);
    expect(res.status).toBe(200);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const sent = JSON.parse(String(init.body)) as { chat_id: string; text: string };
    expect(sent.chat_id).toBe('777');
    expect(sent.text).toContain('31/01/2027');
    await t.db.close();
  });

  it('the reminder says so when the account has no linked chat, and sends nothing', async () => {
    const t = await seeded('active');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(postRemind(t.req(`/v1/admin/accounts/${USER}/remind`, 'POST'), tgEnv, USER, t.ctx)).rejects.toMatchObject({ status: 409, code: 'telegram_not_linked' });
    expect(fetchMock).not.toHaveBeenCalled();
    await t.db.close();
  });

  it('an account can send itself a test message, to its own chat only', async () => {
    const t = await seeded('active');
    await t.db.query(`update accounts set telegram_chat_id = '555' where id = $1::uuid`, [ADMIN]);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, result: { message_id: 3 } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const res = await postTelegramSelfTest(t.req('/v1/account/telegram/test', 'POST'), tgEnv, t.ctx);
    expect(res.status).toBe(200);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((JSON.parse(String(init.body)) as { chat_id: string }).chat_id).toBe('555');
    await t.db.close();
  });
});

/**
 * Item 31: the audit table was write-only. sql/012 granted insert and no read,
 * and no route existed, so nobody could ever see what the admin did. These
 * checks pin the read side: newest first, actor and target resolved, admin only,
 * and paging that never repeats a row.
 */
live('reading the audit trail', () => {
  const log = (t: Awaited<ReturnType<typeof seeded>>, token?: string) =>
    getAuditLog(
      new Request('https://api.example.com/v1/admin/audit', {
        headers: token ? { authorization: `Bearer ${token}` } : { authorization: t.req('/v1/me', 'GET').headers.get('authorization') ?? '' },
      }),
      env,
      t.ctx,
    );

  it('returns the row an action left, with both emails resolved', async () => {
    const t = await seeded('active');
    await postSuspend(t.req(`/v1/admin/accounts/${USER}/suspend`, 'POST'), env, USER, t.ctx);
    const res = await log(t);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rows: Record<string, unknown>[]; nextBefore: string | null };
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0]).toMatchObject({
      action: 'account_suspended',
      actorId: ADMIN,
      actorEmail: 'a@example.com',
      targetId: USER,
      targetEmail: 'u@example.com',
    });
    expect(typeof body.rows[0]!.id).toBe('string');
    expect(typeof body.rows[0]!.happenedAt).toBe('string');
    expect(body.nextBefore).toBeNull();
    await t.db.close();
  });

  it('pages newest first with before, and never repeats a row', async () => {
    const t = await seeded('active');
    await postSuspend(t.req(`/v1/admin/accounts/${USER}/suspend`, 'POST'), env, USER, t.ctx);
    await postResume(t.req(`/v1/admin/accounts/${USER}/resume`, 'POST'), env, USER, t.ctx);
    const first = (await (await log(t, undefined)).json()) as { rows: { id: string; action: string }[]; nextBefore: string | null };
    expect(first.rows.map((row) => row.action)).toEqual(['account_resumed', 'account_suspended']);
    const page = (await (
      await getAuditLog(
        new Request(`https://api.example.com/v1/admin/audit?limit=1`, {
          headers: { authorization: t.req('/v1/me', 'GET').headers.get('authorization') ?? '' },
        }),
        env,
        t.ctx,
      )
    ).json()) as { rows: { id: string; action: string }[]; nextBefore: string | null };
    expect(page.rows.map((row) => row.action)).toEqual(['account_resumed']);
    expect(page.nextBefore).toBe(page.rows[0]!.id);
    const older = (await (
      await getAuditLog(
        new Request(`https://api.example.com/v1/admin/audit?limit=1&before=${page.nextBefore}`, {
          headers: { authorization: t.req('/v1/me', 'GET').headers.get('authorization') ?? '' },
        }),
        env,
        t.ctx,
      )
    ).json()) as { rows: { action: string }[] };
    expect(older.rows.map((row) => row.action)).toEqual(['account_suspended']);
    await t.db.close();
  });

  it('is refused for a customer, not only hidden', async () => {
    const t = await seeded('active');
    await t.db.query(
      `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
      ['77777777-7777-7777-7777-777777777777', USER],
    );
    const { token } = await signSession({ sub: USER, sid: '77777777-7777-7777-7777-777777777777', sv: 1 }, SECRET);
    await expect(log(t, token)).rejects.toMatchObject({ status: 403, code: 'not_admin' });
    await t.db.close();
  });

  it('refuses a before that is not a row id', async () => {
    const t = await seeded('active');
    await expect(
      getAuditLog(
        new Request('https://api.example.com/v1/admin/audit?before=drop', {
          headers: { authorization: t.req('/v1/me', 'GET').headers.get('authorization') ?? '' },
        }),
        env,
        t.ctx,
      ),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_input' });
    await t.db.close();
  });
});
