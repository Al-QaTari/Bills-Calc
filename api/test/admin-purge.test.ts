import { describe, expect, it, vi } from 'vitest';
import accountsSql from '../sql/001_accounts.sql?raw';
import auditSql from '../sql/012_admin_audit.sql?raw';
import isolationSql from '../sql/004_isolation_policies.sql?raw';
import prefsSql from '../sql/022_notification_prefs.sql?raw';
import throttleSql from '../sql/019_api_throttle.sql?raw';
import renewalSql from '../sql/037_renewal_notice.sql?raw';
import consentSql from '../sql/008_consent.sql?raw';
import exportsSql from '../sql/011_deleted_bill_exports.sql?raw';
import lastRunSql from '../sql/015_last_run.sql?raw';
import telegramSql from '../sql/017_telegram_link.sql?raw';
import subscriptionSql from '../sql/036_subscription_log.sql?raw';
import snapshotSql from '../sql/049_snapshot_generation.sql?raw';
import purgeCountsSql from '../sql/067_purge_account_counts.sql?raw';
import stateBeforeBlockSql from '../sql/062_account_state_before_block.sql?raw';
import stateBeforeSuspendSql from '../sql/066_account_state_before_suspend.sql?raw';
import auditReadSql from '../sql/020_admin_audit_read.sql?raw';
import sessionsSql from '../sql/003_sessions_devices.sql?raw';
import narrowSessionCodeSql from '../sql/027_narrow_session_code_policies.sql?raw';
import codeGrantDaysSql from '../sql/030_code_grant_days.sql?raw';
import appSettingsSql from '../sql/039_multi_account_switch.sql?raw';
import { postPurgeAccount } from '../src/handlers/admin';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';
import type { Sql } from '../src/db';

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
if (!PGlite) console.log('pglite not installed: skipping the purge checks');

type Queryable = { query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> };

