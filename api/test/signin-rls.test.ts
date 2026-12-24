import { describe, expect, it } from 'vitest';
import accountsSql from '../sql/001_accounts.sql?raw';
import appSettingsSql from '../sql/039_multi_account_switch.sql?raw';
import consentSql from '../sql/008_consent.sql?raw';
import deviceSql from '../sql/003_sessions_devices.sql?raw';
import isolationSql from '../sql/004_isolation_policies.sql?raw';
import lookupSql from '../sql/016_auth_lookup.sql?raw';
import apiThrottleSql from '../sql/019_api_throttle.sql?raw';
import prefsSql from '../sql/022_notification_prefs.sql?raw';
import deviceIdentitySql from '../sql/034_device_identity.sql?raw';
import notificationWritersSql from '../sql/052_notification_writers.sql?raw';
import { postgresAccounts } from '../src/accounts';
import type { Sql } from '../src/db';

/**
 * Sign-in, against the real policies, in a real Postgres engine (PGlite).
 *
 * The bug this guards against was invisible to every fake: the account insert
 * and the session write ran on the bare connection, so `app.account_id` was
 * never set and the `accounts_owner` policy rejected the row with
 * "new row violates row-level security policy". The Worker answered 500 and the
 * app showed its generic error, on every real Google sign-in.
 *
 * So the store is driven here exactly as `postHandler` drives it, as the
 * `bills_api` role with row-level security on, and the assertions are about
 * what the database accepts.
 */
