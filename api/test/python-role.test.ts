import { describe, expect, it } from 'vitest';
import pythonRoleSql from '../sql/032_python_role.sql?raw';
import pythonRoleExtraSql from '../sql/035_python_role_extra_grants.sql?raw';
import { migrated, PGlite, type PGliteLike, type TxLike } from './harness';

/**
 * Item A-43: the Python side connected as the table owner, and the owner is exempt
 * from row-level security, so every policy protected the Worker and not the
 * Streamlit app. sql/032 gives it a role of its own.
 *
 * What is proven here, as that role:
 *   - it reads and writes its own account's rows;
 *   - another account's rows are invisible and unwritable (the policy, not a filter
 *     in Python);
 *   - it cannot create a table, drop one, or delete a bill;
 *   - it cannot read a table it was not granted.
 */
const live = PGlite ? describe : describe.skip;

const HIS = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

async function seeded(): Promise<PGliteLike> {
  const db = await migrated();
  await db.exec(pythonRoleSql);
  await db.exec(pythonRoleExtraSql);
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version) values
      ($1::uuid, 'sub-his', 'h@example.com', 'صاحب', 'active', true, 1),
      ($2::uuid, 'sub-other', 'o@example.com', 'عميل', 'active', false, 1)`,
    [HIS, OTHER],
  );
  await db.query(
    `insert into tbill_purchases (id, created_on, face_value, yield_rate, tenor_days, tax_rate,
       purchase_price, gross_return, tax_amount, issue_date, maturity_date, fees_confirmed,
       version, updated_at, account_id) values
      (1, current_date, 500000, 25, 91, 20, 470500, 29450, 5890, current_date, current_date + 91, false, 1, now(), $1::uuid),
      (2, current_date, 300000, 25, 91, 20, 282300, 17700, 3540, current_date, current_date + 91, false, 1, now(), $2::uuid)`,
    [HIS, OTHER],
  );
  return db;
}

/** Run as bills_py with app.account_id set to the given account. */
async function asPython<T>(db: PGliteLike, accountId: string, fn: (tx: TxLike) => Promise<T>): Promise<T> {
  return db.transaction(async (tx: TxLike) => {
    await tx.exec('set local role bills_py');
    await tx.exec(`select set_config('app.account_id', '${accountId}', true)`);
    return fn(tx);
  });
}

live('the Python role', () => {
  it('reads and writes its own account rows', async () => {
    const db = await seeded();
    const ids = await asPython(db, HIS, async (tx) => {
      const rows = await tx.query<{ id: number }>('select id from tbill_purchases order by id');
      await tx.query(
        `update tbill_purchases set note = 'ok' where id = 1`,
      );
      return rows.rows.map((r) => r.id);
    });
    expect(ids).toEqual([1]);
    await db.close();
  });

  it('cannot see or write another account row, and the policy is what stops it', async () => {
    const db = await seeded();

    const visible = await asPython(db, HIS, async (tx) => {
      const rows = await tx.query<{ id: number }>('select id from tbill_purchases order by id');
      return rows.rows.map((r) => r.id);
    });
    expect(visible).toEqual([1]);

    // Writing someone else's row is not refused with an error, it matches nothing:
    // the policy's USING clause filters it out before the write can happen. That is
    // the same silent-zero shape the Worker has, and it is the safe one here.
    const changed = await asPython(db, HIS, async (tx) => {
      const rows = await tx.query<{ id: number }>(
        `update tbill_purchases set note = 'stolen' where id = 2 returning id`,
      );
      return rows.rows.length;
    });
    expect(changed).toBe(0);

    const other = await db.query<{ note: string | null }>('select note from tbill_purchases where id = 2');
    expect(other.rows[0]!.note).toBeNull();
    await db.close();
  });

  it('cannot insert a bill for another account', async () => {
    const db = await seeded();
    await expect(
      asPython(db, HIS, (tx) =>
        tx.query(
          `insert into tbill_purchases (id, created_on, face_value, yield_rate, tenor_days, tax_rate,
             purchase_price, gross_return, tax_amount, issue_date, maturity_date, fees_confirmed,
             version, updated_at, account_id)
           values (3, current_date, 100000, 25, 91, 20, 94100, 5900, 1180, current_date, current_date + 91,
             false, 1, now(), $1::uuid)`,
          [OTHER],
        ),
      ),
    ).rejects.toThrow(/row-level security/i);
    await db.close();
  });

  it('has no DDL and no DELETE', async () => {
    const db = await seeded();

    await expect(
      asPython(db, HIS, (tx) => tx.exec('create table py_should_not (id int)')),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      asPython(db, HIS, (tx) => tx.exec('alter table tbill_purchases add column sneaky int')),
    ).rejects.toThrow(/must be owner|permission denied/i);

    await expect(
      asPython(db, HIS, (tx) => tx.exec('delete from tbill_purchases where id = 1')),
    ).rejects.toThrow(/permission denied/i);

    // And the table is still there with both rows.
    const rows = await db.query<{ n: number }>('select count(*)::int as n from tbill_purchases');
    expect(Number(rows.rows[0]!.n)).toBe(2);
    await db.close();
  });

  it('writes the recovery copy for its own account, and only its own', async () => {
    const db = await seeded();

    // 035: INSERT on deleted_bill_exports, with a policy of its own - the table's
    // policy is written `to bills_api`, so the grant alone would match nothing.
    // No RETURNING: that needs SELECT, which this role deliberately does not have
    // on the recovery copies. It writes them; it never reads them back.
    await asPython(db, HIS, (tx) =>
      tx.query(
        `insert into deleted_bill_exports (account_id, bill_id, row_data)
         values ($1::uuid, 9, '{"id": 9}'::jsonb)`,
        [HIS],
      ),
    );
    const written = await db.query<{ n: number }>(
      `select count(*)::int as n from deleted_bill_exports where bill_id = 9`,
    );
    expect(Number(written.rows[0]!.n)).toBe(1);

    await expect(
      asPython(db, HIS, (tx) =>
        tx.query(
          `insert into deleted_bill_exports (account_id, bill_id, row_data)
           values ($1::uuid, 10, '{"id": 10}'::jsonb)`,
          [OTHER],
        ),
      ),
    ).rejects.toThrow(/row-level security/i);
    await db.close();
  });

  it('is granted nothing on the site tables by this migration chain', async () => {
    // The site's two tables (site_sessions, site_login_attempts) are created by the
    // owner script scripts/sql/python_side_tables.sql, and that script grants them to
    // bills_py in the same step. They are deliberately NOT granted here: a grant in
    // the migration chain can only fire `if exists`, and on a cold rollout the owner
    // script has not run yet, so the guard skipped it and the migration still
    // reported success - nobody could log in to the site and nothing said why.
    // This test is the lock on that: the API's chain must leave bills_py with no
    // access to these tables, so the grant can only ever come from the creating step.
    const db = await seeded();
    await db.exec(
      `create table if not exists site_sessions (id text primary key, account_id uuid, created_at timestamptz default now())`,
    );
    await expect(
      asPython(db, HIS, (tx) =>
        tx.query(`insert into site_sessions (id, account_id) values ('s1', $1::uuid)`, [HIS]),
      ),
    ).rejects.toThrow(/permission denied/i);
    await db.close();
  });

  it('cannot read a table it was not granted', async () => {
    const db = await seeded();
    await expect(
      asPython(db, HIS, (tx) => tx.query('select id from sessions limit 1')),
    ).rejects.toThrow(/permission denied/i);
    await db.close();
  });
});
