import { describe, expect, it } from 'vitest';
import accountsPolicySql from '../sql/033_accounts_policy_narrow.sql?raw';
import { migrated, PGlite, type PGliteLike, type TxLike } from './harness';

/**
 * Item A-15/A-35 family, the accounts policy: a customer could promote himself.
 *
 * The policy in 004 is `id = app_account_id() or app_is_admin()`, on ALL commands,
 * with the same expression as the check. So an ordinary account may UPDATE its own
 * row - which is needed, the app writes its own name and preferences - and nothing
 * says which columns. `is_admin` is one of them. One statement from any signed-in
 * customer:
 *
 *   update accounts set is_admin = true where id = <his own id>
 *
 * and `app_is_admin()` then answers true for him, which is the clause every other
 * policy in 004, 026 and 027 uses to grant the admin his view. The escalation is
 * two statements long and needs no bug in any handler: the database allows it.
 *
 * sql/033 refuses the protected columns from anyone who is not already the admin,
 * so the policy stays as wide as the app needs and the columns that decide who is
 * admin stop being writable from a customer's transaction.
 */
const live = PGlite ? describe : describe.skip;

const HIS = '11111111-1111-4111-8111-111111111111';
const CUSTOMER = '33333333-3333-4333-8333-333333333333';

async function seeded(): Promise<PGliteLike> {
  const db = await migrated();
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version) values
      ($1::uuid, 'sub-his', 'h@example.com', 'صاحب', 'active', true, 1),
      ($2::uuid, 'sub-c', 'c@example.com', 'عميل', 'active', false, 1)`,
    [HIS, CUSTOMER],
  );
  return db;
}

async function asCustomer<T>(db: PGliteLike, fn: (tx: TxLike) => Promise<T>): Promise<T> {
  return db.transaction(async (tx: TxLike) => {
    await tx.exec('set local role bills_api');
    await tx.exec(`select set_config('app.account_id', '${CUSTOMER}', true)`);
    return fn(tx);
  });
}

live('the accounts policy after 033', () => {
  it('refuses a customer promoting himself to admin', async () => {
    const db = await seeded();
    await db.exec(accountsPolicySql);

    await expect(
      asCustomer(db, (tx) => tx.query(`update accounts set is_admin = true where id = $1::uuid`, [CUSTOMER])),
    ).rejects.toThrow(/account_privileged_column|admin|permission|not allowed/i);

    const row = await db.query<{ is_admin: boolean }>(
      `select is_admin from accounts where id = $1::uuid`,
      [CUSTOMER],
    );
    expect(row.rows[0]!.is_admin).toBe(false);
    await db.close();
  });

  it('refuses the other columns that decide access, not just is_admin', async () => {
    const db = await seeded();
    await db.exec(accountsPolicySql);

    // Every statement here changes the value, so a silent zero-row update cannot
    // stand in for a refusal: the trigger is what has to stop each one.
    for (const statement of [
      `update accounts set state = 'suspended' where id = $1::uuid`,
      `update accounts set paid_until = current_date + 3650 where id = $1::uuid`,
      `update accounts set blocked = true where id = $1::uuid`,
      `update accounts set session_version = 0 where id = $1::uuid`,
      `update accounts set telegram_chat_id = '1' where id = $1::uuid`,
      `update accounts set is_admin = true where id = $1::uuid`,
    ]) {
      await expect(asCustomer(db, (tx) => tx.query(statement, [CUSTOMER]))).rejects.toThrow(
        /account_privileged_column/,
      );
    }
    await db.close();
  });

  it('still lets a customer write the columns the app owns', async () => {
    const db = await seeded();
    await db.exec(accountsPolicySql);

    // The app writes its own name and consent; that must keep working, or the
    // narrowing would break a real screen instead of closing a hole.
    const updated = await asCustomer(db, async (tx) => {
      const rows = await tx.query<{ id: string }>(
        `update accounts set name = 'اسم جديد' where id = $1::uuid returning id::text as id`,
        [CUSTOMER],
      );
      return rows.rows.length;
    });
    expect(updated).toBe(1);
    await db.close();
  });

  it('still lets the admin change those columns for a customer', async () => {
    const db = await seeded();
    await db.exec(accountsPolicySql);

    const changed = await db.transaction(async (tx: TxLike) => {
      await tx.exec('set local role bills_api');
      await tx.exec(`select set_config('app.account_id', '${HIS}', true)`);
      const rows = await tx.query<{ id: string }>(
        `update accounts set paid_until = current_date + 90 where id = $1::uuid returning id::text as id`,
        [CUSTOMER],
      );
      return rows.rows.length;
    });
    expect(changed).toBe(1);
    await db.close();
  });

  it('a customer still cannot read another account row', async () => {
    const db = await seeded();
    await db.exec(accountsPolicySql);

    const visible = await asCustomer(db, async (tx) => {
      const rows = await tx.query<{ id: string }>('select id::text as id from accounts');
      return rows.rows.map((r) => r.id);
    });
    expect(visible).toEqual([CUSTOMER]);
    await db.close();
  });
});
