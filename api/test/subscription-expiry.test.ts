import { describe, expect, it } from 'vitest';
import accountsSql from '../sql/001_accounts.sql?raw';
import appSettingsSql from '../sql/039_multi_account_switch.sql?raw';
import sessionsSql from '../sql/003_sessions_devices.sql?raw';
import consentSql from '../sql/008_consent.sql?raw';
import apiThrottleSql from '../sql/019_api_throttle.sql?raw';
import prefsSql from '../sql/022_notification_prefs.sql?raw';
import expirySql from '../sql/018_expire_lapsed_subscriptions.sql?raw';
import readOnlySql from '../sql/023_read_only_and_warning.sql?raw';
import feeSql from '../sql/013_fee_settings.sql?raw';
import feeSaleSql from '../sql/046_fee_settings_sale.sql?raw';
import lastRunSql from '../sql/015_last_run.sql?raw';
import { GRACE_DAYS, accountSummary, accessBlock, effectiveState, expireLapsedSubscriptions, isReadOnly, warnExpiringSubscriptions } from '../src/accounts';
import type { Account } from '../src/accounts';
import { getMe, requireReadable, requireWritable } from '../src/handlers/auth';
import { postBill, postPreview } from '../src/handlers/ledger';
import type { Session } from '../src/handlers/auth';
import { postMarkRead } from '../src/handlers/notifications';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';
import type { Sql } from '../src/db';

/**
 * Item 23: the subscription date is enforced, not only the stored state.
 *
 * CONTRACT.md promises that `paidUntil < today` is refused and that an account
 * whose date passed is `expired`. Before this, only the admin's own writes ever
 * set that state, so a lapsed customer kept reading everything.
 *
 * His own account is the case that must not break: it is created with no
 * paid_until at all, and the rule exempts an admin account outright so a date he
 * typed on himself can never lock him out of his own app.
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
if (!PGlite) console.log('pglite not installed: skipping the subscription-expiry checks');

type Queryable = { query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> };

function makeShim(q: Queryable): Sql {
  const tag = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    let text = strings[0] ?? '';
    values.forEach((value, index) => {
      text += `$${index + 1}${strings[index + 1] ?? ''}`;
    });
    return q.query(text, values).then((result) => result.rows as unknown[]);
  }) as unknown as Sql;
  (tag as unknown as { unsafe: unknown }).unsafe = (text: string, values: unknown[] = []) =>
    q.query(text, values).then((result) => result.rows as unknown[]);
  return tag;
}

function shim(db: PGliteLike): Sql {
  const tag = makeShim(db);
  (tag as unknown as Record<string, unknown>).begin = (fn: (tx: Sql) => Promise<unknown>) =>
    db.transaction((tx: unknown) => fn(makeShim(tx as Queryable)));
  return tag;
}

const SECRET = 'test-secret-not-the-real-one-0123456789';
const ADMIN = '11111111-1111-1111-1111-111111111111';
const USER = '22222222-2222-2222-2222-222222222222';
const ADMIN_SESSION = '99999999-9999-9999-9999-999999999999';
const USER_SESSION = '88888888-8888-8888-8888-888888888888';
const env = { SESSION_SECRET: SECRET, SECRET_CODE: 'separate-code-key-for-testing-only-012345' } as unknown as Env;

/** Far enough away that the test never depends on the day it runs. */
const LONG_AGO = '2020-01-01';
const FAR_AHEAD = '2099-01-01';

const account = (over: Partial<Account>): Account => ({
  id: USER,
  googleSub: 'sub-user',
  email: 'u@example.com',
  name: 'مستخدم',
  state: 'active',
  paidUntil: null,
  isAdmin: false,
  sessionVersion: 1,
  telegramChatId: null,
  consentAt: null,
  notifyMarket: true,
  notifyMaturity: true,
  ...over,
});

const asSession = (over: Partial<Account>): Session =>
  ({ claims: { sub: USER, sid: USER_SESSION, sv: 1, iat: 0, exp: 0 }, account: account(over), store: {} }) as unknown as Session;

