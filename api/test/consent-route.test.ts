import { describe, expect, it, vi } from 'vitest';
import accountsSql from '../sql/001_accounts.sql?raw';
import appSettingsSql from '../sql/039_multi_account_switch.sql?raw';
import sessionsSql from '../sql/003_sessions_devices.sql?raw';
import consentSql from '../sql/008_consent.sql?raw';
import deletedBillsSql from '../sql/011_deleted_bill_exports.sql?raw';
import throttleSql from '../sql/006_auth_throttle.sql?raw';
import lookupSql from '../sql/016_auth_lookup.sql?raw';
import apiThrottleSql from '../sql/019_api_throttle.sql?raw';
import prefsSql from '../sql/022_notification_prefs.sql?raw';
import notificationWritersSql from '../sql/052_notification_writers.sql?raw';
import deviceIdentitySql from '../sql/034_device_identity.sql?raw';
import { postGoogle } from '../src/handlers/auth';
import { postConsent } from '../src/handlers/account';
import { signSession } from '../src/session';
import { postgresAccounts } from '../src/accounts';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';
import type { Sql } from '../src/db';

/**
 * خ٠١: the privacy notice is accepted once, the answer is stored with the
 * account, and the app can see it in the snapshot so it does not ask again.
 * A request without an explicit `accepted: true` stores nothing, so a stray or
 * empty call can never be read as consent.
 */
vi.mock('../src/google', () => ({
  verifyGoogleIdToken: async () => ({
    sub: 'admin-test', email: 'admin@example.invalid', emailVerified: true, name: 'مدير تجريبي',
  }),
}));

const PGLITE = '@electric-sql/pglite';
type PGliteLike = {
  exec(sql: string): Promise<unknown>;
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  close(): Promise<void>;
  transaction<T>(fn: (tx: PGliteLike) => Promise<T>): Promise<T>;
};
const module_ = (await import(/* @vite-ignore */ PGLITE).catch(() => null)) as
  | { PGlite: new () => PGliteLike }
  | null;
const PGlite = module_?.PGlite ?? null;
const live = PGlite ? describe : describe.skip;
if (!PGlite) console.log('pglite not installed: skipping the consent route check');

function shim(db: PGliteLike): Sql {
  const build = (strings: TemplateStringsArray, values: unknown[]) => {
    let text = strings[0] ?? '';
    values.forEach((value, index) => {
      text += `$${index + 1}${strings[index + 1] ?? ''}`;
    });
    return db.query(text, values).then((result) => result.rows as unknown[]);
  };
  const tag = ((strings: TemplateStringsArray, ...values: unknown[]) => build(strings, values)) as unknown as Sql;
  (tag as unknown as { unsafe: unknown }).unsafe = (text: string, values: unknown[] = []) =>
    db.query(text, values).then((result) => result.rows as unknown[]);
  (tag as unknown as { begin: unknown }).begin = (fn: (tx: Sql) => Promise<unknown>) =>
    db.transaction((tx) => fn(shim(tx)));
  return tag;
}

const SECRET = 'test-secret-not-the-real-one-0123456789';
const ACCOUNT = '55555555-5555-5555-5555-555555555555';
const SESSION = '66666666-6666-6666-6666-666666666666';
const env = { SESSION_SECRET: SECRET } as unknown as Env;

live('the consent route records the acceptance once', () => {
  it('stores consentAt, keeps it on a second call, and refuses an empty body', async () => {
    const db = new PGlite!();
    await db.exec(accountsSql);
    await db.exec(consentSql);
    await db.exec(sessionsSql);
  await db.exec(deviceIdentitySql);
    await db.exec(apiThrottleSql);
    await db.exec(prefsSql);
  await db.exec(notificationWritersSql);
  await db.exec(appSettingsSql);
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
       values ($1::uuid, 'sub-consent', 'a@example.com', 'مستخدم', 'active', false, 1)`,
      [ACCOUNT],
    );
    await db.query(
      `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
      [SESSION, ACCOUNT],
    );
    const sql = shim(db);
    const ctx = { db: () => sql } as unknown as RequestContext;
    const { token } = await signSession({ sub: ACCOUNT, sid: SESSION, sv: 1 }, SECRET);
    const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

    // Before accepting, the account says so plainly.
    const before = await postgresAccounts(sql).getById(ACCOUNT);
    expect(before?.consentAt).toBeNull();

    // A body that does not say yes is refused and writes nothing.
    await expect(
      postConsent(new Request('https://api.example.com/v1/account/consent', { method: 'POST', headers: auth, body: '{}' }), env, ctx),
    ).rejects.toMatchObject({ status: 400, code: 'consent_required' });
    expect((await postgresAccounts(sql).getById(ACCOUNT))?.consentAt).toBeNull();

    // An explicit acceptance is stored and returned.
    const response = await postConsent(
      new Request('https://api.example.com/v1/account/consent', {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ accepted: true }),
      }),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; consentAt: string };
    expect(body.ok).toBe(true);
    expect(Number.isNaN(Date.parse(body.consentAt))).toBe(false);
    const stored = await postgresAccounts(sql).getById(ACCOUNT);
    expect(stored?.consentAt).not.toBeNull();

    // A second acceptance keeps the first time: consent is recorded once.
    const again = await postConsent(
      new Request('https://api.example.com/v1/account/consent', {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ accepted: true }),
      }),
      env,
      ctx,
    );
    const againBody = (await again.json()) as { consentAt: string };
    expect(againBody.consentAt).toBe(body.consentAt);

    // And a request with no session cannot record consent for anyone.
    await expect(
      postConsent(
        new Request('https://api.example.com/v1/account/consent', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ accepted: true }),
        }),
        env,
        ctx,
      ),
    ).rejects.toMatchObject({ status: 401 });

    await db.close();
  });
});

