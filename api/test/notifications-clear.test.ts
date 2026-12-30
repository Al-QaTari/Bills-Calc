import { describe, expect, it } from 'vitest';
import accountsSql from '../sql/001_accounts.sql?raw';
import consentSql from '../sql/008_consent.sql?raw';
import sessionsSql from '../sql/003_sessions_devices.sql?raw';
import apiThrottleSql from '../sql/019_api_throttle.sql?raw';
import phoneAlertTestSql from '../sql/060_phone_alert_test.sql?raw';
import prefsSql from '../sql/022_notification_prefs.sql?raw';
import appSettingsSql from '../sql/039_multi_account_switch.sql?raw';
import { postClear, postMarkRead, postPhoneAlertTested } from '../src/handlers/notifications';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';
import type { Sql } from '../src/db';

/**
 * Clearing notifications (28 December, «مش قادر اعمل ازاله للاشعارات»).
 *
 * The panel could mark a notification read and the row stayed. `POST
 * /v1/notifications/clear` deletes rows, so these checks pin two things: the
 * row really goes, and one account's call cannot reach another account's rows -
 * the same table serves every customer, and the ids come from the client.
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
if (!PGlite) console.log('pglite not installed: skipping the notification-clear checks');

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
const MINE = '33333333-3333-3333-3333-333333333333';
const THEIRS = '44444444-4444-4444-4444-444444444444';
const MY_SESSION = '99999999-9999-9999-9999-999999999999';
const THEIR_SESSION = '77777777-7777-7777-7777-777777777777';
const env = {
  SESSION_SECRET: SECRET,
  SECRET_CODE: 'separate-code-key-for-testing-only-012345',
} as unknown as Env;

live('clearing notifications', () => {
  async function seeded() {
    const db = new PGlite!();
    await db.exec(accountsSql);
    await db.exec(consentSql);
    await db.exec(sessionsSql);
    await db.exec(apiThrottleSql);
    await db.exec(prefsSql);
    await db.exec(phoneAlertTestSql);
    await db.exec(appSettingsSql);
    await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin, session_version, paid_until)
       values ($1::uuid, 'sub-mine', 'mine@example.com', 'أنا', 'active', false, 1, now() + interval '30 days'),
              ($2::uuid, 'sub-theirs', 'theirs@example.com', 'غيري', 'active', false, 1, now() + interval '30 days')`,
      [MINE, THEIRS],
    );
    await db.query(
      `insert into sessions (id, account_id, user_agent)
       values ($1::uuid, $2::uuid, 'Bil5azna/0.1.0 (Android)')`,
      [MY_SESSION, MINE],
    );
    await db.query(
      `insert into sessions (id, account_id, user_agent)
       values ($1::uuid, $2::uuid, 'Bil5azna/0.1.0 (Android)')`,
      [THEIR_SESSION, THEIRS],
    );
    const insert = (account: string, title: string) =>
      db.query<{ id: string }>(
        `insert into notifications (account_id, category, title, subtitle)
         values ($1::uuid, 'security', $2, 'جهاز جديد') returning id::text as id`,
        [account, title],
      );
    const myFirst = (await insert(MINE, 'تنبيه أول')).rows[0]!.id;
    await insert(MINE, 'تنبيه ثانٍ');
    const theirFirst = (await insert(THEIRS, 'تنبيه غيري')).rows[0]!.id;
    const sql = shim(db);
    const ctx = { db: () => sql } as unknown as RequestContext;
    const { token } = await signSession({ sub: MINE, sid: MY_SESSION, sv: 1 }, SECRET);
    const req = (body?: unknown) =>
      new Request('https://api.example.com/v1/notifications/clear', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const testedReq = () =>
      new Request('https://api.example.com/v1/account/phone-alerts/tested', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
    const readReq = (body: unknown) =>
      new Request('https://api.example.com/v1/notifications/read', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    // No body at all, the shape the app sends when it means "everything".
    const readAllReq = () =>
      new Request('https://api.example.com/v1/notifications/read', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
    const count = async (account: string) =>
      (
        await db.query<{ n: number }>(
          `select count(*)::int as n from notifications where account_id = $1::uuid`,
          [account],
        )
      ).rows[0]!.n;
    return { db, ctx, req, readReq, readAllReq, testedReq, count, myFirst, theirFirst };
  }

  it('clear-all deletes every row of this account and none of anyone else', async () => {
    const t = await seeded();
    expect(await t.count(MINE)).toBe(2);
    expect(await t.count(THEIRS)).toBe(1);

    const res = await postClear(t.req(), env, t.ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, deleted: 2 });
    expect(await t.count(MINE)).toBe(0);
    expect(await t.count(THEIRS)).toBe(1);
    await t.db.close();
  });

  it('ids belonging to another account delete nothing, and the count says so', async () => {
    const t = await seeded();
    const res = await postClear(t.req({ ids: [t.theirFirst] }), env, t.ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, deleted: 0 });
    expect(await t.count(THEIRS)).toBe(1);
    expect(await t.count(MINE)).toBe(2);

    // A mixed body deletes the caller's own row and leaves the other account's
    // alone: the count is the rows that actually went, not the ids it was given.
    const mixed = await postClear(t.req({ ids: [t.myFirst, t.theirFirst] }), env, t.ctx);
    expect(await mixed.json()).toEqual({ ok: true, deleted: 1 });
    expect(await t.count(MINE)).toBe(1);
    expect(await t.count(THEIRS)).toBe(1);
    await t.db.close();
  });

  it('a malformed body is a 400 and deletes nothing', async () => {
    const t = await seeded();
    await expect(postClear(t.req({ ids: [] }), env, t.ctx)).rejects.toMatchObject({
      status: 400,
      code: 'invalid_input',
    });
    await expect(postClear(t.req({ ids: 'x' }), env, t.ctx)).rejects.toMatchObject({
      status: 400,
      code: 'invalid_input',
    });
    await expect(postClear(t.req({ ids: [123] }), env, t.ctx)).rejects.toMatchObject({
      status: 400,
      code: 'invalid_input',
    });
    expect(await t.count(MINE)).toBe(2);
    expect(await t.count(THEIRS)).toBe(1);
    await t.db.close();
  });

  it('the phone-alert test stamp is written on the calling account only', async () => {
    const t = await seeded();
    const before = await t.db.query<{ at: string | null }>(
      `select phone_alert_test_ok_at::text as at from accounts where id = $1::uuid`,
      [MINE],
    );
    expect(before.rows[0]!.at).toBeNull();

    const res = await postPhoneAlertTested(t.testedReq(), env, t.ctx);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; testedAt: string | null };
    expect(body.ok).toBe(true);
    expect(body.testedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const mine = await t.db.query<{ at: string | null }>(
      `select phone_alert_test_ok_at::text as at from accounts where id = $1::uuid`,
      [MINE],
    );
    const theirs = await t.db.query<{ at: string | null }>(
      `select phone_alert_test_ok_at::text as at from accounts where id = $1::uuid`,
      [THEIRS],
    );
    expect(mine.rows[0]!.at).not.toBeNull();
    expect(theirs.rows[0]!.at).toBeNull();
    await t.db.close();
  });

  // `{"ids": null}` is present, not absent. It used to fall through to the
  // "everything" branch on both routes; it is now the 400 the contract promises,
  // and the rows it would have touched are still there afterwards.
  it('a null ids is refused on clear, and no row goes', async () => {
    const t = await seeded();
    await expect(postClear(t.req({ ids: null }), env, t.ctx)).rejects.toMatchObject({
      status: 400,
      code: 'invalid_input',
    });
    expect(await t.count(MINE)).toBe(2);
    expect(await t.count(THEIRS)).toBe(1);
    await t.db.close();
  });

  it('a null ids is refused on read, and nothing is marked', async () => {
    const t = await seeded();
    await expect(postMarkRead(t.readReq({ ids: null }), env, t.ctx)).rejects.toMatchObject({
      status: 400,
      code: 'invalid_input',
    });
    const unread = await t.db.query<{ n: number }>(
      `select count(*)::int as n from notifications where account_id = $1::uuid and read_at is null`,
      [MINE],
    );
    expect(unread.rows[0]!.n).toBe(2);
    await t.db.close();
  });

  it('an empty body still marks everything read, and an empty array is still a 400', async () => {
    const t = await seeded();
    const res = await postMarkRead(t.readAllReq(), env, t.ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, marked: 2 });
    const unread = await t.db.query<{ n: number }>(
      `select count(*)::int as n from notifications where account_id = $1::uuid and read_at is null`,
      [MINE],
    );
    expect(unread.rows[0]!.n).toBe(0);
    await expect(postMarkRead(t.readReq({ ids: [] }), env, t.ctx)).rejects.toMatchObject({
      status: 400,
      code: 'invalid_input',
    });
    await t.db.close();
  });

  it("marking another account's notification read leaves it unread", async () => {
    const t = await seeded();
    const res = await postMarkRead(t.readReq({ ids: [t.theirFirst] }), env, t.ctx);
    expect(await res.json()).toEqual({ ok: true, marked: 0 });
    const row = await t.db.query<{ read_at: string | null }>(
      `select read_at::text as read_at from notifications where id = $1::uuid`,
      [t.theirFirst],
    );
    expect(row.rows[0]!.read_at).toBeNull();
    await t.db.close();
  });
});
