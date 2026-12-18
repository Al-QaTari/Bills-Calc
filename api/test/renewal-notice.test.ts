import { describe, expect, it } from 'vitest';
import renewalSql from '../sql/037_renewal_notice.sql?raw';
import { migrated, PGlite, type PGliteLike, type TxLike } from './harness';

/**
 * Item 5: a renewal tells the customer, from the server.
 *
 * The expiry warning was written by a job, but the renewal itself said nothing. A
 * customer claimed a code or the admin extended him and the only evidence was a date
 * on a screen. 037 writes a notification row when the date moves, in the app only -
 * the product rule is that nothing about a subscription goes to Telegram.
 *
 * Both writers are here: the customer's own claim transaction, and the admin's
 * transaction for a customer (which needs the security-definer function, because the
 * notifications policy is owner-only and the admin is not the owner).
 */
const live = PGlite ? describe : describe.skip;

const HIS = '11111111-1111-4111-8111-111111111111';
const CUSTOMER = '33333333-3333-4333-8333-333333333333';

async function seeded(): Promise<PGliteLike> {
  const db = await migrated();
  await db.exec(renewalSql);
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, paid_until, is_admin, session_version) values
      ($1::uuid, 'sub-his', 'h@example.com', 'صاحب', 'active', null, true, 1),
      ($2::uuid, 'sub-c', 'c@example.com', 'عميل', 'active', date '2026-11-01', false, 1)`,
    [HIS, CUSTOMER],
  );
  return db;
}

async function notices(db: PGliteLike): Promise<{ title: string; subtitle: string; category: string }[]> {
  const rows = await db.query<{ title: string; subtitle: string; category: string }>(
    `select title, subtitle, category from notifications order by created_at`,
  );
  return rows.rows;
}

live('the renewal notice', () => {
  it('is written when the customer claims a code, and only once for that date', async () => {
    const db = await seeded();

    const claim = async () =>
      db.transaction(async (tx: TxLike) => {
        await tx.exec('set local role bills_api');
        await tx.exec(`select set_config('app.account_id', '${CUSTOMER}', true)`);
        // What postClaimCode declares: the one transition a customer may make on
        // his own row (033).
        await tx.exec(`select set_config('app.subscription_claim', 'on', true)`);
        await tx.query(`update accounts set paid_until = date '2027-01-30' where id = $1::uuid`, [CUSTOMER]);
        await tx.query(
          `select notify_subscription_extended_once($1::uuid, (select paid_until from accounts where id = $1::uuid))`,
          [CUSTOMER],
        );
      });

    await claim();
    await claim(); // a retry of the same claim must not leave a second notice

    const rows = await notices(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.category).toBe('account');
    expect(rows[0]!.subtitle).toContain('2027-01-30');
    await db.close();
  });

  it('is written for a customer when the admin extends him', async () => {
    const db = await seeded();

    // The admin's transaction: the account it belongs to is the admin, the notice is
    // for the customer, which is why this has to be a security-definer function.
    await db.transaction(async (tx: TxLike) => {
      await tx.exec('set local role bills_api');
      await tx.exec(`select set_config('app.account_id', '${HIS}', true)`);
      await tx.query(`update accounts set paid_until = date '2027-03-01' where id = $1::uuid`, [CUSTOMER]);
      await tx.query(`select notify_subscription_extended_once($1::uuid, $2::date)`, [CUSTOMER, '2027-03-01']);
    });

    const rows = await notices(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.subtitle).toContain('2027-03-01');
    await db.close();
  });

  it('does nothing when there is no date to announce', async () => {
    const db = await seeded();
    const written = await db.query<{ id: string | null }>(
      `select notify_subscription_extended_once($1::uuid, null) as id`,
      [CUSTOMER],
    );
    expect(written.rows[0]!.id).toBeNull();
    expect(await notices(db)).toHaveLength(0);
    await db.close();
  });
});