describe('which state the guard and the app see', () => {
  it('keeps full access through the grace month, then goes read-only', () => {
    // paid_until 2026-11-01 + 30 days = 2026-12-01: still active before it.
    expect(effectiveState(account({ paidUntil: '2026-11-01' }), '2026-11-20')).toBe('active');
    expect(effectiveState(account({ paidUntil: '2026-11-01' }), '2026-12-01')).toBe('active');
    expect(effectiveState(account({ paidUntil: '2026-11-01' }), '2026-12-02')).toBe('readOnly');
    expect(GRACE_DAYS).toBe(30);
  });

  it('reads the pre-023 expired value as read-only, not as a lock', () => {
    expect(effectiveState(account({ state: 'expired', paidUntil: LONG_AGO }), '2026-12-14')).toBe('readOnly');
    expect(isReadOnly(account({ state: 'expired', paidUntil: LONG_AGO }), '2026-12-14')).toBe(true);
  });

  it('never lapses his own account by date', () => {
    expect(effectiveState(account({ isAdmin: true, paidUntil: LONG_AGO }), '2026-12-14')).toBe('active');
    expect(accessBlock(account({ isAdmin: true, paidUntil: LONG_AGO }), '2026-12-14').readOnlyFrom).toBeNull();
  });

  it('leaves a suspended or blocked account on its own answer', () => {
    expect(effectiveState(account({ state: 'suspended', paidUntil: LONG_AGO }), '2026-12-14')).toBe('suspended');
    expect(effectiveState(account({ state: 'blocked', paidUntil: LONG_AGO }), '2026-12-14')).toBe('blocked');
  });

  it('lets a read-only account read and refuses its writes with its own code', () => {
    const readOnly = asSession({ state: 'readOnly', paidUntil: LONG_AGO });
    expect(requireReadable(readOnly).id).toBe(USER);
    expect(() => requireWritable(readOnly)).toThrowError(/للقراءة فقط/);
    try {
      requireWritable(readOnly);
    } catch (error) {
      expect((error as { code?: string }).code).toBe('account_read_only');
    }
    // A paid account may write.
    expect(requireWritable(asSession({ paidUntil: FAR_AHEAD })).id).toBe(USER);
  });

  it('describes access in a block of its own, apart from writesEnabled', () => {
    const active = accessBlock(account({ paidUntil: '2026-12-01' }), '2026-11-20');
    expect(active).toEqual({ mode: 'readWrite', reason: null, readOnlyFrom: '2027-01-01' });
    const lapsed = accessBlock(account({ paidUntil: LONG_AGO }), '2026-12-14');
    expect(lapsed).toEqual({ mode: 'readOnly', reason: 'subscription', readOnlyFrom: null });
  });

  it('says read-only in the account block', () => {
    const summary = accountSummary(account({ state: 'readOnly', paidUntil: LONG_AGO }));
    expect(summary.state).toBe('readOnly');
    expect((summary.access as { mode: string }).mode).toBe('readOnly');
    expect(Number(summary.paidDaysLeft)).toBeLessThan(0);
  });
});

