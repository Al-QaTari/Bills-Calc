import { describe, expect, it } from 'vitest';
import { migrated, PGlite, pgliteSql, type PGliteLike, type TxLike } from './harness';

/**
 * Report item 8, the free half.
 *
 * `notifications` (004) and `telegram_link_codes` (017) carried the same "owner or
 * admin" policy as every other per-account table. No admin route reads either one
 * - src/handlers/admin.ts touches accounts, sessions, access_codes and the audit
 * log, and the Python admin panel connects as the table owner, where row-level
 * security does not apply at all. So the clause protected nothing and exposed
 * everything: any bug in an admin-scoped handler could read every customer's
 * notifications, or a live Telegram link code, which is a bearer token.
 *
 * sql/026 drops the exemption from those two tables. This test drives the policies
 * the way the Worker does: as `bills_api`, inside a transaction carrying an account
 * id, and asks what an admin sees.
 */
const live = PGlite ? describe : describe.skip;

const ADMIN = 'abcdef51-1111-4111-8111-abcdef012345';
const CLIENT = 'abcdef52-2222-4222-8222-abcdef012345';

/** A statement as the Worker runs it: the `bills_api` role, scoped to `asAccount`. */
async function asAccount<T>(
  db: PGliteLike,
  asAccount: string,
  run: (tx: TxLike) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.exec('set local role bills_api');
    await tx.exec(`select set_config('app.account_id', '${asAccount}', true)`);
    return run(tx);
  });
}

async function seeded(): Promise<PGliteLike> {
  const db = await migrated();
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
     values ($1::uuid, 'sub-admin', 'a@example.com', 'محمد', 'active', true, 1),
            ($2::uuid, 'sub-client', 'c@example.com', 'عميل', 'active', false, 1)`,
    [ADMIN, CLIENT],
  );
  await db.query(
    `insert into notifications (account_id, category, title, subtitle)
     values ($1::uuid, 'security', 'دخول جديد', 'من جهاز'),
            ($2::uuid, 'market', 'عائد جديد', 'إصدار اليوم')`,
    [ADMIN, CLIENT],
  );
  await db.query(
    `insert into telegram_link_codes (code_hash, account_id) values ('hash-admin', $1::uuid),
                                                                  ('hash-client', $2::uuid)`,
    [ADMIN, CLIENT],
  );
  return db;
}

async function count(tx: TxLike, table: string): Promise<number> {
  const rows = await tx.query<{ n: number }>(`select count(*)::int as n from ${table}`);
  return Number(rows.rows[0]?.n ?? -1);
}

live('the admin exemption is gone from the tables no admin route reads', () => {
  it('hides another account\u2019s notifications from an admin-scoped transaction', async () => {
    const db = await seeded();
    const seen = await asAccount(db, ADMIN, (tx) => count(tx, 'notifications'));
    // His own row, and only his own row. Before 026 this was 2.
    expect(seen).toBe(1);
    await db.close();
  });

  it('hides another account\u2019s link code the same way', async () => {
    const db = await seeded();
    const seen = await asAccount(db, ADMIN, (tx) => count(tx, 'telegram_link_codes'));
    expect(seen).toBe(1);
    await db.close();
  });

  it('still shows a customer their own rows', async () => {
    const db = await seeded();
    expect(await asAccount(db, CLIENT, (tx) => count(tx, 'notifications'))).toBe(1);
    expect(await asAccount(db, CLIENT, (tx) => count(tx, 'telegram_link_codes'))).toBe(1);
    await db.close();
  });

  it('leaves the tables the admin routes do need alone', async () => {
    const db = await seeded();
    // accounts and sessions keep their exemption until their own patch: the
    // suspend and reissue routes write another account's rows today.
    expect(await asAccount(db, ADMIN, (tx) => count(tx, 'accounts'))).toBe(2);
    expect(await asAccount(db, CLIENT, (tx) => count(tx, 'accounts'))).toBe(1);
    await db.close();
  });
});
