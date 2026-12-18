import { describe, expect, it } from 'vitest';
import subscriptionLogSql from '../sql/036_subscription_log.sql?raw';
import { migrated, PGlite, type PGliteLike, type TxLike } from './harness';

/**
 * Item 4: an extension leaves a record.
 *
 * `paid_until` was only a value. A claim extended it, the admin route set it, and
 * once it changed nobody could say what it had been or who moved it. 036 logs every
 * change from a trigger, so no writer can forget: old value, new value, the
 * difference, who the transaction belonged to, and why.
 */
const live = PGlite ? describe : describe.skip;

const HIS = '11111111-1111-4111-8111-111111111111';
const CUSTOMER = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';

async function seeded(): Promise<PGliteLike> {
  const db = await migrated();
  await db.exec(subscriptionLogSql);
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, paid_until, is_admin, session_version) values
      ($1::uuid, 'sub-his', 'h@example.com', 'صاحب', 'active', null, true, 1),
      ($2::uuid, 'sub-c', 'c@example.com', 'عميل', 'active', date '2026-11-01', false, 1),
      ($3::uuid, 'sub-o', 'o@example.com', 'آخر', 'active', date '2026-11-01', false, 1)`,
    [HIS, CUSTOMER, OTHER],
  );
  return db;
}

async function log(db: PGliteLike): Promise<
  { account_id: string; actor_id: string | null; reason: string; old_paid_until: string | null; new_paid_until: string | null; grant_days: number | null }[]
> {
  const rows = await db.query<{
    account_id: string;
    actor_id: string | null;
    reason: string;
    old_paid_until: string | null;
    new_paid_until: string | null;
    grant_days: number | null;
  }>(
    `select account_id::text as account_id, actor_id::text as actor_id, reason,
            old_paid_until::text as old_paid_until, new_paid_until::text as new_paid_until, grant_days
       from subscription_log order by id`,
  );
  return rows.rows;
}

live('the subscription log', () => {
  it('records the old date, the new date, the difference, and who did it', async () => {
    const db = await seeded();

    // A claim: the customer's own transaction, his own row.
    await db.transaction(async (tx: TxLike) => {
      await tx.exec('set local role bills_api');
      await tx.exec(`select set_config('app.account_id', '${CUSTOMER}', true)`);
      await tx.exec(`select set_config('app.subscription_claim', 'on', true)`);
      await tx.exec(`select set_config('app.subscription_reason', 'code_claim', true)`);
      await tx.query(`update accounts set state = 'active', paid_until = date '2027-01-30' where id = $1::uuid`, [
        CUSTOMER,
      ]);
    });

    const rows = await log(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      account_id: CUSTOMER,
      actor_id: CUSTOMER,
      reason: 'code_claim',
      old_paid_until: '2026-11-01',
      new_paid_until: '2027-01-30',
      grant_days: 90,
    });
    await db.close();
  });

  it('records an admin edit as the admin, with its own reason', async () => {
    const db = await seeded();
    await db.transaction(async (tx: TxLike) => {
      await tx.exec('set local role bills_api');
      await tx.exec(`select set_config('app.account_id', '${HIS}', true)`);
      await tx.exec(`select set_config('app.subscription_reason', 'admin_patch', true)`);
      await tx.query(`update accounts set paid_until = date '2027-03-01' where id = $1::uuid`, [CUSTOMER]);
    });

    const rows = await log(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_id: HIS, reason: 'admin_patch', grant_days: 120 });
    await db.close();
  });

  it('writes nothing when the date did not move', async () => {
    const db = await seeded();
    await db.transaction(async (tx: TxLike) => {
      await tx.exec('set local role bills_api');
      await tx.exec(`select set_config('app.account_id', '${CUSTOMER}', true)`);
      // A write that touches other columns only, and a write that sets the same date.
      await tx.query(`update accounts set name = 'اسم' where id = $1::uuid`, [CUSTOMER]);
      await tx.query(`update accounts set paid_until = date '2026-11-01' where id = $1::uuid`, [CUSTOMER]);
    });
    expect(await log(db)).toHaveLength(0);
    await db.close();
  });

  it('a customer cannot read another account’s log', async () => {
    const db = await seeded();
    // The admin extends a third account. The customer whose own log is empty must
    // not see that row; his own log, when he has one, is his to read.
    await db.transaction(async (tx: TxLike) => {
      await tx.exec('set local role bills_api');
      await tx.exec(`select set_config('app.account_id', '${HIS}', true)`);
      await tx.query(`update accounts set paid_until = date '2027-03-01' where id = $1::uuid`, [OTHER]);
    });

    const seen = await db.transaction(async (tx: TxLike) => {
      await tx.exec('set local role bills_api');
      await tx.exec(`select set_config('app.account_id', '${CUSTOMER}', true)`);
      const rows = await tx.query<{ n: number }>('select count(*)::int as n from subscription_log');
      return Number(rows.rows[0]!.n);
    });
    expect(seen).toBe(0);
    await db.close();
  });
});
