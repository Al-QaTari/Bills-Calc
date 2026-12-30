import { describe, expect, it, vi } from 'vitest';
import accountsSql from '../sql/001_accounts.sql?raw';
import auditSql from '../sql/012_admin_audit.sql?raw';
import isolationSql from '../sql/004_isolation_policies.sql?raw';
import narrowSessionCodeSql from '../sql/027_narrow_session_code_policies.sql?raw';
import codeGrantDaysSql from '../sql/030_code_grant_days.sql?raw';
import appSettingsSql from '../sql/039_multi_account_switch.sql?raw';
import consentSql from '../sql/008_consent.sql?raw';
import sessionsSql from '../sql/003_sessions_devices.sql?raw';
import prefsSql from '../sql/022_notification_prefs.sql?raw';
import renewalNoticeSql from '../sql/037_renewal_notice.sql?raw';
import feeSql from '../sql/013_fee_settings.sql?raw';
import feeSaleSql from '../sql/046_fee_settings_sale.sql?raw';
import apiThrottleSql from '../sql/019_api_throttle.sql?raw';
import snapshotGenerationSql from '../sql/049_snapshot_generation.sql?raw';
import stateBeforeBlockSql from '../sql/062_account_state_before_block.sql?raw';
import stateBeforeSuspendSql from '../sql/066_account_state_before_suspend.sql?raw';
import {
  patchSubscription,
  postApprove,
  postIssueCode,
  postReject,
  postResume,
  postSuspend,
} from '../src/handlers/admin';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';
import type { Sql } from '../src/db';