const PGLITE = '@electric-sql/pglite';
type TxLike = {
  exec(sql: string): Promise<unknown>;
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
};
type PGliteLike = TxLike & {
  transaction<T>(fn: (tx: TxLike) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};
const module_ = (await import(/* @vite-ignore */ PGLITE).catch(() => null)) as
  | { PGlite: new () => PGliteLike }
  | null;
const PGlite = module_?.PGlite ?? null;
const live = PGlite ? describe : describe.skip;
if (!PGlite) console.log('pglite not installed: skipping the sign-in RLS checks');

const SUB = 'google-sub-mohamed';
const EMAIL = 'moha@example.test';
const SESSION = '33333333-3333-4333-8333-333333333333';

/**
 * The same shape postgres.js exposes: a tagged template that returns rows, and
 * `begin` for a transaction. Every statement runs as `bills_api` with row-level
 * security on, inside a transaction, because `set local role` is lost when a
 * bare statement commits.
 */
function pgliteSql(db: PGliteLike): Sql {
  const build = (strings: TemplateStringsArray, values: unknown[]): string => {
    let text = '';
    strings.forEach((part, index) => {
      text += part;
      if (index < values.length) text += `$${index + 1}`;
    });
    return text;
  };
  const run = async (tx: TxLike, text: string, values: unknown[]): Promise<unknown> =>
    (await tx.query(text, values)).rows;

  const asRole = <T>(fn: (tx: TxLike) => Promise<T>): Promise<T> =>
    db.transaction(async (tx) => {
      await tx.exec('set local role bills_api');
      return fn(tx);
    });

  const scopedTag = (tx: TxLike) => {
    const tag = (strings: TemplateStringsArray, ...values: unknown[]) =>
      run(tx, build(strings, values), values);
    // `unsafe` is part of the client the Worker uses (postgres.js has it on the
    // transaction as well as on the connection), and code inside a transaction uses
    // it - a savepoint, for one. A shim without it fails on the first such call.
    (tag as unknown as Record<string, unknown>).unsafe = (text: string, values: unknown[] = []) =>
      run(tx, text, values);
    return tag as unknown as Sql;
  };

  const sql = ((strings: TemplateStringsArray, ...values: unknown[]) =>
    asRole((tx) => run(tx, build(strings, values), values))) as unknown as Sql;
  const mutable = sql as unknown as Record<string, unknown>;
  mutable.begin = (fn: (tx: Sql) => Promise<unknown>) => asRole((tx) => fn(scopedTag(tx)));
  mutable.unsafe = (text: string, values: unknown[] = []) => asRole((tx) => run(tx, text, values));
  return sql;
}

async function seeded(): Promise<PGliteLike> {
  if (!PGlite) throw new Error('pglite is not installed');
  const db = new PGlite();
  await db.exec(accountsSql);
  await db.exec(apiThrottleSql);
  await db.exec(prefsSql);
  await db.exec(consentSql);
  await db.exec(deviceSql);
  await db.exec(deviceIdentitySql);
  await db.exec(notificationWritersSql);
  await db.exec(`
    create role bills_api;
    grant usage on schema public to bills_api;
    grant select, insert, update, delete on accounts to bills_api;
    grant select, insert, update, delete on sessions to bills_api;
    grant select, insert, update on notifications to bills_api;
  `);
  await db.exec(isolationSql);
  // The sign-in lookup: the one read that cannot run inside an account scope,
  // because the subject arrives before the account id is known.
  await db.exec(lookupSql);
  await db.exec(appSettingsSql);
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
  return db;
}

live('sign-in against the real policies', () => {
  it('creates the account, finds it by subject, and writes the session', async () => {
    const db = await seeded();
    const store = postgresAccounts(pgliteSql(db));

    const created = await store.createFromGoogle(
      { sub: SUB, email: EMAIL, emailVerified: true, name: 'محمد' },
      { isAdmin: true },
    );
    expect(created.googleSub).toBe(SUB);
    expect(created.email).toBe(EMAIL);
    expect(created.state).toBe('active');

    // The lookup the Worker uses before it knows the account id.
    const found = await store.findByGoogleSub(SUB);
    expect(found?.id).toBe(created.id);

    // The read every authenticated request makes (requireSession).
    expect((await store.getById(created.id))?.id).toBe(created.id);

    await store.recordSession(created.id, SESSION, 'Flutter web');
    const stamped = await db.query<{ last_login_at: string | null }>(
      'select last_login_at from accounts where id = $1',
      [created.id],
    );
    expect(stamped.rows[0]?.last_login_at).not.toBeNull();
    const session = await db.query<{ id: string }>('select id from sessions where id = $1', [SESSION]);
    expect(session.rows).toHaveLength(1);

    await db.close();
  });

  it('still refuses an unscoped insert, so the guard is the policy itself', async () => {
    const db = await seeded();
    // The exact statement the old createFromGoogle ran: no transaction, no
    // app.account_id. It must be refused, otherwise the test above proves
    // nothing.
    await expect(
      db.transaction(async (tx) => {
        await tx.exec('set local role bills_api');
        await tx.query(
          `insert into accounts (google_sub, email, name, state, is_admin, consent_at)
           values ($1, $2, $3, 'active', true, now())`,
          [SUB, EMAIL, 'محمد'],
        );
      }),
    ).rejects.toThrow(/row-level security/i);
    await db.close();
  });

  it('finds the live session, which is what every later request asks', async () => {
    const db = await seeded();
    const store = postgresAccounts(pgliteSql(db));
    const account = await store.createFromGoogle(
      { sub: SUB, email: EMAIL, emailVerified: true, name: 'محمد' },
      { isAdmin: true },
    );
    await store.recordSession(account.id, SESSION, 'Flutter web');

    // requireSession refuses a token whose session row it cannot see, and that
    // is exactly what happened when this read ran outside the account scope:
    // the policy hid the row, the answer was always false, and every
    // authenticated request came back as "session_revoked".
    expect(await store.isSessionLive(account.id, SESSION)).toBe(true);

    // The control: the same row is invisible to an unscoped read, which is why
    // the check above cannot be written without the scope.
    const unscoped = await db.transaction(async (tx) => {
      await tx.exec('set local role bills_api');
      return (await tx.query<{ id: string }>('select id from sessions where id = $1', [SESSION])).rows;
    });
    expect(unscoped).toHaveLength(0);

    // A sign-out on that device ends it, and the same check then says so.
    await store.revokeSession(account.id, SESSION);
    expect(await store.isSessionLive(account.id, SESSION)).toBe(false);

    // Logging out everywhere moves the version and voids the remaining rows.
    expect(await store.bumpSessionVersion(account.id)).toBe(2);
    expect(await store.isSessionLive(account.id, SESSION)).toBe(false);

    await db.close();
  });

  it('answers null for a subject that has no account', async () => {
    const db = await seeded();
    const store = postgresAccounts(pgliteSql(db));
    expect(await store.findByGoogleSub('nobody')).toBeNull();
    await db.close();
  });
});