live('the route, and the nightly sweep', () => {
  async function seeded(state: string, paidUntil: string | null) {
    const db = new PGlite!();
    await db.exec(accountsSql);
    await db.exec(consentSql);
    await db.exec(apiThrottleSql);
  await db.exec(prefsSql);
    await db.exec(sessionsSql);
    await db.exec(expirySql);
    await db.exec(readOnlySql);
    // 015 references the ledger table; a stub is enough for the preview routes.
    await db.exec('create table if not exists tbill_purchases (id bigint primary key)');
    await db.exec(feeSql);
    await db.exec(feeSaleSql);
    await db.exec(lastRunSql);
    await db.exec(appSettingsSql);
    await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin, paid_until, session_version)
       values ($1::uuid, 'sub-admin', 'a@example.com', 'مدير', 'active', true, null, 1)`,
      [ADMIN],
    );
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin, paid_until, session_version)
       values ($1::uuid, 'sub-user', 'u@example.com', 'مستخدم', $2, false, $3::date, 1)`,
      [USER, state, paidUntil],
    );
    await db.query(
      `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
      [USER_SESSION, USER],
    );
    await db.query(
      `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
      [ADMIN_SESSION, ADMIN],
    );
    const ctx = { db: () => shim(db) } as unknown as RequestContext;
    const userToken = (await signSession({ sub: USER, sid: USER_SESSION, sv: 1 }, SECRET)).token;
    const adminToken = (await signSession({ sub: ADMIN, sid: ADMIN_SESSION, sv: 1 }, SECRET)).token;
    const req = (path: string, method: string, token: string, body?: unknown) =>
      new Request(`https://api.example.com${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    return { db, ctx, req, userToken, adminToken };
  }

  it('lets a read-only account keep reading its own data', async () => {
    const t = await seeded('active', LONG_AGO);
    // Marking notifications read is a read-side action: still allowed.
    const res = await postMarkRead(t.req('/v1/notifications/read', 'POST', t.userToken, {}), env, t.ctx);
    expect(res.status).toBe(200);
    await t.db.close();
  });

  it('lets the same account through once the date is in the future', async () => {
    const t = await seeded('active', FAR_AHEAD);
    const res = await postMarkRead(t.req('/v1/notifications/read', 'POST', t.userToken, {}), env, t.ctx);
    expect(res.status).toBe(200);
    await t.db.close();
  });

  it('tells /me the account is read-only, with the reason', async () => {
    const t = await seeded('active', LONG_AGO);
    const res = await getMe(t.req('/v1/me', 'GET', t.userToken), env, t.ctx);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      account: { state: string; access: { mode: string; reason: string | null } };
    };
    expect(body.account.state).toBe('readOnly');
    expect(body.account.access).toEqual({ mode: 'readOnly', reason: 'subscription', readOnlyFrom: null });
    await t.db.close();
  });

  it('never locks his own account out, whatever date it carries', async () => {
    const t = await seeded('active', LONG_AGO);
    await t.db.query(`update accounts set paid_until = $1::date where id = $2::uuid`, [LONG_AGO, ADMIN]);
    const res = await postMarkRead(t.req('/v1/notifications/read', 'POST', t.adminToken, {}), env, t.ctx);
    expect(res.status).toBe(200);
    await t.db.close();
  });

  it('moves the lapsed customer to expired and leaves him alone', async () => {
    const t = await seeded('active', LONG_AGO);
    await t.db.query(`update accounts set paid_until = $1::date where id = $2::uuid`, [LONG_AGO, ADMIN]);
    const moved = await expireLapsedSubscriptions(shim(t.db), '2026-12-14');
    expect(moved).toBe(1);
    const rows = (
      await t.db.query<{ id: string; state: string }>('select id::text as id, state from accounts order by email')
    ).rows;
    expect(rows).toEqual([
      { id: ADMIN, state: 'active' },
      { id: USER, state: 'readOnly' },
    ]);
    // Running it again finds nothing to do.
    expect(await expireLapsedSubscriptions(shim(t.db), '2026-12-14')).toBe(0);
    await t.db.close();
  });

  it('leaves a subscription inside its grace month alone', async () => {
    const t = await seeded('active', '2026-12-14');
    expect(await expireLapsedSubscriptions(shim(t.db), '2026-12-14')).toBe(0);
    // The last day of the grace month is still full access.
    expect(await expireLapsedSubscriptions(shim(t.db), '2027-01-13')).toBe(0);
    // The day after it, read-only.
    expect(await expireLapsedSubscriptions(shim(t.db), '2027-01-14')).toBe(1);
    await t.db.close();
  });

  it('warns the customer once, inside the app, and never his own account', async () => {
    const t = await seeded('active', '2026-12-14');
    await t.db.query(`update accounts set paid_until = $1::date where id = $2::uuid`, ['2026-12-14', ADMIN]);
    expect(await warnExpiringSubscriptions(shim(t.db), '2026-12-10')).toBe(1);
    const rows = await t.db.query<{ category: string; title: string; account_id: string }>(
      'select category, title, account_id::text as account_id from notifications',
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]!.account_id).toBe(USER);
    expect(rows.rows[0]!.category).toBe('account');
    expect(rows.rows[0]!.title).toContain('اشتراكك');
    // The same period is never warned twice, however often the sweep runs.
    expect(await warnExpiringSubscriptions(shim(t.db), '2026-12-11')).toBe(0);
    // A renewal (a new paid date) earns a new warning.
    await t.db.query(`update accounts set paid_until = '2027-01-14' where id = $1::uuid`, [USER]);
    expect(await warnExpiringSubscriptions(shim(t.db), '2027-01-10')).toBe(1);
    await t.db.close();
  });

  // A read-only account may calculate; it may not change the ledger.
    it('calculates, but leaves no last-run record', async () => {
      const t = await seeded('active', LONG_AGO);
      const res = await postPreview(
        t.req('/v1/ledger/preview', 'POST', t.userToken, {
          faceValue: 500000,
          yieldRate: 25.13,
          tenorDays: 91,
          taxRate: 20,
          issueDate: '2026-12-10',
        }),
        env,
        t.ctx,
      );
      expect(res.status).toBe(200);
      const runs = await t.db.query('select count(*)::int as n from calc_last_run');
      expect((runs.rows[0] as { n: number }).n).toBe(0);
      await t.db.close();
    });

    it('records the last run when the account is paid', async () => {
      const t = await seeded('active', FAR_AHEAD);
      const res = await postPreview(
        t.req('/v1/ledger/preview', 'POST', t.userToken, {
          faceValue: 500000,
          yieldRate: 25.13,
          tenorDays: 91,
          taxRate: 20,
          issueDate: '2026-12-10',
        }),
        env,
        t.ctx,
      );
      expect(res.status).toBe(200);
      const runs = await t.db.query('select count(*)::int as n from calc_last_run');
      expect((runs.rows[0] as { n: number }).n).toBe(1);
      await t.db.close();
    });

    it('is refused when it tries to add a bill, with its own code', async () => {
      const t = await seeded('active', LONG_AGO);
      await expect(
        postBill(
          t.req('/v1/ledger/bills', 'POST', t.userToken, {
            faceValue: 500000,
            yieldRate: 25.13,
            tenorDays: 91,
            taxRate: 20,
            issueDate: '2026-12-10',
          }),
          env,
          t.ctx,
        ),
      ).rejects.toMatchObject({ status: 403, code: 'account_read_only' });
      await t.db.close();
    });
});
