import { describe, expect, it } from 'vitest';
import accountIdSql from '../sql/029_account_id_required.sql?raw';
import { migrated, PGlite } from './harness';

const live = PGlite ? describe : describe.skip;

const ADMIN = '11111111-1111-4111-8111-111111111111';
const CLIENT = '22222222-2222-4222-8222-222222222222';

const billRow = `(id, created_on, face_value, yield_rate, tenor_days, tax_rate, purchase_price,
  gross_return, tax_amount, issue_date, maturity_date, fees_confirmed, version,
  updated_at, account_id)`;

/** 002's trigger fills a missing owner in on insert, so an orphan can only be
 *  modelled by dropping it first, which is exactly the state this migration retires. */
async function seed(db: Awaited<ReturnType<typeof migrated>>) {
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version, created_at)
     values ('${ADMIN}', 'sub-admin', 'a@example.com', 'admin', 'active', true, 1, now() - interval '400 days'),
            ('${CLIENT}', 'sub-client', 'c@example.com', 'client', 'active', false, 1, now())`,
  );
  await db.exec('drop trigger if exists tbill_default_account on tbill_purchases');
  await db.query(
    `insert into tbill_purchases ${billRow} values
      (1, current_date, 500000, 25.13, 91, 20, 470500, 29450, 5890, current_date, current_date + 91, false, 1, now(), '${ADMIN}'),
      (2, current_date, 300000, 25.13, 91, 20, 282300, 17700, 3540, current_date, current_date + 91, false, 1, now(), '${CLIENT}'),
      (3, current_date, 100000, 25.13, 91, 20, 94100, 5900, 1180, current_date, current_date + 91, false, 1, now(), null),
      (4, current_date, 200000, 25.13, 91, 20, 188200, 11800, 2360, current_date, current_date + 91, false, 1, now(), null)`,
  );
}

live('029 account_id required', () => {
  it('moves every ownerless bill to the admin account and leaves the rest alone', async () => {
    const db = await migrated({ except: ['029_account_id_required.sql'] });
    await seed(db);
    await db.exec(accountIdSql);

    const rows = await db.query<{ id: number; account_id: string | null }>(
      'select id, account_id from tbill_purchases order by id',
    );
    expect(rows.rows.map((r) => [r.id, r.account_id])).toEqual([
      [1, ADMIN],
      [2, CLIENT],
      [3, ADMIN],
      [4, ADMIN],
    ]);
    await db.close();
  });

  it('retires the trigger that silently defaulted the owner', async () => {
    const db = await migrated({ except: ['029_account_id_required.sql'] });
    await seed(db);
    await db.exec(accountIdSql);

    const trigger = await db.query<{ n: number }>(
      `select count(*)::int as n from pg_trigger where tgname = 'tbill_default_account'`,
    );
    const fn = await db.query<{ n: number }>(
      `select count(*)::int as n from pg_proc where proname = 'tbill_default_account'`,
    );
    expect(Number(trigger.rows[0]?.n)).toBe(0);
    expect(Number(fn.rows[0]?.n)).toBe(0);
    await db.close();
  });

  it('rejects a bill with no owner instead of giving it to the admin', async () => {
    const db = await migrated({ except: ['029_account_id_required.sql'] });
    await seed(db);
    await db.exec(accountIdSql);

    const notNull = await db.query<{ attnotnull: boolean }>(
      `select attnotnull from pg_attribute
        where attrelid = 'tbill_purchases'::regclass and attname = 'account_id'`,
    );
    expect(notNull.rows[0]?.attnotnull).toBe(true);

    await expect(
      db.query(
        `insert into tbill_purchases ${billRow} values
          (5, current_date, 100000, 25, 91, 20, 94100, 5900, 1180, current_date, current_date + 91, false, 1, now(), null)`,
      ),
    ).rejects.toThrow(/null value in column "account_id"/);
    await db.close();
  });

  it('refuses to apply on a database with bills but no admin account, changing nothing', async () => {
    const db = await migrated({ except: ['029_account_id_required.sql'] });
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin, session_version, created_at)
       values ('${CLIENT}', 'sub-client', 'c@example.com', 'client', 'active', false, 1, now())`,
    );
    await db.exec('drop trigger if exists tbill_default_account on tbill_purchases');
    await db.query(
      `insert into tbill_purchases ${billRow} values
        (1, current_date, 100000, 25, 91, 20, 94100, 5900, 1180, current_date, current_date + 91, false, 1, now(), null)`,
    );

    await expect(db.exec(accountIdSql)).rejects.toThrow(/contains null values/);
    try {
      await db.exec('rollback');
    } catch {
      /* the failed exec may already have closed the transaction */
    }

    const stillNull = await db.query<{ n: number }>(
      'select count(*)::int as n from tbill_purchases where account_id is null',
    );
    const notNull = await db.query<{ attnotnull: boolean }>(
      `select attnotnull from pg_attribute
        where attrelid = 'tbill_purchases'::regclass and attname = 'account_id'`,
    );
    expect(Number(stillNull.rows[0]?.n)).toBe(1);
    expect(notNull.rows[0]?.attnotnull).toBe(false);
    await db.close();
  });
});