live('Google sign-in consent', () => {
  it('does not create an account without consent and saves consent on the successful provision', async () => {
    const db = new PGlite!();
    try {
      await db.exec("create role bills_api");
      // 016: sign-in finds the account by subject through the one function
      // allowed outside a scoped transaction.
      for (const sql of [accountsSql, sessionsSql, deviceIdentitySql, consentSql, throttleSql, lookupSql, apiThrottleSql, prefsSql, notificationWritersSql, appSettingsSql]) await db.exec(sql);
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
      const ctx = { db: () => shim(db) } as unknown as RequestContext;
      const envForTest = { ...env, ADMIN_GOOGLE_SUB: 'admin-test' };
      const request = (accepted: boolean) => new Request('https://api.example.invalid/v1/auth/google', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ idToken: 'test-token', consentAccepted: accepted }),
      });
      await expect(postGoogle(request(false), envForTest, ctx)).rejects.toMatchObject({ code: 'consent_required' });
      expect((await db.query('select id from accounts')).rows).toHaveLength(0);
      const first = await postGoogle(request(true), envForTest, ctx);
      expect(first.status).toBe(200);
      const acceptedAt = (await first.json() as { account: { consentAt?: string } }).account.consentAt;
      expect(acceptedAt).toBeTruthy();
      const second = await postGoogle(request(false), envForTest, ctx);
      expect((await second.json() as { account: { consentAt?: string } }).account.consentAt).toBe(acceptedAt);
    } finally {
      await db.close();
    }
  });
});

live('private account export and deletion', () => {
  it('exports only the account’s data, verifies confirmation and deletes the account', async () => {
    const { getAccountExport, postDeleteAccount } = await import('../src/handlers/account');
    const db = new PGlite!();
    try {
      for (const sql of [accountsSql, sessionsSql, consentSql, deletedBillsSql, apiThrottleSql, prefsSql, notificationWritersSql, appSettingsSql]) await db.exec(sql);
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
      await db.exec('create table tbill_purchases (id integer primary key, account_id uuid references accounts(id) on delete cascade, created_on date, note text)');
      const other = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
      await db.query(`insert into accounts (id, google_sub, email, name, state)
        values ($1, 'admin-test', 'owner@example.invalid', 'المالك', 'active'),
          ($2, 'other', 'other@example.invalid', 'آخر', 'active')`, [ACCOUNT, other]);
      await db.query(`insert into sessions (id, account_id) values ($1, $2)`, [SESSION, ACCOUNT]);
      await db.query(`insert into tbill_purchases values (1, $1, now(), 'own bill'), (2, $2, now(), 'other bill')`, [ACCOUNT, other]);
      await db.query(`insert into access_codes (account_id, code_hash, expires_at) values ($1, 'hash-not-for-export', now())`, [ACCOUNT]);
      const ctx = { db: () => shim(db) } as unknown as RequestContext;
      const { token } = await signSession({ sub: ACCOUNT, sid: SESSION, sv: 1 }, SECRET);
      const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
      const exported = await getAccountExport(new Request('https://api.example.invalid/v1/account/export', { headers }), env, ctx);
      const text = await exported.text();
      expect(exported.headers.get('cache-control')).toBe('no-store');
      expect(text).toContain('own bill');
      for (const privateValue of ['other bill', 'other@example.invalid', 'hash-not-for-export', SESSION]) {
        expect(text).not.toContain(privateValue);
      }
      const deletion = (confirmation: string) => new Request('https://api.example.invalid/v1/account/delete', {
        method: 'POST', headers, body: JSON.stringify({ confirm: confirmation, idToken: 'test-token' }),
      });
      await expect(postDeleteAccount(deletion('NO'), env, ctx)).rejects.toMatchObject({ code: 'confirm_required' });
      expect((await postDeleteAccount(deletion('DELETE'), env, ctx)).status).toBe(200);
      expect((await db.query('select id from tbill_purchases order by id')).rows).toEqual([{ id: 2 }]);
      await expect(getAccountExport(new Request('https://api.example.invalid/v1/account/export', { headers }), env, ctx))
        .rejects.toMatchObject({ status: 401 });
    } finally {
      await db.close();
    }
  });
});