function makeShim(q: Queryable): Sql {
  const build = (strings: TemplateStringsArray, values: unknown[]) => {
    let text = strings[0] ?? '';
    values.forEach((value, index) => {
      text += `$${index + 1}${strings[index + 1] ?? ''}`;
    });
    return q.query(text, values).then((result) => result.rows as unknown[]);
  };
  const tag = ((strings: TemplateStringsArray, ...values: unknown[]) =>
    build(strings, values)) as unknown as Sql;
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
const SESSION = '99999999-9999-9999-9999-999999999999';
const USER_SESSION = '33333333-3333-3333-3333-333333333333';
const env = { SESSION_SECRET: SECRET } as unknown as Env;

/** The tables that hold something of one account, the way the handler names them. */
const OWNED: ReadonlyArray<readonly [string, string]> = [
  ['tbill_purchases', 'account_id'],
  ['sessions', 'account_id'],
  ['access_codes', 'account_id'],
  ['notifications', 'account_id'],
  ['subscription_log', 'account_id'],
  ['telegram_link_codes', 'account_id'],
  ['deleted_bill_exports', 'account_id'],
  ['calc_last_run', 'account_id'],
  ['snapshot_generation', 'account_id'],
];

async function seeded() {
  const db = new PGlite!();
  // The same schema the other admin tests seed, in the same order: accounts,
  // the columns requireSession reads (008 consent, 019 throttle, 022 prefs,
  // 037 renewal, 062/066 state), sessions, the audit table, then the role and
  // the isolation policies those later files reference.
  await db.exec(accountsSql);
  await db.exec(stateBeforeBlockSql);
  await db.exec(stateBeforeSuspendSql);
  await db.exec(renewalSql);
  await db.exec(throttleSql);
  await db.exec(prefsSql);
  await db.exec(consentSql);
  await db.exec(auditSql);
  await db.exec(auditReadSql);
  await db.exec(sessionsSql);
  await db.exec('create role bills_api; grant usage on schema public to bills_api;');
  await db.exec(isolationSql);
  await db.exec(narrowSessionCodeSql);
  await db.exec(codeGrantDaysSql);
  await db.exec(appSettingsSql);
  // The customer surface switch: the gate ships closed, and these routes are
  // behind it. Opened for the length of the test so the refusal under test is
  // the admin check and not the gate.
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
  // The tables this purge is about, each with the cascade the delete relies on.
  await db.exec(exportsSql);
  await db.exec(lastRunSql);
  await db.exec(telegramSql);
  await db.exec(subscriptionSql);
  await db.exec(snapshotSql);
  await db.exec(`create table if not exists tbill_purchases (
    id bigint primary key,
    account_id uuid references accounts(id) on delete cascade
  )`);
  // The counts are read through this function (067), so the hand-built schema needs
  // it too. The real-policy test next door is the one that proves it matters.
  await db.exec(purgeCountsSql);
  await db.query(`insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
    values ($1::uuid, 'sub-admin', 'a@example.com', 'مدير', 'active', true, 1)`, [ADMIN]);
  await db.query(`insert into accounts (id, google_sub, email, name, state, is_admin, session_version, telegram_chat_id)
    values ($1::uuid, 'sub-user', 'u@example.com', 'محمد القطري', 'active', false, 1, '123456')`, [USER]);
  await db.query(`insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`, [SESSION, ADMIN]);
  await db.query(`insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`, [USER_SESSION, USER]);
  // One row in every table that belongs to him.
  await db.query(`insert into tbill_purchases (id, account_id) values (1, $1::uuid)`, [USER]);
  await db.query(`insert into access_codes (account_id, code_hash, expires_at) values ($1::uuid, 'h', now() + interval '1 day')`, [USER]);
  await db.query(`insert into notifications (account_id, category, title, subtitle) values ($1::uuid, 'security', 'x', 'y')`, [USER]);
  await db.query(`insert into subscription_log (account_id, reason) values ($1::uuid, 'test')`, [USER]);
  await db.query(`insert into telegram_link_codes (code, account_id) values ('abc', $1::uuid)`, [USER]);
  await db.query(`insert into deleted_bill_exports (account_id, bill_id, row_data) values ($1::uuid, 2, '{}'::jsonb)`, [USER]);
  await db.query(`insert into calc_last_run (account_id, kind, inputs, result) values ($1::uuid, 'primary', '{}'::jsonb, '{}'::jsonb)`, [USER]);
  await db.query(`insert into snapshot_generation (account_id) values ($1::uuid)`, [USER]);

  const ctx = { db: () => shim(db) } as unknown as RequestContext;
  const { token } = await signSession({ sub: ADMIN, sid: SESSION, sv: 1 }, SECRET);
  const req = (path: string, method: string, body?: unknown, bearer = token) =>
    new Request(`https://api.example.com${path}`, {
      method,
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const rowsOwned = async () => {
    const out: Record<string, number> = {};
    for (const [table, column] of OWNED) {
      const r = await db.query<{ n: string }>(
        `select count(*)::text as n from ${table} where ${column} = $1::uuid`,
        [USER],
      );
      out[table] = Number(r.rows[0]?.n ?? 0);
    }
    return out;
  };
  const accountExists = async () =>
    (await db.query<{ n: string }>('select count(*)::text as n from accounts where id = $1::uuid', [USER]))
      .rows[0]!.n !== '0';
  return { db, ctx, req, rowsOwned, accountExists };
}

live('purging an account removes every row it owns', () => {
  it('deletes him, his bills and everything else, and says what went', async () => {
    const t = await seeded();
    const before = await t.rowsOwned();
    for (const [table] of OWNED) expect(before[table], `${table} seeded`).toBe(1);

    const response = await postPurgeAccount(
      t.req(`/v1/admin/accounts/${USER}/purge`, 'POST', { confirm: 'محمد القطري' }),
      env,
      USER,
      t.ctx,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; name: string; removed: Record<string, number> };
    expect(body.ok).toBe(true);
    expect(body.name).toBe('محمد القطري');
    expect(body.removed.bills).toBe(1);

    expect(await t.accountExists()).toBe(false);
    const after = await t.rowsOwned();
    for (const [table] of OWNED) expect(after[table], `${table} left a row behind`).toBe(0);
    await t.db.close();
  });

  it('a name typed wrong deletes nothing at all', async () => {
    const t = await seeded();
    // The handler throws; the route layer turns that into the 400 the screen shows.
    await expect(
      postPurgeAccount(
        t.req(`/v1/admin/accounts/${USER}/purge`, 'POST', { confirm: 'محمد' }),
        env,
        USER,
        t.ctx,
      ),
    ).rejects.toMatchObject({ code: 'confirm_name_mismatch' });
    expect(await t.accountExists()).toBe(true);
    const after = await t.rowsOwned();
    for (const [table] of OWNED) expect(after[table], `${table} must be untouched`).toBe(1);
    await t.db.close();
  });

  it('a customer cannot call it: 403', async () => {
    const t = await seeded();
    const customerToken = (
      await signSession({ sub: USER, sid: USER_SESSION, sv: 1 }, SECRET)
    ).token;
    await expect(
      postPurgeAccount(
        t.req(`/v1/admin/accounts/${USER}/purge`, 'POST', { confirm: 'محمد القطري' }, customerToken),
        env,
        USER,
        t.ctx,
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(await t.accountExists()).toBe(true);
    await t.db.close();
  });

  it('the owner account is refused, and so is his own', async () => {
    const t = await seeded();
    // The owner row itself: is_admin, so it is refused whatever the name typed.
    await expect(
      postPurgeAccount(
        t.req(`/v1/admin/accounts/${ADMIN}/purge`, 'POST', { confirm: 'مدير' }),
        env,
        ADMIN,
        t.ctx,
      ),
    ).rejects.toMatchObject({ code: 'cannot_delete_self' });
    const stillThere = await t.db.query<{ n: string }>(
      `select count(*)::text as n from accounts where id = $1::uuid`,
      [ADMIN],
    );
    expect(stillThere.rows[0]!.n).toBe('1');
    await t.db.close();
  });
});
