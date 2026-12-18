import { describe, expect, it } from 'vitest';
import saleNetSql from '../sql/028_sale_net_meaning.sql?raw';
import { migrated, PGlite, type PGliteLike } from './harness';

/**
 * Report item: `sale_net` meant two different things.
 *
 * The API writes the proceeds after tax (`sale_price - sale_tax`) and refuses any
 * other figure; the Streamlit sale wrote the calculator's `net_profit`, which is
 * already after the fees. `sql/028` settles the column on the proceeds and brings
 * the old rows onto it, so the profit can be computed in one place instead of
 * being read off a column that holds two different quantities.
 *
 * The rewrite can only touch Streamlit-written rows: the API refuses a net that is
 * not `price - tax`, so an API row already satisfies the expression. That is what
 * the second case here holds.
 */
const live = PGlite ? describe : describe.skip;

const ACCOUNT = 'abcdef81-1111-4111-8111-abcdef012345';

async function seeded(): Promise<PGliteLike> {
  const db = await migrated();
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
     values ($1::uuid, 'sub-n', 'n@example.com', 'محمد', 'active', true, 1)`,
    [ACCOUNT],
  );
  await db.query(
    `insert into tbill_purchases
       (id, created_on, face_value, yield_rate, tenor_days, tax_rate, purchase_price,
        gross_return, tax_amount, issue_date, maturity_date, fees_confirmed, version,
        updated_at, account_id, sold_on, sale_price, sale_tax, sale_net)
     values
       -- written by the API: proceeds after tax, already right
       (1, current_date, 500000, 25.13, 91, 20, 470500, 29450, 5890, current_date,
        current_date + 91, false, 1, now(), $1::uuid, current_date, 480000, 900, 479100),
       -- written by the Streamlit sale: the profit, 37.43 of fees below the proceeds
       (2, current_date, 500000, 25.13, 91, 20, 470500, 29450, 5890, current_date,
        current_date + 91, false, 1, now(), $1::uuid, current_date, 480000, 900, 479062.57),
       -- not sold: untouched
       (3, current_date, 500000, 25.13, 91, 20, 470500, 29450, 5890, current_date,
        current_date + 91, false, 1, now(), $1::uuid, null, null, null, null)`,
    [ACCOUNT],
  );
  return db;
}

async function nets(db: PGliteLike): Promise<Record<number, number | null>> {
  const rows = await db.query<{ id: number; sale_net: number | null }>(
    'select id, sale_net::float8 as sale_net from tbill_purchases order by id',
  );
  return Object.fromEntries(rows.rows.map((row) => [row.id, row.sale_net]));
}

live('sale_net is the proceeds after tax, for every row', () => {
  it('rewrites the profit-style row and leaves the others alone', async () => {
    const db = await seeded();
    const before = await nets(db);
    expect(before[1]).toBe(479100);
    expect(before[2]).toBe(479062.57);

    await db.exec(saleNetSql);

    const after = await nets(db);
    // Both sold rows now hold price - tax.
    expect(after[1]).toBe(479100);
    expect(after[2]).toBe(479100);
    // The unsold row is not touched.
    expect(after[3]).toBeNull();
    await db.close();
  });

  it('is safe to run twice', async () => {
    const db = await seeded();
    await db.exec(saleNetSql);
    await db.exec(saleNetSql);
    const after = await nets(db);
    expect(after[2]).toBe(479100);
    await db.close();
  });
});
