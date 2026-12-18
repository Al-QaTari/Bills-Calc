import { describe, expect, it } from 'vitest';
import { migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import { insertBill } from '../src/bills';
import type { Sql } from '../src/db';

/**
 * Report item 5: "the first bill of a second account collides on max(id)+1 under
 * RLS, so the first paying customer cannot save a bill."
 *
 * True of the code that reading was taken from, and already closed on dfe221a:
 * sql/005 moved the allocation into a security-definer function, and sql/010
 * replaced its body with `nextval` on the table's own sequence, which sees every
 * row whatever the caller's policy says. This test holds that shut: two accounts,
 * each saving its first bill inside its own scope, get different numbers - and the
 * second account's first bill is not id 1.
 *
 * The counter-case is here too: a plain `max(id) + 1` inside the caller's scope
 * really does collide, which is what the report saw and what must never come back.
 */
const live = PGlite ? describe : describe.skip;

const ADMIN = 'abcdef10-1111-4111-8111-abcdef012345';
const CLIENT = 'abcdef11-2222-4222-8222-abcdef012345';
const SECRET = 'test-secret-not-the-real-one-0123456789';
const env = { SESSION_SECRET: SECRET } as unknown as Record<string, unknown>;

/** One bill, saved the way the handler saves it: inside the account's own scope. */
async function saveFirstBill(db: PGliteLike, accountId: string, faceValue: number): Promise<string> {
  const sql = pgliteSql(db);
  return (sql.begin as unknown as (fn: (tx: Sql) => Promise<string>) => Promise<string>)((tx) =>
    (async () => {
      await tx.unsafe(`select set_config('app.account_id', $1, true)`, [accountId]);
      return insertBill(tx, {
        accountId,
        createdOn: '2026-12-15',
        faceValue,
        yieldRate: 25.13,
        tenorDays: 91,
        taxRate: 20,
        purchasePrice: faceValue * 0.941,
        grossReturn: faceValue * 0.0589,
        taxAmount: faceValue * 0.0118,
        issueDate: '2026-12-15',
        maturityDate: '2027-03-16',
        purchaseFee: 12.5,
        redemptionFee: 500,
        custodyFee: 24.93,
        note: null,
      });
    })(),
  );
}

live('a second account gets its own first bill number', () => {
  it('allocates different ids to two accounts, and never restarts at 1', async () => {
    const db = await migrated();
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
       values ($1::uuid, 'sub-admin', 'a@example.com', 'محمد', 'active', true, 1),
              ($2::uuid, 'sub-client', 'c@example.com', 'عميل', 'active', false, 1)`,
      [ADMIN, CLIENT],
    );

    const first = await saveFirstBill(db, ADMIN, 500000);
    const second = await saveFirstBill(db, CLIENT, 300000);
    expect(Number(first)).toBeGreaterThan(0);
    expect(second).not.toBe(first);
    expect(Number(second)).toBeGreaterThan(Number(first));

    // And the old shape, run as the client, really does see only its own rows.
    const naive = await db.transaction(async (tx) => {
      await tx.exec('set local role bills_api');
      await tx.exec(`select set_config('app.account_id', '${CLIENT}', true)`);
      return (await tx.query<{ next: number }>(
        'select coalesce(max(id), 0) + 1 as next from tbill_purchases',
      )).rows[0]?.next;
    });
    expect(Number(naive)).toBe(Number(second) + 1);
    await db.close();
  });
});