/**
 * Every admin path that both touches an account row and moves the snapshot
 * generation has to take the two locks in the same order.
 *
 * Approve and reissue used to bump the generation first and lock the accounts
 * row second, while reject, suspend, resume and the subscription edit lock the
 * row first and bump second. Two admin calls on one account could then take the
 * same two locks in opposite orders and deadlock (40P01), which the Worker has no
 * retry for and answers with a 500.
 *
 * The check is on the order the statements are issued in, recorded from the
 * transaction the handler really runs. PGlite is one connection, so this proves
 * the lock order rather than racing two transactions; a real race needs a server
 * with more than one connection.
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

type Queryable = { query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> };

function makeShim(q: Queryable, log?: string[]): Sql {
  const build = (strings: TemplateStringsArray, values: unknown[]) => {
    let text = strings[0] ?? '';
    values.forEach((value, index) => {
      text += `$${index + 1}${strings[index + 1] ?? ''}`;
    });
    return q.query(text, values).then((result) => result.rows as unknown[]);
  };
  const tag = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    if (log) {
      let text = strings[0] ?? '';
      values.forEach((value, index) => {
        text += `$${index + 1}${strings[index + 1] ?? ''}`;
      });
      log.push(text);
    }
    return build(strings, values);
  }) as unknown as Sql;
  (tag as unknown as { unsafe: unknown }).unsafe = (text: string, values: unknown[] = []) => {
    if (log) log.push(text);
    return q.query(text, values).then((result) => result.rows as unknown[]);
  };
  return tag;
}

function shim(db: PGliteLike, log?: string[]): Sql {
  const tag = makeShim(db, log);
  (tag as unknown as Record<string, unknown>).begin = (fn: (tx: Sql) => Promise<unknown>) =>
    db.transaction((tx: unknown) => fn(makeShim(tx as Queryable, log)));
  return tag;
}

vi.mock('../src/google', () => ({ verifyGoogleIdToken: async () => ({ sub: 'sub-admin' }) }));

const SECRET = 'test-secret-not-the-real-one-0123456789';
const ADMIN = '11111111-1111-1111-1111-111111111111';
const USER = '22222222-2222-2222-2222-222222222222';
const SESSION = '99999999-9999-9999-9999-999999999999';
const env = {
  SESSION_SECRET: SECRET,
  SECRET_CODE: 'separate-code-key-for-testing-only-012345',
  MULTI_ACCOUNT_ENABLED: '1',
  GOOGLE_CLIENT_ID: 'x',
} as unknown as Env;

async function seeded(userState: string) {
  const db = new PGlite!();
  await db.exec(accountsSql);
  // 062: reject and block record the state they interrupt, so the column has to be
  // here or the handler's update fails on this hand-built schema.
  await db.exec(stateBeforeBlockSql);
  await db.exec(stateBeforeSuspendSql);
  await db.exec(renewalNoticeSql);
  await db.exec(apiThrottleSql);
  await db.exec(prefsSql);
  await db.exec(consentSql);
  await db.exec(auditSql);
  await db.exec(sessionsSql);
  await db.exec('create table if not exists tbill_purchases (id bigint primary key)');
  await db.exec(feeSql);
  await db.exec(feeSaleSql);
  await db.exec('create role bills_api; grant usage on schema public to bills_api;');
  await db.exec(isolationSql);
  await db.exec(narrowSessionCodeSql);
  await db.exec(codeGrantDaysSql);
  await db.exec(appSettingsSql);
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
     values ($1::uuid, 'sub-admin', 'a@example.com', 'مدير', 'active', true, 1)`,
    [ADMIN],
  );
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
     values ($1::uuid, 'sub-user', 'u@example.com', 'مستخدم', $2, false, 1)`,
    [USER, userState],
  );
  await db.query(
    `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
    [SESSION, ADMIN],
  );
  // 049 last: the bump function the ordering is about.
  await db.exec(snapshotGenerationSql);
  const log: string[] = [];
  const ctx = { db: () => shim(db, log) } as unknown as RequestContext;
  const { token } = await signSession({ sub: ADMIN, sid: SESSION, sv: 1 }, SECRET);
  const req = (path: string, method: string, body?: unknown) =>
    new Request(`https://api.example.com${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { db, ctx, req, log };
}

function indexOf(log: string[], pattern: RegExp): number {
  return log.findIndex((sql) => pattern.test(sql));
}

function assertLockBeforeBump(log: string[], lock: RegExp, label: string) {
  const lockAt = indexOf(log, lock);
  const bumpAt = indexOf(log, /snapshot_generation_bump/);
  expect(lockAt, `${label}: مافيش قفل على صف الحساب`).toBeGreaterThanOrEqual(0);
  expect(bumpAt, `${label}: مافيش زيادة لرقم النسخة`).toBeGreaterThanOrEqual(0);
  expect(lockAt, `${label}: زيادة رقم النسخة سبقت قفل صف الحساب`).toBeLessThan(bumpAt);
}

live('every admin path locks the account row before it bumps the snapshot', () => {
  it('approve', async () => {
    const t = await seeded('pendingApproval');
    const response = await postApprove(
      t.req(`/v1/admin/requests/${USER}/approve`, 'POST', { grantDays: 30 }),
      env,
      USER,
      t.ctx,
    );
    expect(response.status).toBe(200);
    assertLockBeforeBump(t.log, /for update/i, 'approve');
    await t.db.close();
  });

  it('reissue a code', async () => {
    const t = await seeded('active');
    const response = await postIssueCode(
      t.req(`/v1/admin/accounts/${USER}/code`, 'POST', { grantDays: 30 }),
      env,
      USER,
      t.ctx,
    );
    expect(response.status).toBe(200);
    assertLockBeforeBump(t.log, /for update/i, 'reissue');
    await t.db.close();
  });

  it('reject', async () => {
    const t = await seeded('pendingApproval');
    expect((await postReject(t.req(`/v1/admin/requests/${USER}/reject`, 'POST'), env, USER, t.ctx)).status).toBe(200);
    assertLockBeforeBump(t.log, /update accounts/i, 'reject');
    await t.db.close();
  });

  it('suspend', async () => {
    const t = await seeded('active');
    expect((await postSuspend(t.req(`/v1/admin/accounts/${USER}/suspend`, 'POST'), env, USER, t.ctx)).status).toBe(200);
    assertLockBeforeBump(t.log, /update accounts/i, 'suspend');
    await t.db.close();
  });

  it('resume', async () => {
    const t = await seeded('suspended');
    expect((await postResume(t.req(`/v1/admin/accounts/${USER}/resume`, 'POST'), env, USER, t.ctx)).status).toBe(200);
    assertLockBeforeBump(t.log, /update accounts/i, 'resume');
    await t.db.close();
  });

  it('subscription edit', async () => {
    const t = await seeded('active');
    expect(
      (
        await patchSubscription(
          t.req(`/v1/admin/accounts/${USER}/subscription`, 'PATCH', { paidUntil: '2027-01-01' }),
          env,
          USER,
          t.ctx,
        )
      ).status,
    ).toBe(200);
    assertLockBeforeBump(t.log, /update accounts/i, 'subscription');
    await t.db.close();
  });
});
