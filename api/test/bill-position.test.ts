import { describe, expect, it } from 'vitest';
import { loadBills } from '../src/handlers/snapshot';
import { walletView } from '../src/ledgerView';
import { migrated, type PGliteLike } from './harness';

/**
 * The number the app shows for a bill.
 *
 * The web wallet numbers 1..N by id and renumbers after a delete (ledger.py
 * number_rows sorts by id). The app showed the database id instead, so the same bill
 * carried two different numbers on the two screens. The server now sends the rank,
 * computed over the account's live bills by id - the same order the web uses - and
 * this proves it closes the gap when a middle bill goes.
 */
const ACCOUNT = '00000000-0000-0000-0000-0000000000a1';

async function seed(db: PGliteLike): Promise<void> {
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
     values ($1::uuid, 'sub-pos', 'pos@example.com', 'محمد', 'active', true, 1)`,
    [ACCOUNT],
  );
  for (const [id, issue] of [
    [1, '2026-12-01'],
    [2, '2026-12-08'],
    [3, '2026-12-15'],
  ] as [number, string][]) {
    await db.query(
      `insert into tbill_purchases
         (id, account_id, created_on, face_value, yield_rate, tenor_days, tax_rate, purchase_price,
          gross_return, tax_amount, issue_date, maturity_date, version)
       values ($1, $2::uuid, $3, 500000, 25.13, 91, 20, 470500, 29500, 5900, $3, '2027-03-02', 1)`,
      [id, ACCOUNT, issue],
    );
  }
}

/** loadBills talks to the driver through `unsafe`; the harness hands back `query`. */
function shim(db: PGliteLike) {
  return {
    unsafe: (text: string, params: unknown[] = []) =>
      db.query(text, params).then((result) => result.rows),
  };
}

async function numbers(db: PGliteLike): Promise<[string, number][]> {
  const bills = await loadBills(shim(db) as never, ACCOUNT);
  // loadBills hands the bills back newest issue first; the number is a rank by id, so
  // the assertion sorts by id to read the numbering, not the screen order.
  return bills
    .map((bill) => [bill.id, bill.position] as [string, number])
    .sort((a, b) => Number(a[0]) - Number(b[0]));
}

describe('the number a bill carries on the app', () => {
  it('numbers the bills 1..N by id, the order the web wallet uses', async () => {
    const db = await migrated();
    await seed(db);
    expect(await numbers(db)).toEqual([
      ['1', 1],
      ['2', 2],
      ['3', 3],
    ]);
    await db.close();
  });

  it('closes the gap when a middle bill is deleted, exactly like the web', async () => {
    const db = await migrated();
    await seed(db);
    await db.query(`update tbill_purchases set deleted_at = now() where id = 2`);
    expect(await numbers(db)).toEqual([
      ['1', 1],
      ['3', 2],
    ]);
    await db.close();
  });

  it('carries the same number into the wallet view the app renders', async () => {
    const db = await migrated();
    await seed(db);
    const bills = await loadBills(shim(db) as never, ACCOUNT);
    const view = walletView(bills, '2026-12-20');
    const shown = view.bills
      .map((bill) => [bill.id, bill.no] as [string, number])
      .sort((a, b) => Number(a[0]) - Number(b[0]));
    expect(shown).toEqual([
      ['1', 1],
      ['2', 2],
      ['3', 3],
    ]);
    await db.close();
  });
});
