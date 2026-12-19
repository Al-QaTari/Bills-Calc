import { afterEach, describe, expect, it, vi } from 'vitest';
import accountsSql from '../sql/001_accounts.sql?raw';
import appSettingsSql from '../sql/039_multi_account_switch.sql?raw';
import consentSql from '../sql/008_consent.sql?raw';
import sessionsSql from '../sql/003_sessions_devices.sql?raw';
import apiThrottleSql from '../sql/019_api_throttle.sql?raw';
import prefsSql from '../sql/022_notification_prefs.sql?raw';
import { postgresAccounts } from '../src/accounts';
import { getNotificationPrefs, patchNotificationPrefs } from '../src/handlers/notifications';
import { postTelegramSelfTest } from '../src/handlers/telegram';
import { sendAccountAlert } from '../src/telegram';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';
import type { Sql } from '../src/db';

/**
 * Per-account notification preferences (sql/022).
 *
 * The switch has to be real on the server: with `market` off, the send path must
 * make no call to Telegram at all, not a call that decides later. These checks
 * pin the stored value, the shape the app reads, and the refusal at the sender.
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
if (!PGlite) console.log('pglite not installed: skipping the notification-preference checks');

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
const ACCOUNT = '22222222-2222-2222-2222-222222222222';
const SESSION = '88888888-8888-8888-8888-888888888888';
const env = {
  SESSION_SECRET: SECRET,
  SECRET_CODE: 'separate-code-key-for-testing-only-012345',
  TELEGRAM_BOT_TOKEN: 'bot-token',
} as unknown as Env;

afterEach(() => {
  vi.unstubAllGlobals();
});

live('reading and setting the two switches', () => {
  async function seeded() {
    const db = new PGlite!();
    await db.exec(accountsSql);
    await db.exec(consentSql);
    await db.exec(sessionsSql);
    await db.exec(apiThrottleSql);
    await db.exec(prefsSql);
  await db.exec(appSettingsSql);
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin, session_version, telegram_chat_id)
       values ($1::uuid, 'sub-user', 'u@example.com', 'مستخدم', 'active', false, 1, '555')`,
      [ACCOUNT],
    );
    await db.query(
      `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
      [SESSION, ACCOUNT],
    );
    const sql = shim(db);
    const ctx = { db: () => sql } as unknown as RequestContext;
    const { token } = await signSession({ sub: ACCOUNT, sid: SESSION, sv: 1 }, SECRET);
    const req = (method: string, body?: unknown) =>
      new Request('https://api.example.com/v1/account/notifications/prefs', {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    return { db, sql, ctx, req };
  }

  it('starts with both kinds on', async () => {
    const t = await seeded();
    const res = await getNotificationPrefs(t.req('GET'), env, t.ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ market: true, maturity: true });
    await t.db.close();
  });

  it('sets one switch and leaves the other alone, and answers with what is stored', async () => {
    const t = await seeded();
    const off = await patchNotificationPrefs(t.req('PATCH', { market: false }), env, t.ctx);
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({ market: false, maturity: true });
    const stored = await t.db.query<{ notify_market: boolean; notify_maturity: boolean }>(
      'select notify_market, notify_maturity from accounts where id = $1::uuid',
      [ACCOUNT],
    );
    expect(stored.rows[0]).toEqual({ notify_market: false, notify_maturity: true });

    const back = await patchNotificationPrefs(t.req('PATCH', { maturity: false }), env, t.ctx);
    expect(await back.json()).toEqual({ market: false, maturity: false });
    await t.db.close();
  });

  it('refuses a body that sets nothing, and a value that is not a boolean', async () => {
    const t = await seeded();
    await expect(patchNotificationPrefs(t.req('PATCH', {}), env, t.ctx)).rejects.toMatchObject({
      status: 400,
      code: 'invalid_input',
    });
    await expect(
      patchNotificationPrefs(t.req('PATCH', { market: 'no' }), env, t.ctx),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_input' });
    await t.db.close();
  });
});

live('the send path obeys the switch', () => {
  async function accountWith(prefs: { market: boolean; maturity: boolean }) {
    const db = new PGlite!();
    await db.exec(accountsSql);
    await db.exec(consentSql);
    await db.exec(sessionsSql);
    await db.exec(apiThrottleSql);
    await db.exec(prefsSql);
  await db.exec(appSettingsSql);
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin, session_version,
                             telegram_chat_id, notify_market, notify_maturity)
       values ($1::uuid, 'sub-user', 'u@example.com', 'مستخدم', 'active', false, 1, '555', $2, $3)`,
      [ACCOUNT, prefs.market, prefs.maturity],
    );
    await db.query(
      `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
      [SESSION, ACCOUNT],
    );
    const sql = shim(db);
    const account = (await postgresAccounts(sql).getById(ACCOUNT))!;
    return { db, sql, account };
  }

  it('sends nothing at all when that kind is off', async () => {
    const t = await accountWith({ market: false, maturity: true });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const result = await sendAccountAlert(env, t.account, 'market', 'تنبيه عائد');
    expect(result).toEqual({ sent: false, messageId: null, skipped: 'preference' });
    expect(fetchMock).not.toHaveBeenCalled();
    await t.db.close();
  });

  it('sends the other kind, which is still on', async () => {
    const t = await accountWith({ market: false, maturity: true });
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, result: { message_id: 11 } }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const result = await sendAccountAlert(env, t.account, 'maturity', 'تنبيه استحقاق');
    expect(result).toEqual({ sent: true, messageId: 11 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await t.db.close();
  });

  it('always sends account messages, even with both switches off', async () => {
    const t = await accountWith({ market: false, maturity: false });
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, result: { message_id: 12 } }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    // The test message a customer asks for is kind 'account', so no switch stops it.
    const res = await postTelegramSelfTest(
      new Request('https://api.example.com/v1/account/telegram/test', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${(await signSession({ sub: ACCOUNT, sid: SESSION, sv: 1 }, SECRET)).token}`,
        },
      }),
      env,
      { db: () => t.sql } as unknown as RequestContext,
    );
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await t.db.close();
  });
});
