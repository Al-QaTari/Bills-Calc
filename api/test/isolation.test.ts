import { describe, expect, it } from 'vitest';
import accountsSql from '../sql/001_accounts.sql?raw';
import consentSql from '../sql/008_consent.sql?raw';
import isolationSql from '../sql/004_isolation_policies.sql?raw';
import apiThrottleSql from '../sql/019_api_throttle.sql?raw';
import prefsSql from '../sql/022_notification_prefs.sql?raw';

/**
 * Two accounts, one database, and the database itself refusing to cross them.
 *
 * This replaces the live two-account attack we could not run: it drives the real
 * migrations and the real policies against a real Postgres engine in wasm
 * (PGlite), with the same `bills_api` role and the same `app.account_id`
 * setting the Worker uses. It proves what the database refuses; it does not
 * prove what a network attacker can reach, and it is not a substitute for a live
 * test in that sense.
 *
 * Optional install, so `npm test` stays green on a clean checkout:
 *     npm i --no-save @electric-sql/pglite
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
if (!PGlite) console.log('pglite not installed: skipping the isolation checks');

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

async function seeded(): Promise<PGliteLike> {
  if (!PGlite) throw new Error('pglite is not installed');
  const db = new PGlite();
  await db.exec(accountsSql);
  await db.exec(apiThrottleSql);
  await db.exec(prefsSql);
    await db.exec(consentSql);
  // 001 already created accounts, sessions, access_codes and notifications.
  // Only the bills table (002's, reduced to the columns the policy touches) and
  // the API role are missing here.
  await db.exec(`
    create table tbill_purchases (
      id integer primary key,
      account_id uuid references accounts(id) on delete cascade
    );
    create role bills_api;
    -- 002's policy for the bills table, verbatim in shape: the migration itself
    -- alters a table that only exists in his database, so the test carries the
    -- same policy rather than skipping the table.
    alter table tbill_purchases enable row level security;
    drop policy if exists tbill_purchases_owner on tbill_purchases;
    create policy tbill_purchases_owner on tbill_purchases
      for all to bills_api
      using (account_id = nullif(current_setting('app.account_id', true), '')::uuid)
      with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid);
    grant usage on schema public to bills_api;
    grant select, insert, update on accounts to bills_api;
    grant select, insert, update, delete on tbill_purchases to bills_api;
    grant select, insert, update, delete on sessions to bills_api;
    grant select, insert, update, delete on access_codes to bills_api;
    grant select, insert, update, delete on notifications to bills_api;
  `);
  await db.exec(isolationSql);
  await db.exec(`
    insert into accounts (id, google_sub, email, name, state, is_admin)
      values ('${A}', 'sub-a', 'a@example.test', 'A', 'active', false),
             ('${B}', 'sub-b', 'b@example.test', 'B', 'active', false);
    insert into tbill_purchases (id, account_id) values (1, '${A}'), (2, '${B}');
    insert into sessions (id, account_id) values
      ('aaaaaaaa-1111-4111-8111-111111111111', '${A}'),
      ('bbbbbbbb-1111-4111-8111-111111111111', '${B}');
    insert into access_codes (id, account_id, code_hash, expires_at) values
      ('aaaaaaaa-2222-4111-8111-111111111111', '${A}', 'hash-a', now() + interval '1 day'),
      ('bbbbbbbb-2222-4111-8111-111111111111', '${B}', 'hash-b', now() + interval '1 day');
    insert into notifications (id, account_id, category, title, subtitle) values
      ('aaaaaaaa-3333-4111-8111-111111111111', '${A}', 'security', 'a', 'a'),
      ('bbbbbbbb-3333-4111-8111-111111111111', '${B}', 'security', 'b', 'b');
  `);
  return db;
}

/**
 * One request as one account, the way the Worker does it: a transaction, the
 * API role, and `app.account_id` set for that transaction only. A bare
 * `SET ROLE` outside a transaction is lost when PGlite commits the statement,
 * which is why the first version of this test saw every row.
 */
async function asAccount<T>(
  db: PGliteLike,
  id: string | null,
  run: (tx: TxLike) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.exec('set local role bills_api');
    await tx.exec(`select set_config('app.account_id', '${id ?? ''}', true)`);
    return run(tx);
  });
}

live('two accounts in one database', () => {
  it('A sees only its own rows, in every table', async () => {
    const db = await seeded();
    await asAccount(db, A, async (tx) => {
      expect((await tx.query<{ id: number }>('select id from tbill_purchases')).rows).toEqual([{ id: 1 }]);
      expect((await tx.query<{ id: string }>('select id from sessions')).rows.length).toBe(1);
      expect((await tx.query<{ id: string }>('select id from access_codes')).rows.length).toBe(1);
      expect((await tx.query<{ id: string }>('select id from notifications')).rows.length).toBe(1);
      expect((await tx.query<{ id: string }>('select id from accounts')).rows.map((r) => r.id)).toEqual([A]);
    });
    await db.close();
  });

  it('A cannot update or delete B rows, and the rows survive', async () => {
    const db = await seeded();
    await asAccount(db, A, async (tx) => {
      await tx.exec(`update tbill_purchases set account_id = '${A}' where id = 2`);
      await tx.exec(`delete from tbill_purchases where id = 2`);
      await tx.exec(`delete from sessions where account_id = '${B}'`);
      await tx.exec(`delete from access_codes where account_id = '${B}'`);
      await tx.exec(`delete from notifications where account_id = '${B}'`);
    });
    // Read as the owner, with no policies in the way: nothing of B's moved.
    const bills = await db.query<{ id: number }>('select id from tbill_purchases order by id');
    expect(bills.rows).toEqual([{ id: 1 }, { id: 2 }]);
    const sessions = await db.query<{ id: string }>(`select id from sessions where account_id = '${B}'`);
    expect(sessions.rows.length).toBe(1);
    const codes = await db.query<{ id: string }>(`select id from access_codes where account_id = '${B}'`);
    expect(codes.rows.length).toBe(1);
    await db.close();
  });

  it('A cannot write a row that claims to belong to B', async () => {
    const db = await seeded();
    await expect(
      asAccount(db, A, async (tx) => {
        await tx.exec(`insert into tbill_purchases (id, account_id) values (3, '${B}')`);
      }),
    ).rejects.toThrow(/row-level security/i);
    await db.close();
  });

  it('with no account set, the tables are closed rather than open', async () => {
    const db = await seeded();
    await asAccount(db, null, async (tx) => {
      expect((await tx.query<{ id: number }>('select id from tbill_purchases')).rows).toEqual([]);
      expect((await tx.query<{ id: string }>('select id from sessions')).rows).toEqual([]);
      expect((await tx.query<{ id: string }>('select id from notifications')).rows).toEqual([]);
    });
    await db.close();
  });

  it('the API role may delete an account (the delete route needs the grant)', async () => {
    const db = await seeded();
    await asAccount(db, A, async (tx) => {
      await tx.exec(`delete from accounts where id = '${A}'`);
    });
    const left = await db.query<{ id: string }>('select id from accounts');
    expect(left.rows.map((r) => r.id)).toEqual([B]);
    await db.close();
  });
});
