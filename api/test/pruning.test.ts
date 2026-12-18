import { describe, expect, it } from 'vitest';
import pruningSql from '../sql/031_prune_throttle_and_exports.sql?raw';
import { migrated, PGlite, type PGliteLike, type TxLike } from './harness';

/**
 * Two tables nothing ever emptied (031).
 *
 * `auth_throttle` (006) kept one row per subject that ever failed a sign-in, for
 * good. `deleted_bill_exports` (011) kept the recovery copy of every deleted bill
 * for good, although the promise is the same 30 days the trash keeps.
 *
 * The recovery copies are under row-level security, so the purge has to be a
 * security-definer function: run unscoped as the Worker's role, a plain delete
 * matches nothing and reports success, which is exactly how the trash purge did
 * nothing for months. That is proven here rather than asserted.
 */
const live = PGlite ? describe : describe.skip;

const ACCOUNT = '44444444-4444-4444-8444-444444444444';

async function seeded(): Promise<PGliteLike> {
  const db = await migrated();
  await db.exec(pruningSql);
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
     values ($1::uuid, 'sub-4', 'c@example.com', 'عميل', 'active', false, 1)`,
    [ACCOUNT],
  );
  return db;
}

async function asWorker(db: PGliteLike, statement: string): Promise<number> {
  return db.transaction(async (tx: TxLike) => {
    await tx.exec('set local role bills_api');
    const rows = await tx.query<{ n: number }>(`select ${statement} as n`);
    return Number(rows.rows[0]?.n ?? -1);
  });
}

live('the sign-in throttle is pruned', () => {
  it('drops a quiet subject and keeps a live block and a recent failure', async () => {
    const db = await seeded();
    await db.query(
      `insert into auth_throttle (subject, failures, first_failed_at, last_failed_at, blocked_until) values
        ('ip:quiet',   3, now() - interval '12 days', now() - interval '10 days', null),
        ('ip:blocked', 5, now() - interval '12 days', now() - interval '10 days', now() + interval '1 day'),
        ('ip:recent',  1, now() - interval '1 hour',  now() - interval '1 hour',  null)`,
    );

    expect(await asWorker(db, 'purge_auth_throttle(7)')).toBe(1);

    const left = await db.query<{ subject: string }>('select subject from auth_throttle order by subject');
    expect(left.rows.map((r) => r.subject)).toEqual(['ip:blocked', 'ip:recent']);
    // A second sweep removes nothing more.
    expect(await asWorker(db, 'purge_auth_throttle(7)')).toBe(0);
    await db.close();
  });
});

live('recovery copies expire', () => {
  it('cannot be purged by an unscoped delete from the Worker, only by the function', async () => {
    const db = await seeded();
    await db.query(
      `insert into deleted_bill_exports (account_id, bill_id, deleted_at, row_data) values
        ($1::uuid, 1, now() - interval '40 days', '{"id": 1}'::jsonb),
        ($1::uuid, 2, now(), '{"id": 2}'::jsonb)`,
      [ACCOUNT],
    );

    // The pre-031 shape, run the way a cron runs: no app.account_id, so the policy
    // matches nothing and the delete reports 0 while the rows stay.
    const unscoped = await db.transaction(async (tx: TxLike) => {
      await tx.exec('set local role bills_api');
      const rows = await tx.query<{ id: number }>(
        `delete from deleted_bill_exports
          where deleted_at < now() - interval '30 days' returning bill_id as id`,
      );
      return rows.rows.length;
    });
    expect(unscoped).toBe(0);
    const still = await db.query<{ n: number }>('select count(*)::int as n from deleted_bill_exports');
    expect(Number(still.rows[0]?.n)).toBe(2);

    // The function does the work as the owner and removes exactly the old copy.
    expect(await asWorker(db, 'purge_expired_bill_exports(30)')).toBe(1);
    const left = await db.query<{ bill_id: number }>('select bill_id from deleted_bill_exports');
    expect(left.rows.map((r) => r.bill_id)).toEqual([2]);
    await db.close();
  });
});
